/**
 * 独立隔离 Chrome Profile 管理器（彻底告别 Chrome 136+「允许远程调试」确认弹窗）。
 *
 * 原理：
 *   Chrome 官方策略仅对主用户目录开启远程调试时弹确认框；
 *   使用独立 `--user-data-dir=~/.feishu-cli/chrome-profile` + `--remote-debugging-port=0` 启动时：
 *   1. 首次 `feishu login` 弹出独立 Chrome 窗口扫一次码登录飞书，登录完成后自动优雅关闭并落盘 Cookie；
 *   2. 后续日常操作全走纯 HTTP（零浏览器依赖）；
 *   3. 数周后需要自动续签或 `feishu doc shot` 截图时，以 `--headless=new` 静默无头启动隔离 Profile，
 *      全程零窗口、零弹窗、不触碰主浏览器的任何其他网站 Cookie。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withCdp, type CdpClient } from "./cdp_client.ts";
import { normalizeHost } from "./changeset.ts";
import { STATE_DIR, connectWebSocket } from "./daemon.ts";
import { CliError } from "./output.ts";

export const PROFILE_DIR = path.join(STATE_DIR, "chrome-profile");
export const PROFILE_PORT_FILE = path.join(PROFILE_DIR, "DevToolsActivePort");

export interface ChromeBinaryCandidate {
  browser: string;
  path: string;
}

const SKIP_COOKIE_HOST_PREFIXES = [
  "internal-api-",
  "login.",
  "accounts.",
  "passport.",
  "open.",
  "www.",
  "oa.",
  "app.",
  "applink.",
  "okr.",
  "project.",
  "help.",
  "vc.",
  "meetings.",
  "sf3-",
  "lf3-",
];

/** 从 Cookie 键（`domain|name`）推断真实飞书租户子域。 */
export function inferTenantHostFromCookieMap(cookies: Record<string, string>): string {
  for (const key of Object.keys(cookies)) {
    const sep = key.indexOf("|");
    if (sep === -1) continue;
    const dom = key.slice(0, sep);
    if (
      (dom.endsWith(".feishu.cn") || dom.endsWith(".larkoffice.com")) &&
      dom !== "feishu.cn" &&
      dom !== "larkoffice.com" &&
      !SKIP_COOKIE_HOST_PREFIXES.some((p) => dom.startsWith(p))
    ) {
      return dom;
    }
  }
  return "";
}

/** 校验当前目录是否已存在初始化过的隔离 Chrome Profile。 */
export function hasIsolatedProfile(profileDir = PROFILE_DIR): boolean {
  if (!fs.existsSync(profileDir)) return false;
  return (
    fs.existsSync(path.join(profileDir, "Default")) ||
    fs.existsSync(path.join(profileDir, "Local State"))
  );
}

/** 按操作系统列出候选 Chromium 系浏览器可执行文件路径（优先 FEISHU_CHROME_BIN）。 */
export function candidateChromeBinaries(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): ChromeBinaryCandidate[] {
  const out: ChromeBinaryCandidate[] = [];
  if (env.FEISHU_CHROME_BIN?.trim()) {
    out.push({ browser: "Custom (FEISHU_CHROME_BIN)", path: env.FEISHU_CHROME_BIN.trim() });
  }
  if (platform === "darwin") {
    out.push(
      { browser: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      {
        browser: "Google Chrome Canary",
        path: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      },
      {
        browser: "Google Chrome Beta",
        path: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      },
      { browser: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
      { browser: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { browser: "Brave Browser", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
    );
  } else if (platform === "win32") {
    const pf = env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    out.push(
      { browser: "Google Chrome", path: path.join(pf, "Google", "Chrome", "Application", "chrome.exe") },
      { browser: "Google Chrome", path: path.join(pf86, "Google", "Chrome", "Application", "chrome.exe") },
      { browser: "Google Chrome", path: path.join(local, "Google", "Chrome", "Application", "chrome.exe") },
      { browser: "Microsoft Edge", path: path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") },
      { browser: "Microsoft Edge", path: path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe") },
      {
        browser: "Brave Browser",
        path: path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      },
    );
  } else {
    const pathDirs = (env.PATH || "/usr/local/bin:/usr/bin:/bin").split(":").filter(Boolean);
    const names: Array<[string, string]> = [
      ["Google Chrome", "google-chrome"],
      ["Google Chrome", "google-chrome-stable"],
      ["Chromium", "chromium"],
      ["Chromium", "chromium-browser"],
      ["Microsoft Edge", "microsoft-edge"],
      ["Brave Browser", "brave-browser"],
    ];
    for (const [browser, bin] of names) {
      for (const dir of pathDirs) {
        out.push({ browser, path: path.join(dir, bin) });
      }
    }
  }
  return out;
}

/** 查找本机首个可用的 Chromium 系浏览器可执行文件。 */
export function findChromeBinary(
  candidates: ChromeBinaryCandidate[] = candidateChromeBinaries(),
): ChromeBinaryCandidate | null {
  for (const c of candidates) {
    if (fs.existsSync(c.path)) {
      return c;
    }
  }
  return null;
}

function readPortFileWs(portFile: string): string | null {
  if (!fs.existsSync(portFile)) return null;
  try {
    const lines = fs
      .readFileSync(portFile, "utf-8")
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 2 && /^\d+$/.test(lines[0]!) && lines[1]!.startsWith("/")) {
      return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
    }
  } catch {
    return null;
  }
  return null;
}

async function isWsAlive(wsUrl: string): Promise<boolean> {
  try {
    const ws = await connectWebSocket(wsUrl, 1.5);
    ws.close();
    return true;
  } catch {
    return false;
  }
}

export interface ManagedChromeOptions {
  profileDir?: string;
  headless?: boolean;
  initialUrl?: string;
  startupTimeoutSec?: number;
  windowSize?: string;
  chromeBin?: string;
}

/**
 * 在独立 `--user-data-dir` 中启动（或复用已运行的）Chrome 实例并执行 CDP 回调。
 * 若由本次启动，回调结束后通过 `Browser.close` 优雅退出以完整落盘 Cookie。
 */
export async function withIsolatedChrome<T>(
  opts: ManagedChromeOptions,
  fn: (cdp: CdpClient, meta: { browser: string; wsUrl: string; reused: boolean }) => Promise<T>,
): Promise<T> {
  const profileDir = opts.profileDir ?? PROFILE_DIR;
  const portFile = path.join(profileDir, "DevToolsActivePort");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  // 1. 若同隔离目录已有存活 Chrome 实例，直接复用（不重复拉起也不强关它）
  const existingWs = readPortFileWs(portFile);
  if (existingWs && (await isWsAlive(existingWs))) {
    return withCdp({ direct: true, chromeWsUrl: existingWs, openTimeout: 10 }, (cdp) =>
      fn(cdp, { browser: "Isolated Chrome (reused)", wsUrl: existingWs, reused: true }),
    );
  }

  // 清理上次残留的过期端口文件
  try {
    if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  } catch {
    // 忽略
  }

  const found = opts.chromeBin
    ? { browser: "Custom Chrome", path: opts.chromeBin }
    : findChromeBinary();
  if (!found) {
    throw new CliError(
      "未在本机找到 Chrome / Edge / Brave 可执行程序，请安装 Chrome 或通过环境变量 FEISHU_CHROME_BIN 指定路径",
      { errType: "chrome", subtype: "binary_not_found" },
    );
  }

  const args: string[] = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${opts.windowSize ?? "1280,860"}`,
  ];
  if (opts.headless) {
    args.push("--headless=new", "--disable-gpu");
  }
  args.push(opts.initialUrl ?? "about:blank");

  const proc = Bun.spawn([found.path, ...args], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  const startupDeadline = Date.now() + (opts.startupTimeoutSec ?? 12) * 1000;
  let wsUrl: string | null = null;
  while (Date.now() < startupDeadline) {
    if (proc.exitCode !== null) {
      throw new CliError(
        `启动独立 ${found.browser} 失败（退出码 ${proc.exitCode}），请检查浏览器路径或关闭占用该 Profile 的进程`,
        { errType: "chrome", subtype: "launch_failed" },
      );
    }
    const candidate = readPortFileWs(portFile);
    if (candidate) {
      wsUrl = candidate;
      break;
    }
    await Bun.sleep(100);
  }

  if (!wsUrl) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // 忽略
    }
    throw new CliError(`等待独立 ${found.browser} 启动调试端口超时`, {
      errType: "chrome",
      subtype: "launch_timeout",
    });
  }

  try {
    return await withCdp({ direct: true, chromeWsUrl: wsUrl, openTimeout: 10 }, async (cdp) => {
      try {
        return await fn(cdp, { browser: found.browser, wsUrl: wsUrl!, reused: false });
      } finally {
        // 优雅通知 Chrome 关闭，保证 SQLite Cookie / Local Storage 完整落盘
        await cdp.send("Browser.close").catch(() => {});
      }
    });
  } finally {
    // 等待子进程优雅退出，超时则 SIGTERM 防止僵尸进程
    const exitWinner = await Promise.race([
      proc.exited.then(() => "exited"),
      Bun.sleep(3000).then(() => "timeout"),
    ]);
    if (exitWinner === "timeout") {
      try {
        proc.kill("SIGTERM");
      } catch {
        // 忽略
      }
      await Promise.race([proc.exited.catch(() => {}), Bun.sleep(1000)]);
    }
  }
}

/** 从 CDP 连接中抓取全量飞书 Cookie 并识别租户域名与登录就绪状态。 */
export async function extractFeishuCookiesFromCdp(
  cdp: CdpClient,
  explicitHost = "",
): Promise<{
  cookies: Record<string, string>;
  host: string;
  hasSession: boolean;
  onLoginPage: boolean;
}> {
  const resolvedHost = explicitHost
    ? normalizeHost(explicitHost)
    : await cdp.detectFeishuHost("");
  const res = await cdp.send("Storage.getCookies", {});
  const list = (res.result?.cookies ?? []) as Array<{
    domain?: string;
    name: string;
    value: string;
  }>;

  const cookies: Record<string, string> = {};
  for (const c of list) {
    const dom = (c.domain ?? "").replace(/^\./, "");
    if (dom.endsWith("feishu.cn") || dom.endsWith("larkoffice.com")) {
      cookies[`${dom}|${c.name}`] = c.value;
    }
  }
  const inferredHost = inferTenantHostFromCookieMap(cookies);
  const finalHost =
    resolvedHost && resolvedHost !== "feishu.cn" && resolvedHost !== "larkoffice.com"
      ? resolvedHost
      : inferredHost || resolvedHost;

  // 仅将与 finalHost 同根域的 Cookie 写入无前缀兼容键，避免 .larkoffice.com 与 .feishu.cn 互串
  const hostLower = finalHost.toLowerCase();
  const targetRoot = hostLower.endsWith("larkoffice.com") ? "larkoffice.com" : "feishu.cn";
  let hasSessionCookie = false;
  for (const c of list) {
    const dom = (c.domain ?? "").replace(/^\./, "").toLowerCase();
    const sameRoot = dom === targetRoot || dom.endsWith(`.${targetRoot}`);
    if (
      sameRoot &&
      (c.name === "session" || c.name === "sl_session" || c.name === "session_list") &&
      c.value.length > 8
    ) {
      hasSessionCookie = true;
    }
    if (dom === hostLower) {
      cookies[c.name] = c.value;
    }
  }
  for (const c of list) {
    const dom = (c.domain ?? "").replace(/^\./, "").toLowerCase();
    if (dom === targetRoot && !(c.name in cookies)) {
      cookies[c.name] = c.value;
    }
  }

  let onLoginPage = false;
  try {
    const targetsRes = await cdp.send("Target.getTargets");
    const infos = (targetsRes.result?.targetInfos ?? []) as Array<{ type?: string; url?: string }>;
    const pages = infos.filter((t) => t.type === "page");
    onLoginPage =
      pages.length > 0 &&
      pages.every((t) => {
        const u = t.url ?? "";
        return (
          u.includes("accounts.feishu.cn") ||
          u.includes("login.feishu.cn") ||
          u.includes("accounts.larkoffice.com") ||
          u.includes("/accounts/page/login") ||
          u === "about:blank"
        );
      });
  } catch {
    // 忽略探测异常
  }

  const hasTenant = Boolean(finalHost && finalHost !== "feishu.cn" && finalHost !== "larkoffice.com");
  const hasCsrf = Boolean(cookies._csrf_token);
  return {
    cookies,
    host: finalHost,
    hasSession: hasSessionCookie && hasCsrf && hasTenant,
    onLoginPage,
  };
}

/**
 * 使用独立隔离 Chrome Profile 打开飞书登录页（零调试确认弹窗）。
 * 用户只需首次扫一次码登录，成功后自动落盘 Cookie 并关闭窗口。
 */
export async function loginWithIsolatedProfile(opts: {
  host?: string;
  timeoutSec?: number;
  profileDir?: string;
  onStatus?: (msg: string) => void;
} = {}): Promise<{ cookies: Record<string, string>; host: string; browser: string }> {
  const cleanHost = opts.host ? normalizeHost(opts.host) : "";
  const startUrl = cleanHost
    ? `https://${cleanHost}/drive/me/`
    : "https://feishu.cn/drive/me/";
  const timeoutSec = Math.max(15, opts.timeoutSec ?? 180);

  return withIsolatedChrome(
    {
      profileDir: opts.profileDir ?? PROFILE_DIR,
      headless: false,
      initialUrl: startUrl,
      startupTimeoutSec: 15,
    },
    async (cdp, meta) => {
      opts.onStatus?.(
        `[feishu login] 已打开独立 ${meta.browser} 窗口，请在窗口中扫码或密码登录飞书（最长等待 ${timeoutSec}s）...`,
      );
      const deadline = Date.now() + timeoutSec * 1000;
      let stableHits = 0;

      while (Date.now() < deadline) {
        const snap = await extractFeishuCookiesFromCdp(cdp, cleanHost);
        if (snap.hasSession && !snap.onLoginPage) {
          stableHits++;
          // 连续 2 次确认（间隔 1.2s），确保登录重定向与云空间子域 Cookie 全部写入完成
          if (stableHits >= 2) {
            return { cookies: snap.cookies, host: snap.host, browser: meta.browser };
          }
          await Bun.sleep(1200);
          continue;
        }
        stableHits = 0;
        await Bun.sleep(1000);
      }

      throw new CliError(`等待飞书扫码登录超时（${timeoutSec}s），请重新运行 feishu login`, {
        errType: "auth",
        subtype: "login_timeout",
        nextCommand: "feishu login",
      });
    },
  );
}

/**
 * 使用已登录的隔离 Profile 以无头模式静默刷新飞书 Cookie（零窗口、零弹窗）。
 */
export async function refreshCookiesFromIsolatedProfile(opts: {
  host?: string;
  profileDir?: string;
} = {}): Promise<{ cookies: Record<string, string>; host: string; browser: string }> {
  const profileDir = opts.profileDir ?? PROFILE_DIR;
  if (!hasIsolatedProfile(profileDir)) {
    throw new CliError("尚未初始化独立浏览器登录态，请先运行 feishu login 扫码登录一次", {
      errType: "auth",
      subtype: "profile_missing",
      nextCommand: "feishu login",
    });
  }
  const cleanHost = opts.host ? normalizeHost(opts.host) : "";
  const targetUrl = cleanHost
    ? `https://${cleanHost}/drive/me/`
    : "https://feishu.cn/drive/me/";

  return withIsolatedChrome(
    {
      profileDir,
      headless: true,
      initialUrl: targetUrl,
      startupTimeoutSec: 12,
    },
    async (cdp, meta) => {
      const deadline = Date.now() + 12_000;
      let latest = await extractFeishuCookiesFromCdp(cdp, cleanHost);
      while (Date.now() < deadline) {
        if (latest.hasSession && !latest.onLoginPage) {
          await Bun.sleep(800);
          latest = await extractFeishuCookiesFromCdp(cdp, cleanHost);
          return { cookies: latest.cookies, host: latest.host, browser: meta.browser };
        }
        await Bun.sleep(700);
        latest = await extractFeishuCookiesFromCdp(cdp, cleanHost);
      }
      if (latest.hasSession) {
        return { cookies: latest.cookies, host: latest.host, browser: meta.browser };
      }
      throw new CliError("隔离浏览器中的飞书会话已退出，请运行 feishu login 重新扫码登录", {
        errType: "auth",
        subtype: "session_expired",
        nextCommand: "feishu login",
      });
    },
  );
}
