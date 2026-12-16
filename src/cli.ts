/** feishu-direct 主命令行分发入口（离线自省 + 全 JSON 契约 + 强类型参数校验）。 */

import * as fs from "node:fs";
import * as path from "node:path";
import { coercePropValue, parseArgv } from "./args.ts";
import { COOKIE_CACHE, FeishuAPI, loadCookieCache, saveCookieCache } from "./api_client.ts";
import { parseToken } from "./changeset.ts";
import {
  PROFILE_DIR,
  findChromeBinary,
  hasIsolatedProfile,
  loginWithIsolatedProfile,
  refreshCookiesFromIsolatedProfile,
} from "./chrome_profile.ts";
import {
  detectChromeDebug,
  pingDaemon,
  serveDaemonMain,
  startDaemonBackground,
  stopDaemon,
} from "./daemon.ts";
import { VERSION } from "./index.ts";
import { CliError, emitError, emitOk } from "./output.ts";
import {
  COMMANDS,
  VALID_DOMAINS,
  buildHelp,
  resolveCommandKey,
} from "./registry.ts";

function readTextFileOrThrow(filePath: string, stripTrailingNewline = false): {
  absPath: string;
  content: string;
} {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new CliError(`本地文件不存在: ${filePath}`, { errType: "usage" });
  }
  const raw = fs.readFileSync(absPath, "utf-8");
  return {
    absPath,
    content: stripTrailingNewline ? raw.replace(/\r?\n$/, "") : raw,
  };
}

function writeTextFile(filePath: string, content: string): string {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf-8");
  return absPath;
}

async function cmdStatus(): Promise<Record<string, unknown>> {
  const detected = detectChromeDebug();
  const chromePortOk = Boolean(detected);
  const chromeBin = findChromeBinary();
  const isolatedReady = hasIsolatedProfile();
  const dSt = await pingDaemon();
  const cookieExists = fs.existsSync(COOKIE_CACHE);
  const freshCache = loadCookieCache("");
  const reusableCache = freshCache ?? loadCookieCache("", COOKIE_CACHE, { allowExpired: true });

  let authMode: "isolated_profile" | "cached_cookie" | "chrome_attach" | "not_initialized" =
    "not_initialized";
  if (isolatedReady) {
    authMode = "isolated_profile";
  } else if (reusableCache) {
    authMode = "cached_cookie";
  } else if (chromePortOk && dSt.running && dSt.alive) {
    authMode = "chrome_attach";
  }

  let nextCmd = "feishu api whoami";
  if (authMode === "not_initialized") {
    nextCmd = "feishu login";
  } else if (!reusableCache && !isolatedReady && (!dSt.running || !dSt.alive)) {
    nextCmd = "feishu login";
  }

  return {
    version: VERSION,
    runtime: `bun ${Bun.version}`,
    platform: process.platform,
    auth_mode: authMode,
    isolated_profile: {
      initialized: isolatedReady,
      dir: PROFILE_DIR,
      chrome_browser: chromeBin?.browser ?? "",
      chrome_binary: chromeBin?.path ?? "",
    },
    cookie_cache: {
      exists: cookieExists,
      valid: Boolean(freshCache),
      reusable: Boolean(reusableCache),
      host: reusableCache?.host ?? "",
    },
    chrome_remote_debugging: chromePortOk,
    chrome_browser: detected?.browser ?? "",
    chrome_port_file: detected?.path ?? "",
    chrome_ws: detected?.wsUrl ?? "",
    daemon: dSt,
    next_command: nextCmd,
  };
}

async function cmdLogin(opts: {
  host: string;
  timeout: number;
  refresh: boolean;
  logout: boolean;
}): Promise<Record<string, unknown>> {
  if (opts.logout) {
    let removedCookie = false;
    let removedProfile = false;
    if (fs.existsSync(COOKIE_CACHE)) {
      fs.unlinkSync(COOKIE_CACHE);
      removedCookie = true;
    }
    if (fs.existsSync(PROFILE_DIR)) {
      fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
      removedProfile = true;
    }
    return {
      logged_out: true,
      removed_cookie_cache: removedCookie,
      removed_isolated_profile: removedProfile,
      next_command: "feishu login",
    };
  }

  const res = opts.refresh
    ? await refreshCookiesFromIsolatedProfile({ host: opts.host })
    : await loginWithIsolatedProfile({
        host: opts.host,
        timeoutSec: opts.timeout,
        onStatus: (msg) => {
          if (process.stderr.isTTY) {
            process.stderr.write(`${msg}\n`);
          }
        },
      });

  saveCookieCache(res.cookies, res.host, COOKIE_CACHE);
  const api = new FeishuAPI(res.host, res.cookies);
  const user = await api.whoami(true);

  return {
    ready: true,
    mode: opts.refresh ? "isolated_profile_refresh" : "isolated_profile",
    browser: res.browser,
    host: res.host,
    user: {
      id: user.id,
      name: user.cn_name ?? user.name ?? "",
      tenant_id: user.tenant_id ?? "",
    },
    profile_dir: PROFILE_DIR,
    cookie_cache: COOKIE_CACHE,
    note: "登录态已保存；此后所有读写走纯 HTTP 自动续期，无需开启主 Chrome 远程调试或点击允许弹窗。",
    next_commands: ["feishu base list --raw", "feishu api whoami", "feishu help"],
  };
}

async function cmdInit(opts: {
  host: string;
  direct: boolean;
  attach: boolean;
  timeout: number;
  skipDaemon: boolean;
}): Promise<Record<string, unknown>> {
  // 1. 若用户未指定 --attach，默认走免弹窗路线：先验现有 Cookie → 再试无头隔离 Profile → 最后打开隔离登录窗口
  if (!opts.attach && !opts.skipDaemon) {
    const existing = loadCookieCache(opts.host, COOKIE_CACHE, { allowExpired: true });
    if (existing && existing.host && existing.host !== "feishu.cn") {
      try {
        const api = new FeishuAPI(opts.host || existing.host, existing.cookies);
        const user = await api.whoami(true);
        return {
          ready: true,
          mode: hasIsolatedProfile() ? "isolated_profile" : "cached_cookie",
          version: VERSION,
          host: api.host,
          user: {
            id: user.id,
            name: user.cn_name ?? user.name ?? "",
            tenant_id: user.tenant_id ?? "",
          },
          cookie_cache: COOKIE_CACHE,
          next_commands: ["feishu base list --raw", "feishu api tree", "feishu help"],
        };
      } catch {
        // 缓存已失效，继续走隔离 Profile 无头续签或扫码登录
      }
    }

    if (hasIsolatedProfile()) {
      try {
        return await cmdLogin({ host: opts.host, timeout: opts.timeout, refresh: true, logout: false });
      } catch {
        // 隔离 Profile 会话也过期，拉起窗口重新扫码
      }
    }

    return cmdLogin({
      host: opts.host,
      timeout: Math.max(opts.timeout, 120),
      refresh: false,
      logout: false,
    });
  }

  // 2. --attach / --skip-daemon 模式：兼容附着主 Chrome（chrome://inspect/#remote-debugging）
  const detected = detectChromeDebug();
  if (!detected && !opts.skipDaemon) {
    throw new CliError(
      "未检测到已开启远程调试的主浏览器（Chrome / Edge / Brave / Arc）。",
      {
        errType: "cdp",
        subtype: "remote_debugging_disabled",
        hint:
          "推荐直接运行 feishu login（独立隔离 Profile，无需开启主浏览器远程调试，永久零弹窗）。\n" +
          "若确需附着主浏览器，请打开 chrome://inspect/#remote-debugging 勾选启用后再执行 feishu init --attach",
        nextCommand: "feishu login",
      },
    );
  }

  let daemonInfo: Record<string, unknown> = { ...(await pingDaemon()) };
  let daemonStartedNow = false;
  if (!opts.skipDaemon && !opts.direct && (!daemonInfo.running || !daemonInfo.alive)) {
    if (process.stderr.isTTY) {
      process.stderr.write(
        `[feishu init] 正在连接 ${detected!.browser}，若浏览器弹出「允许远程调试」提示框请点击允许...\n`,
      );
    }
    const started = await startDaemonBackground(opts.timeout);
    if (!started.ok) {
      throw new CliError(String(started.info.error ?? "启动保活 daemon 失败"), {
        errType: "daemon",
        hint: "请确认浏览器已开启远程调试并在弹窗点「允许」；或改用 feishu login 永久免弹窗",
        nextCommand: "feishu login",
      });
    }
    daemonInfo = started.info;
    daemonStartedNow = true;
  }

  const api = await FeishuAPI.create({ host: opts.host, direct: opts.direct });
  if (daemonStartedNow) {
    await api.refreshCookies();
  }
  const user = await api.whoami(true);

  return {
    ready: true,
    mode: "chrome_attach",
    version: VERSION,
    browser: detected?.browser ?? "(cached)",
    host: api.host,
    user: {
      id: user.id,
      name: user.cn_name ?? user.name ?? "",
      tenant_id: user.tenant_id ?? "",
    },
    daemon: daemonInfo,
    cookie_cache: COOKIE_CACHE,
    next_commands: ["feishu base list --raw", "feishu api tree", "feishu help"],
  };
}

/** 可独立测试的主分发函数：返回进程退出码，不直接 process.exit。 */
export async function runCli(
  argv: string[],
  opts: { write?: (chunk: string) => void } = {},
): Promise<number> {
  let compact = false;
  let raw = false;

  try {
    const { pos, flags } = parseArgv(argv);
    compact = Boolean(flags.compact);
    raw = Boolean(flags.raw);
    const direct = Boolean(flags.direct);
    const host = typeof flags.host === "string" ? flags.host : "";
    const outOpts = { compact, raw, write: opts.write };

    if (flags.version) {
      emitOk({ version: VERSION }, { compact, write: opts.write });
      return 0;
    }

    if (pos.length === 0 || pos[0] === "help" || flags.help) {
      const candidate =
        pos[0] === "help" ? (pos[1] ?? "") : (pos[0] ?? "");
      const domain = VALID_DOMAINS.has(candidate) ? candidate : "";
      emitOk(buildHelp(domain), { compact, write: opts.write });
      return 0;
    }

    const cmd = pos[0]!;

    if (cmd === "describe") {
      const rawKey = pos.slice(1).join(" ").trim();
      const resolved = resolveCommandKey(rawKey);
      if (!resolved) {
        throw new CliError(`未知命令: ${rawKey || "(空)"}`, {
          errType: "usage",
          hint: `可用命令: ${Object.keys(COMMANDS).join(", ")}`,
          nextCommand: "feishu help",
        });
      }
      emitOk({ command: resolved, ...COMMANDS[resolved] }, { compact, write: opts.write });
      return 0;
    }

    if (cmd === "login") {
      const timeout = typeof flags.timeout === "number" ? flags.timeout : 180;
      const refresh = Boolean(flags.refresh);
      const logout = Boolean(flags.logout);
      emitOk(await cmdLogin({ host, timeout, refresh, logout }), {
        compact,
        write: opts.write,
      });
      return 0;
    }

    if (cmd === "init" || cmd === "setup") {
      const timeout = typeof flags.timeout === "number" ? flags.timeout : 45;
      const attach = Boolean(flags.attach);
      const skipDaemon = Boolean(flags["skip-daemon"]);
      emitOk(await cmdInit({ host, direct, attach, timeout, skipDaemon }), {
        compact,
        write: opts.write,
      });
      return 0;
    }

    if (cmd === "status") {
      emitOk(await cmdStatus(), { compact, write: opts.write });
      return 0;
    }

    if (cmd === "daemon") {
      const sub = pos[1] ?? "status";
      // 单文件编译产物自举后台守护进程内部入口（非公开命令）
      if (sub === "_serve") {
        const timeoutArg = pos[2] ? Number(pos[2]) : 35;
        await serveDaemonMain(Number.isFinite(timeoutArg) ? timeoutArg : 35);
        return 0;
      }
      const timeout = typeof flags.timeout === "number" ? flags.timeout : 35;
      if (sub === "start") {
        const { ok, info } = await startDaemonBackground(timeout);
        if (!ok) {
          throw new CliError(String(info.error ?? "启动 daemon 失败"), {
            errType: "daemon",
            hint: "确认 Chrome 已开启远程调试，并在弹出确认框时点击「允许」",
            nextCommand: "feishu daemon start",
          });
        }
        emitOk(info, { compact, write: opts.write });
        return 0;
      }
      if (sub === "status") {
        emitOk(await pingDaemon(), { compact, write: opts.write });
        return 0;
      }
      if (sub === "stop") {
        emitOk(await stopDaemon(), { compact, write: opts.write });
        return 0;
      }
      if (sub === "restart") {
        await stopDaemon();
        const { ok, info } = await startDaemonBackground(timeout);
        if (!ok) {
          throw new CliError(String(info.error ?? "重启 daemon 失败"), {
            errType: "daemon",
            nextCommand: "feishu daemon start",
          });
        }
        emitOk(info, { compact, write: opts.write });
        return 0;
      }
      throw new CliError(`未知 daemon 子命令: ${sub}`, {
        errType: "usage",
        nextCommand: "feishu help daemon",
      });
    }

    if (cmd === "api") {
      const sub = pos[1] ?? "whoami";
      const api = await FeishuAPI.create({ host, direct });
      if (sub === "whoami") {
        const u = await api.whoami();
        emitOk(
          {
            id: u.id,
            name: u.name,
            tenant_id: u.tenant_id,
            mobile: u.mobile,
            department_name: u.department_name,
          },
          { compact, write: opts.write },
        );
        return 0;
      }
      if (sub === "tree") {
        const maxDepth = typeof flags["max-depth"] === "number" ? flags["max-depth"] : 8;
        const t = await api.tree(maxDepth);
        const rows = Object.values(t.nodes).map((n) => ({
          kind: FeishuAPI.kind(n),
          name: n.name ?? "",
          path: n._path ?? "/",
          token: n.token ?? "",
          obj_token: n.obj_token ?? "",
          url: n.url ?? "",
          edit_time: n.edit_time ?? 0,
        }));
        const res: Record<string, unknown> = { count: rows.length, items: rows };
        if (typeof flags.out === "string" && flags.out) {
          res.saved_to = writeTextFile(flags.out, JSON.stringify(res, null, 2));
        }
        emitOk(res, { compact, write: opts.write });
        return 0;
      }
      if (sub === "trash") {
        const items = await api.trash();
        emitOk(
          {
            count: items.length,
            items: items.map((n) => ({ name: n.name, token: n.token, obj_token: n.obj_token })),
          },
          { compact, write: opts.write },
        );
        return 0;
      }
      if (sub === "share") {
        const items = await api.sharedFolders();
        emitOk(
          {
            count: items.length,
            items: items.map((n) => ({ name: n.name, token: n.token, obj_token: n.obj_token })),
          },
          { compact, write: opts.write },
        );
        return 0;
      }
      throw new CliError(`未知 api 子命令: ${sub}`, {
        errType: "usage",
        nextCommand: "feishu help api",
      });
    }

    if (cmd === "doc") {
      const sub = pos[1] ?? "";
      const canonical = resolveCommandKey(`doc ${sub}`)?.replace(/^doc /, "") ?? sub;

      // ---- 视觉截图验收（CDP） ----
      if (canonical === "shot") {
        if (pos.length < 3 || typeof flags.out !== "string" || !flags.out) {
          throw new CliError("需要提供文档 URL 与 --out <png>", {
            errType: "usage",
            nextCommand: "feishu describe doc shot",
          });
        }
        const { shotDoc } = await import("./shot.ts");
        const res = await shotDoc(pos[2]!, flags.out, {
          scroll: typeof flags.scroll === "number" ? flags.scroll : 0,
          direct,
        });
        emitOk(res, { compact, write: opts.write });
        return 0;
      }

      // ---- 纯 HTTP 类 doc 命令 ----
      if (canonical === "comments") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc comments",
          });
        }
        const scopeRaw = typeof flags.scope === "string" ? flags.scope : "all";
        if (
          scopeRaw !== "all" &&
          scopeRaw !== "open" &&
          scopeRaw !== "resolved" &&
          scopeRaw !== "whole" &&
          scopeRaw !== "part"
        ) {
          throw new CliError(`不支持的 scope: ${scopeRaw}（可选 all / open / resolved / whole / part）`, {
            errType: "usage",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const res = await api.listComments(parseToken(pos[2]!), { scope: scopeRaw });
        if (raw) {
          const lines: string[] = [];
          for (const c of res.comments) {
            const tag = `[${c.kind === "whole" ? "全文" : "划词"}/${c.resolved ? "已解决" : "未解决"}]`;
            lines.push(`${tag} #${c.comment_id}${c.quote ? `  引用：「${c.quote}」` : ""}`);
            for (const r of c.replies) {
              const rxText =
                r.reactions.length > 0
                  ? `  [${r.reactions.map((x) => `${x.key}×${x.count}`).join(", ")}]`
                  : "";
              lines.push(`  - ${r.author} (${r.create_time}): ${r.content}${rxText}`);
            }
          }
          emitOk(lines.join("\n") || "(无评论)", outOpts);
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "comment-add") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-add",
          });
        }
        let content = typeof flags.text === "string" ? flags.text : "";
        if (!content && typeof flags.file === "string" && flags.file) {
          content = readTextFileOrThrow(flags.file, true).content;
        }
        if (!content.trim()) {
          throw new CliError("需要 --text <评论内容> 或 --file <path>", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-add",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addComment(parseToken(pos[2]!), {
            content,
            quote: typeof flags.quote === "string" ? flags.quote : "",
            notify: flags.notify === undefined ? true : Boolean(flags.notify),
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "comment-reply") {
        if (pos.length < 3 || typeof flags.comment !== "string" || !flags.comment) {
          throw new CliError("需要文档 URL 与 --comment <comment_id>", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-reply",
          });
        }
        let content = typeof flags.text === "string" ? flags.text : "";
        if (!content && typeof flags.file === "string" && flags.file) {
          content = readTextFileOrThrow(flags.file, true).content;
        }
        if (!content.trim()) {
          throw new CliError("需要 --text <回复内容> 或 --file <path>", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-reply",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.replyComment(parseToken(pos[2]!), flags.comment, {
            content,
            notify: flags.notify === undefined ? true : Boolean(flags.notify),
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "comment-react") {
        const cid = typeof flags.comment === "string" ? flags.comment : "";
        const rid = typeof flags.reply === "string" ? flags.reply : "";
        if (pos.length < 3 || (!cid && !rid)) {
          throw new CliError("需要文档 URL 以及 --comment <comment_id> 或 --reply <reply_id>", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-react",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.reactComment(parseToken(pos[2]!), {
            commentId: cid || undefined,
            replyId: rid || undefined,
            emoji: typeof flags.emoji === "string" ? flags.emoji : "THUMBSUP",
            remove: Boolean(flags.remove),
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "comment-resolve") {
        if (pos.length < 3 || typeof flags.comment !== "string" || !flags.comment) {
          throw new CliError("需要文档 URL 与 --comment <comment_id>", {
            errType: "usage",
            nextCommand: "feishu describe doc comment-resolve",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.resolveComment(parseToken(pos[2]!), flags.comment, !Boolean(flags.reopen)),
          { compact, write: opts.write },
        );
        return 0;
      }
      if (canonical === "new") {
        const api = await FeishuAPI.create({ host, direct });
        const tpl = typeof flags.template === "string" ? flags.template : "";
        const parent = typeof flags.parent === "string" ? flags.parent : "";
        const title = typeof flags.title === "string" ? flags.title : "";
        const res = tpl
          ? await api.cloneDoc(tpl, parent, title)
          : await api.createDoc(parent, title);
        emitOk({ created: true, ...res }, { compact, write: opts.write });
        return 0;
      }

      if (canonical === "blocks") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc blocks",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const res = await api.blocks(parseToken(pos[2]!));
        if (raw) {
          const text = res.blocks
            .map((b) => `${b.id}  ${b.type}  v${b.version}  ${b.text}`)
            .join("\n");
          emitOk(text, outOpts);
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "text") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc text",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const tok = parseToken(pos[2]!);
        const body = await api.docText(tok);
        if (typeof flags.out === "string" && flags.out) {
          const savedTo = writeTextFile(flags.out, body);
          emitOk({ token: tok, chars: body.length, saved_to: savedTo }, { compact, write: opts.write });
        } else {
          emitOk(raw ? body : { token: tok, chars: body.length, content: body }, outOpts);
        }
        return 0;
      }

      if (canonical === "audit") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc audit",
          });
        }
        const { auditDocument } = await import("./doc_import.ts");
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await auditDocument(api, parseToken(pos[2]!)), { compact, write: opts.write });
        return 0;
      }

      if (canonical === "media") {
        if (pos.length < 3 || typeof flags["out-dir"] !== "string" || !flags["out-dir"]) {
          throw new CliError("需要文档 URL 与 --out-dir <目录>", {
            errType: "usage",
            nextCommand: "feishu describe doc media",
          });
        }
        const { downloadDocMedia } = await import("./doc_import.ts");
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await downloadDocMedia(api, parseToken(pos[2]!), flags["out-dir"]), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "import") {
        if (typeof flags.file !== "string" || !flags.file) {
          throw new CliError("需要 --file <md_path>", {
            errType: "usage",
            nextCommand: "feishu describe doc import",
          });
        }
        const loaded = readTextFileOrThrow(flags.file);
        const { importMarkdownToDoc } = await import("./doc_import.ts");
        const api = await FeishuAPI.create({ host, direct });
        let targetToken = pos[2] ? parseToken(pos[2]) : "";
        let createdNew = false;
        const doReplace = Boolean(flags.replace);
        if (doReplace && !targetToken) {
          throw new CliError("--replace 需要传入目标文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc import",
          });
        }
        if (!targetToken) {
          const title =
            typeof flags.title === "string" && flags.title
              ? flags.title
              : path.basename(loaded.absPath, path.extname(loaded.absPath));
          const parent = typeof flags.parent === "string" ? flags.parent : "";
          const created = await api.createDoc(parent, title);
          targetToken = String(created.obj_token);
          createdNew = true;
        }
        const res = await importMarkdownToDoc(api, targetToken, loaded.content, {
          baseDir: path.dirname(loaded.absPath),
          replace: doReplace,
        });
        emitOk({ created: createdNew, ...res }, { compact, write: opts.write });
        return 0;
      }

      if (canonical === "list") {
        if (pos.length < 3 || typeof flags.text !== "string") {
          throw new CliError("需要文档 URL 与 --text <内容>", {
            errType: "usage",
            nextCommand: "feishu describe doc list",
          });
        }
        const inferredKind =
          sub === "bullet" || sub === "ordered" || sub === "todo"
            ? sub
            : typeof flags.kind === "string"
              ? flags.kind
              : "bullet";
        if (inferredKind !== "bullet" && inferredKind !== "ordered" && inferredKind !== "todo") {
          throw new CliError(`不支持的列表类型: ${inferredKind}（可选 bullet / ordered / todo）`, {
            errType: "usage",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addListBlock(parseToken(pos[2]!), inferredKind, {
            text: flags.text,
            seq: typeof flags.seq === "string" ? flags.seq : undefined,
            done: Boolean(flags.done),
            rich: !Boolean(flags.plain),
            index: typeof flags.index === "number" ? flags.index : -1,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "write") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc write",
          });
        }
        const blockId = typeof flags.block === "string" ? flags.block : "";
        if (!blockId) {
          throw new CliError("需要 --block <block_id>（可先用 feishu doc blocks 查看）", {
            errType: "usage",
            nextCommand: "feishu describe doc write",
          });
        }
        let text = typeof flags.text === "string" ? flags.text : "";
        if (!text && typeof flags.file === "string" && flags.file) {
          text = readTextFileOrThrow(flags.file, true).content;
        }
        const modeRaw = typeof flags.mode === "string" ? flags.mode : "replace";
        if (
          modeRaw !== "replace" &&
          modeRaw !== "append" &&
          modeRaw !== "prepend" &&
          modeRaw !== "insert" &&
          modeRaw !== "rich"
        ) {
          throw new CliError(`不支持的 mode: ${modeRaw}`, {
            errType: "usage",
            nextCommand: "feishu describe doc write",
          });
        }
        const posNum = typeof flags.pos === "number" ? flags.pos : 0;
        const tok = parseToken(pos[2]!);
        const api = await FeishuAPI.create({ host, direct });
        const res =
          modeRaw === "rich"
            ? await api.setBlockRichText(tok, blockId, text)
            : await api.setBlockText(tok, blockId, text, modeRaw, posNum);
        const afterBlk = ((await api.clientVars(tok)).block_map ?? {})[blockId];
        res.after = FeishuAPI.blockText(afterBlk);
        emitOk(res, { compact, write: opts.write });
        return 0;
      }

      if (canonical === "style") {
        if (pos.length < 3 || typeof flags.block !== "string" || !flags.block) {
          throw new CliError("需要文档 URL 与 --block，--styles bold,italic", {
            errType: "usage",
            nextCommand: "feishu describe doc style",
          });
        }
        const rawStyles = typeof flags.styles === "string" ? flags.styles : "bold";
        const styles = rawStyles
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await api.setBlockStyle(parseToken(pos[2]!), flags.block, styles), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "color") {
        if (pos.length < 3 || typeof flags.block !== "string" || !flags.block) {
          throw new CliError("需要文档 URL 与 --block，--color rgb(245,74,69) [--bg rgb(255,245,184)]", {
            errType: "usage",
            nextCommand: "feishu describe doc color",
          });
        }
        const extraStyles =
          typeof flags.styles === "string"
            ? flags.styles
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.setBlockColor(parseToken(pos[2]!), flags.block, {
            textColor: typeof flags.color === "string" ? flags.color : "",
            bgColor: typeof flags.bg === "string" ? flags.bg : "",
            extraStyles,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "align" || canonical === "prop") {
        if (pos.length < 3 || typeof flags.block !== "string" || !flags.block) {
          throw new CliError("需要文档 URL、--block 与 --to", {
            errType: "usage",
            nextCommand: `feishu describe doc ${canonical}`,
          });
        }
        const key =
          canonical === "align"
            ? "align"
            : typeof flags.key === "string" && flags.key
              ? flags.key
              : "";
        if (!key) {
          throw new CliError("需要 --key <属性名>", {
            errType: "usage",
            nextCommand: "feishu describe doc prop",
          });
        }
        if (flags.to === undefined) {
          throw new CliError("需要 --to <属性值>", {
            errType: "usage",
            nextCommand: `feishu describe doc ${canonical}`,
          });
        }
        const val =
          canonical === "prop" ? coercePropValue(key, String(flags.to)) : String(flags.to);
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await api.setBlockProp(parseToken(pos[2]!), flags.block, key, val), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "done") {
        if (pos.length < 3 || typeof flags.block !== "string" || !flags.block) {
          throw new CliError("需要文档 URL 与 --block", {
            errType: "usage",
            nextCommand: "feishu describe doc done",
          });
        }
        const val = flags.to === undefined ? true : Boolean(flags.to);
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await api.setBlockProp(parseToken(pos[2]!), flags.block, "done", val), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "rmblock") {
        if (pos.length < 3 || typeof flags.block !== "string" || !flags.block) {
          throw new CliError("需要文档 URL 与 --block", {
            errType: "usage",
            nextCommand: "feishu describe doc rmblock",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await api.deleteBlock(parseToken(pos[2]!), flags.block), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "type") {
        if (
          pos.length < 3 ||
          typeof flags.block !== "string" ||
          !flags.block ||
          typeof flags.to !== "string" ||
          !flags.to
        ) {
          throw new CliError("需要文档 URL、--block 与 --to", {
            errType: "usage",
            nextCommand: "feishu describe doc type",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(await api.setBlockType(parseToken(pos[2]!), flags.block, flags.to), {
          compact,
          write: opts.write,
        });
        return 0;
      }

      if (canonical === "image") {
        if (pos.length < 3 || typeof flags.file !== "string" || !flags.file) {
          throw new CliError("需要文档 URL 与 --file <png/jpg>", {
            errType: "usage",
            nextCommand: "feishu describe doc image",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addImageBlock(parseToken(pos[2]!), path.resolve(flags.file), {
            index: typeof flags.index === "number" ? flags.index : -1,
            align: typeof flags.align === "string" ? flags.align : "center",
            displayWidth: typeof flags.width === "number" ? flags.width : undefined,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "file") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc file",
          });
        }
        const fp = typeof flags.file === "string" ? flags.file : "";
        const txt = typeof flags.text === "string" ? flags.text : "";
        if (!fp && !txt) {
          throw new CliError("需要 --file <本地文件> 或 --text <内容>", {
            errType: "usage",
            nextCommand: "feishu describe doc file",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const idx = typeof flags.index === "number" ? flags.index : -1;
        const name = typeof flags.name === "string" ? flags.name : "";
        const res = fp
          ? await api.addFileBlock(parseToken(pos[2]!), {
              filePath: path.resolve(fp),
              name,
              index: idx,
            })
          : await api.addFileBlock(parseToken(pos[2]!), {
              name: name || "content.json",
              content: new TextEncoder().encode(txt),
              index: idx,
            });
        emitOk(res, { compact, write: opts.write });
        return 0;
      }

      if (canonical === "table") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc table",
          });
        }
        let rows = typeof flags.rows === "number" ? flags.rows : 2;
        let cols = typeof flags.cols === "number" ? flags.cols : 2;
        let cells: string[][] | undefined;

        if (typeof flags.json === "string" && flags.json) {
          cells = JSON.parse(flags.json) as string[][];
        } else if (typeof flags.file === "string" && flags.file) {
          cells = JSON.parse(readTextFileOrThrow(flags.file).content) as string[][];
        } else if (typeof flags.data === "string" && flags.data) {
          cells = flags.data.split(";").map((line) => line.split(",").map((c) => c.trim()));
        }

        if (cells && cells.length > 0) {
          rows = cells.length;
          cols = Math.max(...cells.map((r) => r.length));
        }

        const columnWidths =
          typeof flags.widths === "string" && flags.widths
            ? flags.widths
                .split(",")
                .map((x) => Number(x.trim()))
                .filter((n) => Number.isFinite(n) && n > 0)
            : undefined;
        const headerRow = flags.header === undefined ? true : Boolean(flags.header);
        const headerBg =
          typeof flags["header-bg"] === "string" ? flags["header-bg"] : "rgb(245,246,247)";
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addTable(parseToken(pos[2]!), {
            rows,
            cols,
            cells,
            headerRow,
            headerBg: headerRow ? headerBg : undefined,
            columnWidths,
            rich: !Boolean(flags.plain),
            index: typeof flags.index === "number" ? flags.index : -1,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "code") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc code",
          });
        }
        let code = typeof flags.text === "string" ? flags.text : "";
        if (!code && typeof flags.file === "string" && flags.file) {
          code = readTextFileOrThrow(flags.file, true).content;
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addCodeBlock(
            parseToken(pos[2]!),
            code,
            typeof flags.lang === "string" ? flags.lang : "Plain Text",
            typeof flags.index === "number" ? flags.index : -1,
          ),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "callout") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc callout",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addCallout(parseToken(pos[2]!), {
            text: typeof flags.text === "string" ? flags.text : "",
            theme: typeof flags.theme === "string" ? flags.theme : "yellow",
            emoji: typeof flags.emoji === "string" ? flags.emoji : "💡",
            index: typeof flags.index === "number" ? flags.index : -1,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "quote") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc quote",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addQuote(parseToken(pos[2]!), {
            text: typeof flags.text === "string" ? flags.text : "",
            container: Boolean(flags.container),
            index: typeof flags.index === "number" ? flags.index : -1,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "divider") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc divider",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addDivider(
            parseToken(pos[2]!),
            typeof flags.index === "number" ? flags.index : -1,
          ),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "heading") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc heading",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addHeading(
            parseToken(pos[2]!),
            typeof flags.text === "string" ? flags.text : "",
            typeof flags.level === "number" ? flags.level : 2,
            typeof flags.index === "number" ? flags.index : -1,
            {
              folded: Boolean(flags.folded),
              rich: !Boolean(flags.plain),
            },
          ),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "addblock") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc addblock",
          });
        }
        let text = typeof flags.text === "string" ? flags.text : "";
        if (!text && typeof flags.file === "string" && flags.file) {
          text = readTextFileOrThrow(flags.file, true).content;
        }
        const api = await FeishuAPI.create({ host, direct });
        emitOk(
          await api.addTextBlock(parseToken(pos[2]!), {
            parentId: typeof flags.parent === "string" ? flags.parent : "",
            index: typeof flags.index === "number" ? flags.index : -1,
            text,
            align: typeof flags.align === "string" ? flags.align : undefined,
            color: typeof flags.color === "string" ? flags.color : undefined,
            bold: Boolean(flags.bold),
            italic: Boolean(flags.italic),
            rich: !Boolean(flags.plain),
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "rm") {
        if (pos.length < 3) {
          throw new CliError("缺少文档 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe doc rm",
          });
        }
        const tok = parseToken(pos[2]!);
        const api = await FeishuAPI.create({ host, direct });
        const delRes = await api.deleteDoc(tok);
        emitOk({ removed: true, token: tok, ...delRes }, { compact, write: opts.write });
        return 0;
      }

      if (canonical === "rename") {
        if (pos.length < 3 || typeof flags.title !== "string" || !flags.title) {
          throw new CliError("需要文档 URL 和 --title", {
            errType: "usage",
            nextCommand: "feishu describe doc rename",
          });
        }
        const tok = parseToken(pos[2]!);
        const api = await FeishuAPI.create({ host, direct });
        const renRes = await api.renameDoc(tok, flags.title);
        emitOk({ token: tok, title: flags.title, ...renRes }, { compact, write: opts.write });
        return 0;
      }

      throw new CliError(`未知 doc 子命令: ${sub || "(空)"}`, {
        errType: "usage",
        nextCommand: "feishu help doc",
      });
    }

    // ---------------- base / bitable（飞书多维表格，纯 HTTP） ----------------
    if (cmd === "base" || cmd === "bitable") {
      const sub = pos[1] ?? "list";
      const resolved = resolveCommandKey(`base ${sub}`);
      const canonical = resolved ? resolved.slice("base ".length) : sub;

      const {
        BitableClient,
        formatRecordsAsCsv,
        formatRecordsAsMarkdown,
        parseCsv,
      } = await import("./bitable.ts");

      if (canonical === "list") {
        const scopeRaw = typeof flags.scope === "string" ? flags.scope.toLowerCase() : "all";
        if (!["all", "mine", "shared"].includes(scopeRaw)) {
          throw new CliError(`未知 --scope 值: ${scopeRaw}（可选: all | mine | shared）`, {
            errType: "usage",
            nextCommand: "feishu describe base list",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        const res = await client.listBases(scopeRaw as "all" | "mine" | "shared");
        if (raw) {
          const lines = res.bases.map(
            (b) =>
              `${b.is_mine ? "[我的]" : "[共享]"} [${b.kind}] ${b.name}  ${b.token}  ${b.owner ? `(${b.owner}) ` : ""}${b.url}`,
          );
          emitOk(lines.join("\n") || "(无多维表)", outOpts);
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "new") {
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.createBase({
            title: typeof flags.title === "string" ? flags.title : "",
            parentToken: typeof flags.parent === "string" ? flags.parent : "",
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "rename") {
        if (pos.length < 3 || typeof flags.title !== "string" || !flags.title) {
          throw new CliError("需要多维表 URL 和 --title", {
            errType: "usage",
            nextCommand: "feishu describe base rename",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(await client.renameBase(pos[2]!, flags.title), { compact, write: opts.write });
        return 0;
      }

      if (canonical === "rm") {
        if (pos.length < 3) {
          throw new CliError("缺少多维表 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe base rm",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(await client.deleteBase(pos[2]!), { compact, write: opts.write });
        return 0;
      }

      if (canonical === "tables") {
        if (pos.length < 3) {
          throw new CliError("缺少多维表 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe base tables",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        const res = await client.listTables(pos[2]!);
        if (raw) {
          const lines = [
            `# ${res.name || res.token} (rev=${res.rev})`,
            ...res.tables.map((t) => `[table] ${t.table_id}  ${t.name}`),
            ...res.other_blocks.map((b) => `[block:${b.block_type ?? "?"}] ${b.id}  ${b.name}`),
          ];
          emitOk(lines.join("\n"), outOpts);
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "schema") {
        if (pos.length < 3) {
          throw new CliError("缺少多维表 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe base schema",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        const res = await client.getSchema(
          pos[2]!,
          typeof flags.table === "string" ? flags.table : undefined,
        );
        if (raw) {
          const lines = [
            `# ${res.base_name} / ${res.table_name} (${res.table_id}, records=${res.records_num}, rev=${res.rev})`,
            "## 字段",
            ...res.fields.map((f) => {
              const optStr = f.options?.length
                ? `  [${f.options.map((o) => o.name).join(" | ")}]`
                : "";
              const tag = f.is_primary ? " (主键)" : f.read_only ? " (只读)" : "";
              return `- ${f.field_id}  ${f.name}  <${f.type_name}>${tag}${optStr}`;
            }),
            "## 视图",
            ...res.views.map((v) => `- ${v.view_id}  ${v.name}  (type=${v.type}, cols=${v.field_count})`),
          ];
          emitOk(lines.join("\n"), outOpts);
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "records") {
        if (pos.length < 3) {
          throw new CliError("缺少多维表 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe base records",
          });
        }
        const fmt = typeof flags.format === "string" ? flags.format.toLowerCase() : "json";
        if (!["json", "csv", "md", "markdown"].includes(fmt)) {
          throw new CliError(`不支持的 --format: ${fmt}（可选: json | csv | md）`, {
            errType: "usage",
            nextCommand: "feishu describe base records",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        const res = await client.listRecords(pos[2]!, {
          table: typeof flags.table === "string" ? flags.table : undefined,
          view: typeof flags.view === "string" ? flags.view : undefined,
          filter: typeof flags.filter === "string" ? flags.filter : undefined,
          limit: typeof flags.limit === "number" ? flags.limit : undefined,
          offset: typeof flags.offset === "number" ? flags.offset : 0,
          rawValues: Boolean(flags["raw-values"]),
        });

        const isCsv = fmt === "csv";
        const isMd = fmt === "md" || fmt === "markdown";
        const formattedText = isCsv
          ? formatRecordsAsCsv(res.columns, res.records)
          : isMd
            ? formatRecordsAsMarkdown(res.columns, res.records)
            : JSON.stringify(res, null, compact ? 0 : 2);

        if (typeof flags.out === "string" && flags.out) {
          const savedTo = writeTextFile(flags.out, formattedText);
          emitOk(
            {
              token: res.token,
              table_id: res.table_id,
              table_name: res.table_name,
              total: res.total,
              exported: res.returned,
              format: isMd ? "md" : fmt,
              saved_to: savedTo,
            },
            { compact, write: opts.write },
          );
        } else if (isCsv || isMd || raw) {
          const textOut = isCsv || isMd ? formattedText : formatRecordsAsMarkdown(res.columns, res.records);
          emitOk(textOut, { compact, raw: true, write: opts.write });
        } else {
          emitOk(res, { compact, write: opts.write });
        }
        return 0;
      }

      if (canonical === "record-add") {
        if (pos.length < 3) {
          throw new CliError("缺少多维表 URL 或 token", {
            errType: "usage",
            nextCommand: "feishu describe base record-add",
          });
        }
        let rows: Array<Record<string, unknown>> = [];
        if (typeof flags.file === "string" && flags.file) {
          const loaded = readTextFileOrThrow(flags.file);
          const trimmed = loaded.content.trim();
          const isJsonFile =
            loaded.absPath.toLowerCase().endsWith(".json") ||
            trimmed.startsWith("{") ||
            trimmed.startsWith("[");
          if (isJsonFile) {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(trimmed);
            } catch (e) {
              throw new CliError(`JSON 文件解析失败: ${e instanceof Error ? e.message : String(e)}`, {
                errType: "usage",
              });
            }
            if (Array.isArray(parsedJson)) {
              rows = parsedJson as Array<Record<string, unknown>>;
            } else if (parsedJson && typeof parsedJson === "object") {
              rows = [parsedJson as Record<string, unknown>];
            } else {
              throw new CliError("JSON 文件内容须为对象或对象数组", { errType: "usage" });
            }
          } else {
            rows = parseCsv(loaded.content);
          }
        } else if (typeof flags.data === "string" && flags.data.trim()) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(flags.data);
          } catch (e) {
            throw new CliError(`--data JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`, {
              errType: "usage",
            });
          }
          if (Array.isArray(parsedJson)) {
            rows = parsedJson as Array<Record<string, unknown>>;
          } else if (parsedJson && typeof parsedJson === "object") {
            rows = [parsedJson as Record<string, unknown>];
          } else {
            throw new CliError("--data 须为 JSON 对象或对象数组", { errType: "usage" });
          }
        } else {
          throw new CliError("需要 --data '<json>' 或 --file <json_or_csv_path>", {
            errType: "usage",
            nextCommand: "feishu describe base record-add",
          });
        }

        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.addRecords(pos[2]!, rows, {
            table: typeof flags.table === "string" ? flags.table : undefined,
            view: typeof flags.view === "string" ? flags.view : undefined,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "record-update") {
        if (pos.length < 3 || typeof flags.record !== "string" || !flags.record) {
          throw new CliError("需要多维表 URL 与 --record <record_id>", {
            errType: "usage",
            nextCommand: "feishu describe base record-update",
          });
        }
        const rawJson =
          typeof flags.data === "string" && flags.data.trim()
            ? flags.data
            : typeof flags.file === "string" && flags.file
              ? readTextFileOrThrow(flags.file).content
              : "";
        if (!rawJson.trim()) {
          throw new CliError("需要 --data '<json>' 或 --file <json_path>", {
            errType: "usage",
            nextCommand: "feishu describe base record-update",
          });
        }
        let patchObj: unknown;
        try {
          patchObj = JSON.parse(rawJson);
        } catch (e) {
          throw new CliError(`更新字段 JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`, {
            errType: "usage",
          });
        }
        if (!patchObj || typeof patchObj !== "object" || Array.isArray(patchObj)) {
          throw new CliError("更新字段数据须为 JSON 对象", { errType: "usage" });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.updateRecord(pos[2]!, flags.record, patchObj as Record<string, unknown>, {
            table: typeof flags.table === "string" ? flags.table : undefined,
            view: typeof flags.view === "string" ? flags.view : undefined,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "record-rm") {
        if (pos.length < 3 || typeof flags.record !== "string" || !flags.record) {
          throw new CliError("需要多维表 URL 与 --record <rec_id[,rec_id2...]>", {
            errType: "usage",
            nextCommand: "feishu describe base record-rm",
          });
        }
        const ids = flags.record
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean);
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.deleteRecords(pos[2]!, ids, {
            table: typeof flags.table === "string" ? flags.table : undefined,
            view: typeof flags.view === "string" ? flags.view : undefined,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "table-add") {
        if (pos.length < 3 || typeof flags.name !== "string" || !flags.name) {
          throw new CliError("需要多维表 URL 与 --name <表名>", {
            errType: "usage",
            nextCommand: "feishu describe base table-add",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.addTable(pos[2]!, flags.name, {
            primaryFieldName: typeof flags.primary === "string" ? flags.primary : "名称",
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "table-rm") {
        if (pos.length < 3 || typeof flags.table !== "string" || !flags.table) {
          throw new CliError("需要多维表 URL 与 --table <table_id_or_name>", {
            errType: "usage",
            nextCommand: "feishu describe base table-rm",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(await client.deleteTable(pos[2]!, flags.table), { compact, write: opts.write });
        return 0;
      }

      if (canonical === "field-add") {
        if (pos.length < 3 || typeof flags.name !== "string" || !flags.name) {
          throw new CliError("需要多维表 URL 与 --name <字段名>", {
            errType: "usage",
            nextCommand: "feishu describe base field-add",
          });
        }
        const optsList =
          typeof flags.options === "string" && flags.options.trim()
            ? flags.options
                .split(/[,，]/)
                .map((x) => x.trim())
                .filter(Boolean)
            : undefined;
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.addField(pos[2]!, {
            table: typeof flags.table === "string" ? flags.table : undefined,
            name: flags.name,
            type: typeof flags.type === "string" ? flags.type : "text",
            options: optsList,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      if (canonical === "field-rm") {
        if (pos.length < 3 || typeof flags.field !== "string" || !flags.field) {
          throw new CliError("需要多维表 URL 与 --field <field_id_or_name>", {
            errType: "usage",
            nextCommand: "feishu describe base field-rm",
          });
        }
        const api = await FeishuAPI.create({ host, direct });
        const client = new BitableClient(api);
        emitOk(
          await client.deleteField(pos[2]!, flags.field, {
            table: typeof flags.table === "string" ? flags.table : undefined,
          }),
          { compact, write: opts.write },
        );
        return 0;
      }

      throw new CliError(`未知 base 子命令: ${sub || "(空)"}`, {
        errType: "usage",
        nextCommand: "feishu help base",
      });
    }

    throw new CliError(`未知命令: ${cmd}`, {
      errType: "usage",
      hint: "请运行 feishu help 查看全部域",
      nextCommand: "feishu help",
    });
  } catch (err) {
    const cliErr =
      err instanceof CliError
        ? err
        : new CliError(err instanceof Error ? err.message : String(err), { errType: "runtime" });
    return emitError(cliErr, { compact, write: opts.write });
  }
}

export async function main(): Promise<void> {
  const code = await runCli(Bun.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}

if (import.meta.main) {
  await main();
}
