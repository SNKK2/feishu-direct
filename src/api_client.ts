/**
 * 飞书云文档内部 HTTP 接口客户端：直接复用本机 Chrome 登录态，零开放平台 AppID。
 *
 * 鉴权三件套：
 *   1. Cookie（跨 .feishu.cn 及其内部子域，支持 Set-Cookie 轮转更新）
 *   2. 请求头 X-CSRFToken = cookie _csrf_token 原值
 *   3. Web 指纹头 Referer / doc-platform / doc-os / doc-biz / ccm-scene
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCdp } from "./cdp_client.ts";
import { hasIsolatedProfile, refreshCookiesFromIsolatedProfile } from "./chrome_profile.ts";
import {
  adler32,
  csAppend,
  csInsert,
  csReplace,
  csRewriteWithAttribs,
  normalizeHost,
  parseToken,
} from "./changeset.ts";
import { STATE_DIR } from "./daemon.ts";
import { getImageDimensions } from "./image_meta.ts";
import { CliError } from "./output.ts";
import {
  buildRichTextField,
  compileRichReplace,
  parseInlineMarkdown,
  type InlineAttrs,
} from "./rich_text.ts";

export { parseToken };

export const COOKIE_CACHE = path.join(STATE_DIR, "cookies.json");
export const COOKIE_TTL_SEC = 1800; // 30 分钟；CSRF 过期时亦会主动刷新重试

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

/** obj_type 映射（与飞书 Web 端官方枚举对齐：3=sheet, 8=bitable, 12=file, 22=docx） */
export const TYPE_NAME: Record<number, string> = {
  0: "folder",
  1: "doc",
  2: "doc",
  3: "sheet",
  8: "bitable",
  11: "mindnote",
  12: "file",
  22: "docx",
  30: "slides",
  36: "dashboard",
  44: "mindnote",
  51: "wiki",
  83: "bitable_table",
};

/** 列目录时纳入的 obj_type */
export const LIST_OBJ_TYPES = [0, 2, 22, 44, 3, 30, 8, 11, 12, 84, 123, 124, 113, 114];

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomAlnum(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return out;
}

export interface CookieCachePayload {
  ts: number;
  host?: string;
  cookies: Record<string, string>;
}

/** 从缓存中的 `domain|name` 键尝试推断用户飞书租户子域（避开通用公共/内部子域）。 */
function inferTenantHostFromCookies(cookies: Record<string, string>): string {
  const skipPrefixes = [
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
  for (const key of Object.keys(cookies)) {
    const sep = key.indexOf("|");
    if (sep === -1) continue;
    const dom = key.slice(0, sep);
    if (
      (dom.endsWith(".feishu.cn") || dom.endsWith(".larkoffice.com")) &&
      dom !== "feishu.cn" &&
      dom !== "larkoffice.com" &&
      !skipPrefixes.some((p) => dom.startsWith(p))
    ) {
      return dom;
    }
  }
  return "";
}

/** 读取本地 Cookie 缓存（校验 TTL 与 host 一致性；allowExpired 允许在 CDP 暂不可用时尝试复用旧 Cookie）。 */
export function loadCookieCache(
  expectedHost = "",
  cachePath = COOKIE_CACHE,
  opts: { allowExpired?: boolean } = {},
): CookieCachePayload | null {
  if (!fs.existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Partial<CookieCachePayload>;
    if (!raw || typeof raw.ts !== "number" || !raw.cookies) return null;
    if (!opts.allowExpired && Date.now() / 1000 - raw.ts > COOKIE_TTL_SEC) return null;
    if (!raw.cookies._csrf_token) return null;
    if (expectedHost && raw.host && normalizeHost(raw.host) !== normalizeHost(expectedHost)) {
      return null;
    }
    return {
      ts: raw.ts,
      host: raw.host,
      cookies: raw.cookies,
    };
  } catch {
    return null;
  }
}

/** 以 0o600 权限原子写入本地 Cookie 缓存，避免明文可读时间窗口。 */
export function saveCookieCache(
  cookies: Record<string, string>,
  host: string,
  cachePath = COOKIE_CACHE,
): void {
  const dir = path.dirname(cachePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  const payload: CookieCachePayload = {
    ts: Date.now() / 1000,
    host: normalizeHost(host),
    cookies,
  };
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(payload, null, 1), undefined, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, cachePath);
}

/** 通过 CDP（默认复用 daemon，支持 --direct）获取 Chrome 登录态 Cookie 与租户域名。 */
export async function fetchCookiesFromChrome(opts: {
  host?: string;
  direct?: boolean;
}): Promise<{ cookies: Record<string, string>; host: string }> {
  return withCdp({ direct: Boolean(opts.direct) }, async (cdp) => {
    const resolvedHost = opts.host
      ? normalizeHost(opts.host)
      : await cdp.detectFeishuHost("");
    const res = await cdp.send("Storage.getCookies", {});
    const list = ((res.result?.cookies ?? []) as Array<{
      domain?: string;
      name: string;
      value: string;
    }>);

    const out: Record<string, string> = {};
    for (const c of list) {
      const dom = (c.domain ?? "").replace(/^\./, "");
      if (dom.endsWith("feishu.cn") || dom.endsWith("larkoffice.com")) {
        out[`${dom}|${c.name}`] = c.value;
      }
    }
    const finalHost =
      resolvedHost && resolvedHost !== "feishu.cn" && resolvedHost !== "larkoffice.com"
        ? resolvedHost
        : inferTenantHostFromCookies(out) || resolvedHost;
    // 仅将与 finalHost 同根域的 Cookie 写入无前缀兼容键，避免 .larkoffice.com 与 .feishu.cn 互串覆盖
    const targetRoot = finalHost.toLowerCase().endsWith("larkoffice.com")
      ? "larkoffice.com"
      : "feishu.cn";
    const hostLower = finalHost.toLowerCase();
    for (const c of list) {
      const dom = (c.domain ?? "").replace(/^\./, "").toLowerCase();
      if (dom === hostLower) {
        out[c.name] = c.value;
      }
    }
    for (const c of list) {
      const dom = (c.domain ?? "").replace(/^\./, "").toLowerCase();
      if (dom === targetRoot && !(c.name in out)) {
        out[c.name] = c.value;
      }
    }
    return { cookies: out, host: finalHost };
  });
}

/** 轻量跨子域 CookieJar：按域名精确/后缀匹配，支持从 Set-Cookie 动态更新。 */
export class CookieJar {
  private entries: Map<string, string>;
  private defaultHost: string;

  constructor(cookies: Record<string, string>, defaultHost: string) {
    this.entries = new Map(Object.entries(cookies));
    this.defaultHost = normalizeHost(defaultHost);
  }

  getCsrfToken(targetHost = this.defaultHost): string {
    const host = normalizeHost(targetHost);
    const exact = this.entries.get(`${host}|_csrf_token`);
    if (exact) return exact;
    const rootDom = host.toLowerCase().endsWith("larkoffice.com") ? "larkoffice.com" : "feishu.cn";
    const sameRoot = this.entries.get(`${rootDom}|_csrf_token`);
    if (sameRoot) return sameRoot;
    return this.entries.get("_csrf_token") ?? "";
  }

  /** 为给定目标 URL 构建匹配的 Cookie 请求头（子域优先级高于父域）。 */
  buildCookieHeader(urlStr: string): string {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    // (name -> { value, specificity })
    const matched = new Map<string, { value: string; specificity: number }>();

    for (const [k, value] of this.entries) {
      const sep = k.indexOf("|");
      if (sep === -1) {
        // 无前缀裸键仅作为最低兜底（specificity=0），确保显式子域/根域键（如 feishu.cn|session）始终优先，
        // 避免历史残留裸键覆盖真实域 Cookie 或阻断 Set-Cookie 轮转更新
        if (hostname === this.defaultHost.toLowerCase()) {
          if (!matched.has(k)) {
            matched.set(k, { value, specificity: 0 });
          }
        }
        continue;
      }
      const dom = k.slice(0, sep).toLowerCase();
      const name = k.slice(sep + 1);
      if (hostname === dom || hostname.endsWith(`.${dom}`)) {
        const prev = matched.get(name);
        if (!prev || prev.specificity <= dom.length) {
          matched.set(name, { value, specificity: dom.length });
        }
      }
    }

    return Array.from(matched.entries())
      .map(([name, { value }]) => `${name}=${value}`)
      .join("; ");
  }

  /** 吸收响应头中的 Set-Cookie，保持轮转后的 _csrf_token 与 session 同步。 */
  absorbSetCookies(setCookieHeaders: string[], requestHost: string): boolean {
    let changed = false;
    for (const raw of setCookieHeaders) {
      const parts = raw.split(";").map((p) => p.trim());
      const first = parts[0];
      if (!first) continue;
      const eqIdx = first.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = first.slice(0, eqIdx).trim();
      const value = first.slice(eqIdx + 1).trim();
      let domain = normalizeHost(requestHost);
      for (const attr of parts.slice(1)) {
        if (attr.toLowerCase().startsWith("domain=")) {
          domain = attr.slice(7).trim().replace(/^\./, "");
        }
      }
      const key = `${domain}|${name}`;
      if (this.entries.get(key) !== value) {
        this.entries.set(key, value);
        if (name === "_csrf_token") {
          this.entries.set("_csrf_token", value);
        }
        changed = true;
      }
    }
    return changed;
  }

  toRecord(): Record<string, string> {
    return Object.fromEntries(this.entries.entries());
  }
}

export interface ApiResponse<T = Record<string, unknown>> {
  code: number;
  msg?: string;
  data?: T;
  [k: string]: unknown;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface FeishuAPIOptions {
  host?: string;
  direct?: boolean;
  cookieFile?: string;
  cachePath?: string;
  /** 可注入自定义 fetch（供单元测试 mock 网络请求） */
  fetchImpl?: FetchLike;
  /** 可注入自定义 Cookie 刷新回调（供单元测试验证 401/403 自动重取） */
  cookieLoader?: (force: boolean) => Promise<{ cookies: Record<string, string>; host: string }>;
  /** 可覆盖上传 prepare 轮询退避毫秒数（测试加速） */
  prepareRetryDelayMs?: number;
}

export interface DocBlockSummary {
  id: string;
  type: string;
  version: number;
  text: string;
  children: string[];
}

interface RawBlock {
  id?: string;
  version?: number;
  data?: {
    type?: string;
    parent_id?: string;
    children?: string[];
    text?: {
      initialAttributedTexts?: {
        text?: Record<string, string>;
        attribs?: Record<string, string>;
      };
      apool?: Record<string, unknown>;
    };
    image?: Record<string, unknown>;
    file?: { token?: string; [k: string]: unknown };
    [k: string]: unknown;
  };
}

interface ClientVarsData {
  block_map?: Record<string, RawBlock>;
  block_sequence?: string[];
  meta_map?: Record<string, { title?: string; [k: string]: unknown }>;
  has_more?: boolean;
}

interface DriveNode {
  token?: string;
  obj_token?: string;
  name?: string;
  url?: string;
  node_type?: number;
  icon_info?: string;
  edit_time?: number;
  _path?: string;
  [k: string]: unknown;
}

/** 飞书内部 HTTP 客户端。使用 `await FeishuAPI.create(...)` 完成异步鉴权初始化。 */
export class FeishuAPI {
  host: string;
  private direct: boolean;
  private cachePath: string;
  private staticCookieMode: boolean;
  private jar: CookieJar;
  private fetchImpl: FetchLike;
  private cookieLoader?: (force: boolean) => Promise<{ cookies: Record<string, string>; host: string }>;
  private prepareRetryDelayMs: number;
  private cachedUser: Record<string, unknown> | null = null;

  static readonly BLOCK_TYPES = [
    "text",
    "bullet",
    "ordered",
    "todo",
    "heading1",
    "heading2",
    "heading3",
    "heading4",
    "heading5",
    "heading6",
    "heading7",
    "heading8",
    "heading9",
    "quote",
    "code",
    "divider",
    "callout",
  ] as const;

  static readonly CALLOUT_THEMES: Record<string, [string, string]> = {
    red: ["rgb(254,241,241)", "rgb(251,191,188)"],
    orange: ["rgb(255,245,235)", "rgb(254,212,163)"],
    yellow: ["rgb(254,251,224)", "rgb(238,226,146)"],
    green: ["rgb(238,251,238)", "rgb(183,237,178)"],
    blue: ["rgb(238,246,254)", "rgb(168,209,250)"],
    purple: ["rgb(247,240,254)", "rgb(214,187,251)"],
    neutral: ["rgb(245,246,247)", "rgb(222,224,227)"],
  };

  /** 样式名 -> apool attrib 键值对（与 docs/api-notes.md 前端 JSON Schema 对齐）。 */
  static readonly STYLE_ATTRS: Record<string, [string, string]> = {
    bold: ["bold", "true"],
    italic: ["italic", "true"],
    underline: ["underline", "true"],
    strike: ["strikethrough", "true"],
    code: ["inlineCode", "true"],
  };

  constructor(
    host: string,
    cookies: Record<string, string>,
    opts: FeishuAPIOptions & { staticCookieMode?: boolean } = {},
  ) {
    this.host = normalizeHost(host);
    this.direct = Boolean(opts.direct);
    this.cachePath = opts.cachePath ?? COOKIE_CACHE;
    this.staticCookieMode = Boolean(opts.staticCookieMode);
    this.jar = new CookieJar(cookies, this.host);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.cookieLoader = opts.cookieLoader;
    this.prepareRetryDelayMs = opts.prepareRetryDelayMs ?? 900;
  }

  /** 创建并初始化 FeishuAPI：按 --host > FEISHU_HOST > 缓存 > Chrome 自动探测顺序解析租户与 Cookie。 */
  static async create(opts: FeishuAPIOptions = {}): Promise<FeishuAPI> {
    const cachePath = opts.cachePath ?? COOKIE_CACHE;
    const requestedHost = normalizeHost(opts.host || process.env.FEISHU_HOST || "");

    if (opts.cookieFile) {
      const raw = JSON.parse(fs.readFileSync(opts.cookieFile, "utf-8")) as
        | { cookies?: Record<string, string>; host?: string }
        | Record<string, string>;
      const cookies =
        raw && typeof raw === "object" && "cookies" in raw && raw.cookies
          ? (raw.cookies as Record<string, string>)
          : (raw as Record<string, string>);
      const fileHost =
        raw && typeof raw === "object" && "host" in raw && typeof raw.host === "string"
          ? normalizeHost(raw.host)
          : "";
      const host = requestedHost || fileHost || inferTenantHostFromCookies(cookies);
      if (!host) {
        throw new CliError("未能从参数或 Cookie 文件确定飞书租户域名，请传入 --host", {
          errType: "usage",
        });
      }
      return new FeishuAPI(host, cookies, { ...opts, staticCookieMode: true });
    }

    if (opts.cookieLoader) {
      const loaded = await opts.cookieLoader(false);
      const host = requestedHost || normalizeHost(loaded.host) || inferTenantHostFromCookies(loaded.cookies);
      if (!host) {
        throw new CliError("未能确定飞书租户域名，请通过 --host 或 FEISHU_HOST 指定", {
          errType: "auth",
        });
      }
      return new FeishuAPI(host, loaded.cookies, opts);
    }

    // 1. 本地持久缓存优先：只要磁盘已有有效格式 Cookie 与租户域名，直接走纯 HTTP（不再满 30 分钟强连 Chrome 弹窗）
    //    遇 CSRF 轮转或会话过期时，由请求层先走纯 HTTP 自动续签，再按需无头刷新隔离 Profile
    const cached = loadCookieCache(requestedHost, cachePath, { allowExpired: true });
    if (cached) {
      let host =
        requestedHost || normalizeHost(cached.host || "") || inferTenantHostFromCookies(cached.cookies);
      if (!host || host === "feishu.cn") {
        try {
          host = await withCdp({ direct: Boolean(opts.direct) }, (cdp) => cdp.detectFeishuHost(""));
        } catch {
          host = inferTenantHostFromCookies(cached.cookies);
        }
        if (host && host !== "feishu.cn") {
          saveCookieCache(cached.cookies, host, cachePath);
        }
      }
      if (host && host !== "feishu.cn") {
        return new FeishuAPI(host, cached.cookies, opts);
      }
    }

    // 2. 磁盘无可用缓存时：优先从已登录的隔离 Profile 无头零弹窗取 Cookie，其次回退主浏览器 CDP
    let fresh: { cookies: Record<string, string>; host: string } | null = null;
    if (!opts.direct && hasIsolatedProfile()) {
      try {
        fresh = await refreshCookiesFromIsolatedProfile({ host: requestedHost });
      } catch {
        fresh = null;
      }
    }
    if (!fresh) {
      try {
        fresh = await fetchCookiesFromChrome({ host: requestedHost, direct: opts.direct });
      } catch (cdpErr) {
        throw new CliError(
          `尚未找到本地飞书登录态：${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}`,
          {
            errType: "auth",
            subtype: "not_logged_in",
            hint: "推荐运行 feishu login 扫码登录一次（独立隔离 Profile，此后永久免弹窗）；或使用主浏览器调试后运行 feishu init --attach",
            nextCommand: "feishu login",
          },
        );
      }
    }
    if (!fresh.cookies._csrf_token) {
      throw new CliError("未获取到有效飞书登录态，请运行 feishu login 扫码登录", {
        errType: "auth",
        subtype: "cookie_missing",
        nextCommand: "feishu login",
      });
    }
    const finalHost = requestedHost || normalizeHost(fresh.host);
    if (!finalHost || finalHost === "feishu.cn") {
      throw new CliError(
        "未探测到具体飞书租户域名，请运行 feishu login 登录或通过 --host / FEISHU_HOST 指定",
        { errType: "auth", subtype: "host_unknown", nextCommand: "feishu login" },
      );
    }
    saveCookieCache(fresh.cookies, finalHost, cachePath);
    return new FeishuAPI(finalHost, fresh.cookies, opts);
  }

  /**
   * 纯 HTTP 静默刷新 CSRF Token（POST /accounts/csrf + 兜底 GET /drive/me/ 吸收 Set-Cookie），
   * 不启动任何浏览器、零弹窗；仅当确实拿到新 `_csrf_token` 时返回 true。
   */
  async refreshCsrfHttpOnly(): Promise<boolean> {
    if (this.staticCookieMode) return false;
    const beforeCsrf = this.jar.getCsrfToken(this.host);
    const probes: Array<{ method: "POST" | "GET"; url: string }> = [
      { method: "POST", url: `https://${this.host}/accounts/csrf` },
      { method: "GET", url: `https://${this.host}/drive/me/` },
    ];

    let changed = false;
    for (const p of probes) {
      try {
        const resp = await this.fetchImpl(p.url, {
          method: p.method,
          headers: this.buildHeaders(p.url, `https://${this.host}/drive/me/`, null),
          redirect: "manual",
        });
        const setCookies =
          typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
        if (setCookies.length > 0) {
          if (this.jar.absorbSetCookies(setCookies, this.host)) {
            changed = true;
          }
        }
        if (this.jar.getCsrfToken(this.host) && this.jar.getCsrfToken(this.host) !== beforeCsrf) {
          break;
        }
      } catch {
        // 单个探针失败继续尝试下一个
      }
    }

    if (changed && !this.cookieLoader) {
      try {
        saveCookieCache(this.jar.toRecord(), this.host, this.cachePath);
      } catch {
        // 忽略写缓存失败
      }
    }
    const afterCsrf = this.jar.getCsrfToken(this.host);
    return Boolean(afterCsrf && afterCsrf !== beforeCsrf);
  }

  /** 强制刷新 Cookie（优先隔离 Profile 无头零弹窗续签，其次回退主浏览器 CDP）。 */
  async refreshCookies(): Promise<void> {
    if (this.staticCookieMode) {
      throw new CliError("当前使用静态 Cookie 文件模式，无法自动刷新登录态", {
        errType: "auth",
        subtype: "auth_expired",
      });
    }

    let fresh: { cookies: Record<string, string>; host: string } | null = null;
    if (this.cookieLoader) {
      fresh = await this.cookieLoader(true);
    } else {
      if (!this.direct && hasIsolatedProfile()) {
        try {
          fresh = await refreshCookiesFromIsolatedProfile({ host: this.host });
        } catch {
          fresh = null;
        }
      }
      if (!fresh) {
        try {
          fresh = await fetchCookiesFromChrome({ host: this.host, direct: this.direct });
        } catch {
          throw new CliError("飞书登录态已过期，且无法自动刷新 Cookie", {
            errType: "auth",
            subtype: "session_expired",
            hint: "请运行 feishu login 扫码重新登录（独立隔离 Profile，后续永久免弹窗）",
            nextCommand: "feishu login",
          });
        }
      }
    }

    if (!fresh.cookies._csrf_token) {
      throw new CliError("刷新飞书登录态失败，请运行 feishu login 重新登录", {
        errType: "auth",
        subtype: "cookie_missing",
        nextCommand: "feishu login",
      });
    }
    this.jar = new CookieJar(fresh.cookies, this.host);
    this.cachedUser = null;
    if (!this.cookieLoader) {
      saveCookieCache(fresh.cookies, this.host, this.cachePath);
    }
  }

  // ---------------- 底层 HTTP 请求 ----------------

  private buildHeaders(urlStr: string, referer = "", contentType?: string | null): Record<string, string> {
    const rid = randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase();
    const targetHost = new URL(urlStr).hostname;
    const headers: Record<string, string> = {
      "X-CSRFToken": this.jar.getCsrfToken(targetHost),
      "X-Request-Id": rid,
      "Request-Id": rid,
      Origin: `https://${this.host}`,
      Referer: referer || `https://${this.host}/drive/me/`,
      "doc-platform": "web",
      "doc-os": "mac",
      "doc-biz": "Lark",
      "ccm-scene": "web",
      Accept: "application/json, text/plain, */*",
      "User-Agent": USER_AGENT,
    };
    const cookieHeader = this.jar.buildCookieHeader(urlStr);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    if (contentType !== null) {
      headers["Content-Type"] = contentType ?? "application/json";
    }
    return headers;
  }

  private isAuthOrCsrfFailure(status: number, json: ApiResponse): boolean {
    if (status === 401 || status === 403) return true;
    const code = Number(json.code);
    if (code === 5 || code === 401 || code === 403 || code === 99991663 || code === 99991668) {
      return true;
    }
    const msg = String(json.msg ?? "").toLowerCase();
    return (
      msg.includes("csrf") ||
      msg.includes("unauthorized") ||
      msg.includes("not login") ||
      msg.includes("log in again")
    );
  }

  private async request(
    method: "GET" | "POST",
    urlOrPath: string,
    opts: {
      referer?: string;
      json?: unknown;
      form?: Record<string, string>;
      urlEncoded?: URLSearchParams;
      bodyBytes?: Uint8Array;
      contentType?: string | null;
      extraHeaders?: Record<string, string>;
      timeoutMs?: number;
      allowAuthRetry?: boolean;
    } = {},
  ): Promise<ApiResponse> {
    const url = urlOrPath.startsWith("http") ? urlOrPath : `https://${this.host}${urlOrPath}`;
    const allowRetry = opts.allowAuthRetry ?? !this.staticCookieMode;

    const doFetch = async (): Promise<{ status: number; payload: ApiResponse }> => {
      let body: FormData | Uint8Array | string | undefined;
      let contentType: string | null | undefined = opts.contentType;

      if (opts.form) {
        const fd = new FormData();
        for (const [k, v] of Object.entries(opts.form)) {
          fd.append(k, v);
        }
        body = fd;
        // multipart boundary 由 fetch 自动生成，不能手动传 Content-Type
        contentType = null;
      } else if (opts.urlEncoded) {
        body = opts.urlEncoded.toString();
        contentType = contentType ?? "application/x-www-form-urlencoded;charset=UTF-8";
      } else if (opts.bodyBytes) {
        body = new Uint8Array(opts.bodyBytes);
        contentType = contentType ?? "application/octet-stream";
      } else if (opts.json !== undefined) {
        body = JSON.stringify(opts.json);
        contentType = contentType ?? "application/json";
      }

      const headers = this.buildHeaders(url, opts.referer, contentType);
    if (opts.extraHeaders) {
      Object.assign(headers, opts.extraHeaders);
    }
      const controller = new AbortController();
      const timeoutMs = opts.timeoutMs ?? 25_000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          method,
          headers,
          body,
          signal: controller.signal,
        });
      } catch (err) {
        throw new CliError(
          `HTTP 请求失败 (${method} ${url}): ${err instanceof Error ? err.message : String(err)}`,
          { errType: "network" },
        );
      } finally {
        clearTimeout(timer);
      }

      // 吸收轮转后的 Set-Cookie
      const setCookies =
        typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        const updated = this.jar.absorbSetCookies(setCookies, new URL(url).hostname);
        if (updated && !this.staticCookieMode && !this.cookieLoader) {
          try {
            saveCookieCache(this.jar.toRecord(), this.host, this.cachePath);
          } catch {
            // 忽略写缓存失败
          }
        }
      }

      const text = await resp.text();
      let payload: ApiResponse;
      try {
        payload = JSON.parse(text) as ApiResponse;
      } catch {
        payload = { code: resp.status, msg: text.slice(0, 200) };
      }
      return { status: resp.status, payload };
    };

    let { status, payload } = await doFetch();
    if (allowRetry && this.isAuthOrCsrfFailure(status, payload)) {
      // 生产模式下先尝试纯 HTTP 静默刷新 CSRF（零浏览器、零弹窗）；若仍失败再走浏览器级刷新
      if (!this.cookieLoader && (await this.refreshCsrfHttpOnly())) {
        ({ status, payload } = await doFetch());
      }
      if (this.isAuthOrCsrfFailure(status, payload)) {
        await this.refreshCookies();
        ({ status, payload } = await doFetch());
      }
    }
    return payload;
  }

  private assertOk(res: ApiResponse, action: string): void {
    if (res.code !== 0) {
      throw new CliError(`${action}失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { code: res.code, msg: res.msg ?? "", data: res.data },
      });
    }
  }

  get(urlOrPath: string, referer = ""): Promise<ApiResponse> {
    return this.request("GET", urlOrPath, { referer });
  }

  postJson(
    urlOrPath: string,
    json: unknown,
    referer = "",
    extraHeaders?: Record<string, string>,
  ): Promise<ApiResponse> {
    return this.request("POST", urlOrPath, { referer, json, extraHeaders });
  }

  postForm(urlOrPath: string, form: Record<string, string>, referer = ""): Promise<ApiResponse> {
    return this.request("POST", urlOrPath, { referer, form });
  }

  postUrlEncoded(
    urlOrPath: string,
    urlEncoded: URLSearchParams,
    referer = "",
  ): Promise<ApiResponse> {
    return this.request("POST", urlOrPath, { referer, urlEncoded });
  }

  // ---------------- 身份 ----------------

  async whoami(force = false): Promise<Record<string, unknown>> {
    if (!force && this.cachedUser) {
      return this.cachedUser;
    }
    const res = await this.get("/space/api/user/");
    this.assertOk(res, "获取当前登录身份");
    const data = (res.data ?? {}) as Record<string, unknown>;
    if (!data.id) {
      throw new CliError("获取当前登录身份失败：响应缺少用户 id，可能登录态已失效", {
        errType: "auth",
        nextCommand: "feishu status",
      });
    }
    this.cachedUser = data;
    return data;
  }

  async memberId(): Promise<string> {
    const u = await this.whoami();
    return String(u.id);
  }

  // ---------------- 读：文档块树 ----------------

  async clientVars(token: string): Promise<ClientVarsData> {
    const res = await this.get(
      `/space/api/docx/pages/client_vars?id=${encodeURIComponent(token)}`,
      `https://${this.host}/docx/${token}`,
    );
    this.assertOk(res, "读取文档内容");
    return (res.data ?? {}) as ClientVarsData;
  }

  static blockText(block: RawBlock | undefined): string {
    const parts = block?.data?.text?.initialAttributedTexts?.text ?? {};
    return Object.keys(parts)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => parts[k] ?? "")
      .join("");
  }

  async blocks(token: string): Promise<{
    token: string;
    title: string;
    count: number;
    has_more: boolean;
    blocks: DocBlockSummary[];
  }> {
    const d = await this.clientVars(token);
    const bm = d.block_map ?? {};
    const seq = d.block_sequence ?? [];
    const meta = Object.values(d.meta_map ?? {});
    const out: DocBlockSummary[] = seq.map((bid) => {
      const b = bm[bid];
      return {
        id: bid,
        type: b?.data?.type ?? "",
        version: b?.version ?? 0,
        text: FeishuAPI.blockText(b),
        children: b?.data?.children ?? [],
      };
    });
    return {
      token,
      title: meta[0]?.title ?? "",
      count: out.length,
      has_more: Boolean(d.has_more),
      blocks: out,
    };
  }

  async docText(token: string): Promise<string> {
    const b = await this.blocks(token);
    const lines: string[] = [];
    for (const x of b.blocks) {
      if (x.type === "page" || x.type === "table" || x.type === "table_cell") continue;
      if (x.text) lines.push(x.text);
    }
    return lines.join("\n");
  }

  // ---------------- 写：底层 user_change 提交 ----------------

  static newBlockId(): string {
    return randomAlnum(27);
  }

  private async commitRaw(
    token: string,
    changeMap: Record<string, unknown>,
  ): Promise<ApiResponse> {
    const uid = await this.memberId();
    const body = {
      member_id: uid,
      uuid: randomUUID(),
      page_id: token,
      change_map: changeMap,
    };
    return this.postJson(
      "/space/api/docx/blocks/user_change/",
      body,
      `https://${this.host}/docx/${token}`,
    );
  }

  private textBlockPayload(
    parentId: string,
    uid: string,
    tp = "text",
    opts: {
      text?: string;
      rich?: boolean;
      baseAttrs?: InlineAttrs;
      align?: string;
      folded?: boolean;
    } = {},
  ): Record<string, unknown> {
    const textField = opts.text
      ? buildRichTextField(opts.text, uid, { rich: opts.rich, baseAttrs: opts.baseAttrs })
      : {
          initialAttributedTexts: { text: { "0": "" }, attribs: { "0": "" } },
          apool: { numToAttrib: {}, nextNum: 0 },
        };
    const obj: Record<string, unknown> = {
      parent_id: parentId,
      type: tp,
      children: [],
      comments: [],
      revisions: [],
      author: uid,
      text: textField,
      folded: Boolean(opts.folded),
    };
    if (opts.align) obj.align = opts.align;
    return obj;
  }

  /** 写入块文本（easysync changeset）。若版本省略则自动读取当前版本。 */
  async commitText(
    token: string,
    blockId: string,
    cs: string,
    version?: number,
  ): Promise<ApiResponse> {
    const uid = await this.memberId();
    let ver = version;
    if (ver === undefined || ver <= 0) {
      const bm = (await this.clientVars(token)).block_map ?? {};
      ver = bm[blockId]?.version ?? 1;
    }
    return this.commitRaw(token, {
      [blockId]: {
        id: blockId,
        version: ver,
        payload: {
          ops: [
            {
              p: ["text"],
              subType: {
                t: "easysync",
                o: {
                  zone_changesets: { "0": cs },
                  apool: { numToAttrib: { "0": ["author", uid] }, nextNum: 1 },
                },
              },
            },
          ],
        },
      },
    });
  }

  // ---------------- 写：块级增删改 ----------------

  private resolveInsertIndex(children: string[], index: number): number {
    if (index < 0 || index > children.length) return children.length;
    return index;
  }

  async addTextBlock(
    token: string,
    opts: {
      parentId?: string;
      index?: number;
      text?: string;
      rich?: boolean;
      align?: string;
      bold?: boolean;
      italic?: boolean;
      color?: string;
    } = {},
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const bm = d.block_map ?? {};
    const parentId = opts.parentId || token;
    const parent = bm[parentId];
    if (!parent) {
      throw new CliError(`父块不存在: ${parentId}`, { errType: "feishu_api" });
    }
    const kids = parent.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, opts.index ?? -1);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();
    const baseAttrs: InlineAttrs = {};
    if (opts.bold) baseAttrs.bold = true;
    if (opts.italic) baseAttrs.italic = true;
    if (opts.color) baseAttrs.textHighlight = opts.color;

    const payloadObj = this.textBlockPayload(parentId, uid, "text", {
      text: opts.text ?? "",
      rich: opts.rich ?? true,
      baseAttrs,
      align: opts.align,
    });

    const r1 = await this.commitRaw(token, {
      [bid]: {
        id: bid,
        version: 0,
        payload: { ops: [{ p: [], action: { oi: payloadObj } }] },
      },
      [parentId]: {
        id: parentId,
        version: parent.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r1, "新建文本块");

    return {
      block_id: bid,
      parent_id: parentId,
      index: idx,
      create: { code: r1.code, msg: r1.msg ?? "" },
    };
  }

  /** 直接新建列表块（bullet / ordered / todo），一步携带行内富文本。 */
  async addListBlock(
    token: string,
    listType: "bullet" | "ordered" | "todo",
    opts: {
      text?: string;
      rich?: boolean;
      seq?: string;
      done?: boolean;
      parentId?: string;
      index?: number;
    } = {},
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const bm = d.block_map ?? {};
    const parentId = opts.parentId || token;
    const parent = bm[parentId];
    if (!parent) {
      throw new CliError(`父块不存在: ${parentId}`, { errType: "feishu_api" });
    }
    const kids = parent.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, opts.index ?? -1);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const payloadObj = this.textBlockPayload(parentId, uid, listType, {
      text: opts.text ?? "",
      rich: opts.rich ?? true,
    });
    if (listType === "ordered" && opts.seq) payloadObj.seq = opts.seq;
    if (listType === "todo") payloadObj.done = Boolean(opts.done);

    const r = await this.commitRaw(token, {
      [bid]: { id: bid, version: 0, payload: { ops: [{ p: [], action: { oi: payloadObj } }] } },
      [parentId]: {
        id: parentId,
        version: parent.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r, `创建 ${listType} 列表块`);
    return { block_id: bid, type: listType, index: idx, code: r.code, msg: r.msg ?? "" };
  }

  /** 用 Markdown 行内富文本直接替换指定块内容（支持局部粗体/行内代码/链接/颜色混排）。 */
  async setBlockRichText(
    token: string,
    blockId: string,
    mdText: string,
    baseAttrs: InlineAttrs = {},
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const blk = (d.block_map ?? {})[blockId];
    if (!blk) {
      throw new CliError(`块不存在: ${blockId}`, { errType: "feishu_api" });
    }
    const cur = FeishuAPI.blockText(blk);
    const uid = await this.memberId();
    const runs = parseInlineMarkdown(mdText, baseAttrs);
    const { changeset, apool } = compileRichReplace(cur, runs, uid);
    const r = await this.commitRaw(token, {
      [blockId]: {
        id: blockId,
        version: blk.version ?? 1,
        payload: {
          ops: [
            {
              p: ["text"],
              subType: {
                t: "easysync",
                o: {
                  zone_changesets: { "0": changeset },
                  apool,
                },
              },
            },
          ],
        },
      },
    });
    this.assertOk(r, "写入富文本");
    return { code: r.code, msg: r.msg ?? "", before: cur, changeset };
  }

  private async safeDeleteBlock(token: string, blockId: string): Promise<void> {
    try {
      await this.deleteBlock(token, blockId);
    } catch {
      // 兜底清理异常不覆盖原始上传错误
    }
  }

  /** 从所属父块的 children 摘除指定块（自动按 parent_id 定位，支持根块与容器子块）。 */
  async deleteBlock(token: string, blockId: string): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const bm = d.block_map ?? {};
    const target = bm[blockId];
    const parentId = target?.data?.parent_id || token;
    let parent = bm[parentId];
    let kids = parent?.data?.children ?? [];
    let resolvedParentId = parentId;

    if (!kids.includes(blockId)) {
      // 若 parent_id 缺失或与树结构不一致，兜底扫描所有块查找真实父块
      let foundParent: string | null = null;
      for (const [pid, blk] of Object.entries(bm)) {
        if ((blk.data?.children ?? []).includes(blockId)) {
          foundParent = pid;
          break;
        }
      }
      if (!foundParent) {
        throw new CliError(`块不存在于文档任意父块的 children 中: ${blockId}`, {
          errType: "feishu_api",
        });
      }
      resolvedParentId = foundParent;
      parent = bm[foundParent];
      kids = parent?.data?.children ?? [];
    }

    const idx = kids.indexOf(blockId);
    const r = await this.commitRaw(token, {
      [resolvedParentId]: {
        id: resolvedParentId,
        version: parent?.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { ld: blockId } }] },
      },
    });
    this.assertOk(r, "删除块");
    return {
      code: r.code,
      msg: r.msg ?? "",
      block_id: blockId,
      parent_id: resolvedParentId,
      index: idx,
    };
  }

  /** 清空文档根节点下的全部顶层子块（倒序批量 ld 摘除，保留原文档 URL、标题与分享权限）。 */
  async clearDocumentBlocks(token: string): Promise<{ removed: number }> {
    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    if (kids.length === 0) return { removed: 0 };

    // 倒序删除避免前移下标错位
    const ops = [];
    for (let i = kids.length - 1; i >= 0; i--) {
      ops.push({ p: ["children", i], action: { ld: kids[i] } });
    }
    const r = await this.commitRaw(token, {
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops },
      },
    });
    this.assertOk(r, "清空文档块");
    return { removed: kids.length };
  }

  /**
   * 纯 HTTP 读取文档评论（局部划词评论、全文评论与已解决历史评论，含引用原文与嵌套回复）。
   */
  async listComments(
    token: string,
    opts: { scope?: "all" | "open" | "resolved" | "whole" | "part"; objType?: number } = {},
  ): Promise<{
    token: string;
    counts: { part: number; whole: number; resolved: number; total: number };
    comments: Array<{
      comment_id: string;
      kind: "whole" | "part";
      resolved: boolean;
      quote: string;
      create_timestamp: number;
      update_timestamp: number;
      replies: Array<{
        reply_id: string;
        user_id: string;
        author: string;
        content: string;
        create_time: string;
        update_time: string;
        reactions: Array<{ key: string; count: number; reacted: boolean }>;
      }>;
    }>;
  }> {
    const objType = opts.objType ?? 22;
    const scope = opts.scope ?? "all";
    const referer = `https://${this.host}/docx/${token}`;

    const allRes = await this.postJson(
      `/space/api/comment/commentid/all?obj_type=${objType}&token=${encodeURIComponent(token)}` +
        `&comment_type_list=0&comment_type_list=1&need_comment_relations=true`,
      undefined,
      referer,
    );
    this.assertOk(allRes, "拉取评论 ID 列表");

    const allData = (allRes.data ?? {}) as {
      partCommentIDs?: string[];
      wholeCommentIDs?: string[];
      finishCommentIDs?: string[];
      entities?: { users?: Record<string, { name?: string; cn_name?: string }> };
    };
    const partIds = allData.partCommentIDs ?? [];
    const wholeIds = allData.wholeCommentIDs ?? [];
    const resolvedIds = allData.finishCommentIDs ?? [];

    let selectedIds: string[];
    if (scope === "open") {
      selectedIds = [...partIds, ...wholeIds];
    } else if (scope === "resolved") {
      selectedIds = [...resolvedIds];
    } else if (scope === "whole") {
      selectedIds = [...wholeIds];
    } else if (scope === "part") {
      selectedIds = [...partIds];
    } else {
      selectedIds = [...partIds, ...wholeIds, ...resolvedIds];
    }

    // 去重保持顺序
    const uniqueIds = Array.from(new Set(selectedIds));
    const commentsMap: Record<string, any> = {};
    const usersMap: Record<string, { name?: string; cn_name?: string }> = {
      ...(allData.entities?.users ?? {}),
    };
    const reactionsByReply = new Map<
      string,
      Array<{ key: string; count: number; reacted: boolean }>
    >();

    // 每批 50 条批量拉取评论详情、回复与点赞 reaction
    for (let i = 0; i < uniqueIds.length; i += 50) {
      const slice = uniqueIds.slice(i, i + 50);
      const params = new URLSearchParams();
      params.set("obj_type", String(objType));
      params.set("token", token);
      for (const id of slice) {
        params.append("comment_ids", id);
      }
      params.set("need_msg_box_version", "true");
      params.set("need_reply", "true");
      params.set("need_reaction", "true");
      params.set("no_need_comment_relations", "true");

      const batchRes = await this.postUrlEncoded("/space/api/comment/batch", params, referer);
      this.assertOk(batchRes, "拉取评论详情");
      const batchData = (batchRes.data ?? {}) as {
        comments?: Record<string, any>;
        entities?: { users?: Record<string, { name?: string; cn_name?: string }> };
        reactions?: Array<{
          refer_key?: string;
          reaction_key?: string;
          count?: number;
          cur_user?: { react?: boolean };
        }>;
      };
      Object.assign(commentsMap, batchData.comments ?? {});
      Object.assign(usersMap, batchData.entities?.users ?? {});
      for (const rx of batchData.reactions ?? []) {
        const rk = String(rx.refer_key ?? "");
        const count = Number(rx.count ?? 0);
        if (!rk || count <= 0 || !rx.reaction_key) continue;
        const list = reactionsByReply.get(rk) ?? [];
        list.push({
          key: String(rx.reaction_key),
          count,
          reacted: Boolean(rx.cur_user?.react),
        });
        reactionsByReply.set(rk, list);
      }
    }

    const formatted = uniqueIds
      .map((id) => commentsMap[id])
      .filter((c) => c && Number(c.delete_flag ?? 0) === 0)
      .map((c) => {
        const replies = ((c.comment_list ?? []) as Array<Record<string, any>>)
          .filter((r) => Number(r.delete_flag ?? 0) === 0)
          .map((r) => {
            const uid = String(r.user_id ?? "");
            const replyId = String(r.reply_id ?? "");
            const author =
              String(r.name || usersMap[uid]?.cn_name || usersMap[uid]?.name || uid || "");
            return {
              reply_id: replyId,
              user_id: uid,
              author,
              content: String(r.content ?? ""),
              create_time: String(r.create_time ?? ""),
              update_time: String(r.update_time ?? ""),
              reactions: reactionsByReply.get(replyId) ?? [],
            };
          });
        return {
          comment_id: String(c.comment_id ?? ""),
          kind: (Number(c.is_whole) === 1 ? "whole" : "part") as "whole" | "part",
          resolved: Number(c.finish) === 1,
          quote: String(c.quote ?? ""),
          create_timestamp: Number(c.create_timestamp ?? 0),
          update_timestamp: Number(c.update_timestamp ?? 0),
          replies,
        };
      });

    return {
      token,
      counts: {
        part: partIds.length,
        whole: wholeIds.length,
        resolved: resolvedIds.length,
        total: formatted.length,
      },
      comments: formatted,
    };
  }

  /**
   * 纯 HTTP 添加文档评论（不传 quote 为全文评论，传入 quote 为带引文的局部评论）。
   */
  async addComment(
    token: string,
    opts: { content: string; quote?: string; notify?: boolean; objType?: number },
  ): Promise<Record<string, unknown>> {
    const content = opts.content.trim();
    if (!content) {
      throw new CliError("评论内容不能为空", { errType: "usage" });
    }
    const objType = opts.objType ?? 22;
    const quote = (opts.quote ?? "").trim();
    const isWhole = quote ? "0" : "1";
    const referer = `https://${this.host}/docx/${token}`;

    const params = new URLSearchParams({
      obj_type: String(objType),
      token,
      biz_type: "0",
      parent_type: "",
      parent_token: "",
      is_whole: isWhole,
      quote,
      content,
      comment_uuid: randomUUID(),
      reply_uuid: randomUUID(),
      extra: JSON.stringify({ image_list: [], image_extra_list: {} }),
      comment_extra: JSON.stringify({ visibility: 0 }),
      notify: String(opts.notify ?? true),
    });

    const res = await this.postUrlEncoded("/space/api/comment/add/", params, referer);
    this.assertOk(res, "添加评论");
    const d = (res.data ?? {}) as {
      comment_id?: string;
      comment?: { comment_list?: Array<{ reply_id?: string; create_time?: string }> };
    };
    const firstReply = d.comment?.comment_list?.[0];
    return {
      token,
      comment_id: String(d.comment_id ?? ""),
      reply_id: String(firstReply?.reply_id ?? ""),
      kind: quote ? "part" : "whole",
      quote,
      content,
      create_time: String(firstReply?.create_time ?? ""),
      code: res.code,
      msg: res.msg ?? "",
    };
  }

  /** 纯 HTTP 回复已有评论（挂到指定 comment_id 下）。 */
  async replyComment(
    token: string,
    commentId: string,
    opts: { content: string; notify?: boolean; objType?: number },
  ): Promise<Record<string, unknown>> {
    const cid = commentId.trim();
    const content = opts.content.trim();
    if (!cid) {
      throw new CliError("缺少目标评论 ID（--comment）", { errType: "usage" });
    }
    if (!content) {
      throw new CliError("回复内容不能为空", { errType: "usage" });
    }
    const objType = opts.objType ?? 22;
    const referer = `https://${this.host}/docx/${token}`;

    const params = new URLSearchParams({
      obj_type: String(objType),
      token,
      comment_id: cid,
      content,
      reply_uuid: randomUUID(),
      extra: JSON.stringify({ image_list: [], image_extra_list: {} }),
      notify: String(opts.notify ?? true),
    });

    const res = await this.postUrlEncoded("/space/api/comment/reply/add/", params, referer);
    this.assertOk(res, "回复评论");
    const d = (res.data ?? {}) as {
      comment_id?: string;
      reply_id?: string;
      create_time?: string;
    };
    return {
      token,
      comment_id: String(d.comment_id ?? cid),
      reply_id: String(d.reply_id ?? ""),
      content,
      create_time: String(d.create_time ?? ""),
      code: res.code,
      msg: res.msg ?? "",
    };
  }

  /** 常用点赞/表情回应别名映射到飞书 reaction_key。 */
  static readonly REACTION_ALIASES: Record<string, string> = {
    like: "THUMBSUP",
    thumbsup: "THUMBSUP",
    "👍": "THUMBSUP",
    "+1": "JIAYI",
    jiayi: "JIAYI",
    ok: "OK",
    "👌": "OK",
    heart: "HEART",
    "❤️": "HEART",
    "❤": "HEART",
    applause: "APPLAUSE",
    "👏": "APPLAUSE",
    done: "DONE",
    "✅": "DONE",
    smile: "SMILE",
    "😄": "SMILE",
    thanks: "THANKS",
    "🙏": "THANKS",
    fire: "FIRE",
    "🔥": "FIRE",
  };

  static resolveReactionKey(raw = "THUMBSUP"): string {
    const trimmed = (raw || "THUMBSUP").trim();
    if (!trimmed) return "THUMBSUP";
    return FeishuAPI.REACTION_ALIASES[trimmed.toLowerCase()] ?? FeishuAPI.REACTION_ALIASES[trimmed] ?? trimmed;
  }

  /**
   * 纯 HTTP 给评论发言添加或取消点赞/表情回应（支持直接传 replyId，或传 commentId 自动定位首条主发言）。
   */
  async reactComment(
    token: string,
    opts: {
      replyId?: string;
      commentId?: string;
      emoji?: string;
      remove?: boolean;
      objType?: number;
    },
  ): Promise<Record<string, unknown>> {
    let replyId = (opts.replyId ?? "").trim();
    const commentId = (opts.commentId ?? "").trim();
    const objType = opts.objType ?? 22;

    if (!replyId) {
      if (!commentId) {
        throw new CliError("需要提供 --reply <reply_id> 或 --comment <comment_id>", {
          errType: "usage",
        });
      }
      const listed = await this.listComments(token, { scope: "all", objType });
      const target = listed.comments.find((c) => c.comment_id === commentId);
      replyId = target?.replies?.[0]?.reply_id ?? "";
      if (!replyId) {
        throw new CliError(`未找到评论 ${commentId} 对应的主发言 reply_id`, {
          errType: "feishu_api",
        });
      }
    }

    const reactionKey = FeishuAPI.resolveReactionKey(opts.emoji || "THUMBSUP");
    const referer = `https://${this.host}/docx/${token}`;
    const endpoint = opts.remove ? "/space/api/reaction/delete/" : "/space/api/reaction/add/";
    const params = new URLSearchParams({
      refer_key: replyId,
      reaction_key: reactionKey,
      refer_type: "COMMENT_REACTION",
      obj_type: String(objType),
      obj_token: token,
    });

    const res = await this.postUrlEncoded(endpoint, params, referer);
    this.assertOk(res, opts.remove ? "取消评论点赞" : "评论点赞");
    const d = (res.data ?? {}) as { count?: number; cur_user?: { react?: boolean } };
    return {
      token,
      ...(commentId ? { comment_id: commentId } : {}),
      reply_id: replyId,
      reaction_key: reactionKey,
      action: opts.remove ? "remove" : "add",
      count: Number(d.count ?? 0),
      reacted: Boolean(d.cur_user?.react),
      code: res.code,
      msg: res.msg ?? "",
    };
  }

  /** 纯 HTTP 标记评论为已解决或重新打开。 */
  async resolveComment(
    token: string,
    commentId: string,
    resolved = true,
    objType = 22,
  ): Promise<Record<string, unknown>> {
    const cid = commentId.trim();
    if (!cid) {
      throw new CliError("缺少目标评论 ID（--comment）", { errType: "usage" });
    }
    const referer = `https://${this.host}/docx/${token}`;
    const params = new URLSearchParams({
      obj_type: String(objType),
      token,
      comment_id: cid,
      finish: resolved ? "1" : "0",
    });
    const res = await this.postUrlEncoded("/space/api/comment/update/", params, referer);
    this.assertOk(res, resolved ? "解决评论" : "重新打开评论");
    return {
      token,
      comment_id: cid,
      resolved,
      code: res.code,
      msg: res.msg ?? "",
    };
  }

  async setBlockText(
    token: string,
    blockId: string,
    text: string,
    mode: "replace" | "append" | "prepend" | "insert" = "replace",
    pos = 0,
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const blk = (d.block_map ?? {})[blockId];
    if (!blk) {
      throw new CliError(`块不存在: ${blockId}`, { errType: "feishu_api" });
    }
    const cur = FeishuAPI.blockText(blk);
    let cs: string;
    if (mode === "append") {
      cs = csAppend(cur, text);
    } else if (mode === "prepend") {
      cs = csInsert(cur, 0, text);
    } else if (mode === "insert") {
      cs = csInsert(cur, pos, text);
    } else {
      cs = csReplace(cur, text);
    }
    const res = await this.commitText(token, blockId, cs, blk.version ?? 1);
    this.assertOk(res, "修改块文本");
    return {
      code: res.code,
      msg: res.msg ?? "",
      before: cur,
      changeset: cs,
      accept: (res.data as Record<string, unknown> | undefined)?.type,
    };
  }

  async setBlockProp(
    token: string,
    blockId: string,
    key: string,
    value: unknown,
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const blk = (d.block_map ?? {})[blockId];
    if (!blk) {
      throw new CliError(`块不存在: ${blockId}`, { errType: "feishu_api" });
    }
    let cur = blk.data?.[key];
    if (cur === undefined) {
      const defaults: Record<string, unknown> = {
        align: "",
        done: false,
        folded: false,
        hidden: false,
        locked: false,
      };
      cur = defaults[key];
    }
    const r = await this.commitRaw(token, {
      [blockId]: {
        id: blockId,
        version: blk.version ?? 1,
        payload: { ops: [{ p: [key], action: { od: cur, oi: value } }] },
      },
    });
    this.assertOk(r, `设置块属性(${key})`);
    return { code: r.code, msg: r.msg ?? "", key, from: cur, to: value };
  }

  async setBlockType(token: string, blockId: string, newType: string): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const blk = (d.block_map ?? {})[blockId];
    if (!blk) {
      throw new CliError(`块不存在: ${blockId}`, { errType: "feishu_api" });
    }
    const cur = blk.data?.type || "text";
    const r = await this.commitRaw(token, {
      [blockId]: {
        id: blockId,
        version: blk.version ?? 1,
        payload: { ops: [{ p: ["type"], action: { od: cur, oi: newType } }] },
      },
    });
    this.assertOk(r, "转换块类型");
    return { code: r.code, msg: r.msg ?? "", from: cur, to: newType };
  }

  /** 底层统一实现：整块文本按新 attrib 集重写（delta=0 且完整携带多行 |N 标记）。 */
  private async rewriteWithAttribs(
    token: string,
    blockId: string,
    styles: string[],
    pairs: Array<[string, string]>,
    keepAuthor = true,
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const blk = (d.block_map ?? {})[blockId];
    if (!blk) {
      throw new CliError(`块不存在: ${blockId}`, { errType: "feishu_api" });
    }
    const text = FeishuAPI.blockText(blk);
    const uid = await this.memberId();

    const numToAttrib: Record<string, [string, string]> = {};
    const attribToNum: Record<string, number> = {};
    const sets: string[] = [];
    let idx = 0;

    const addPair = (k: string, v: string) => {
      const composite = `${k},${v}`;
      if (composite in attribToNum) return;
      numToAttrib[String(idx)] = [k, v];
      attribToNum[composite] = idx;
      sets.push(`*${idx}`);
      idx++;
    };

    if (keepAuthor) {
      addPair("author", uid);
    }
    for (const name of styles) {
      const pair = FeishuAPI.STYLE_ATTRS[name];
      if (!pair) {
        throw new CliError(
          `未知样式: ${name}，可用: ${Object.keys(FeishuAPI.STYLE_ATTRS).join(", ")}`,
          { errType: "usage" },
        );
      }
      addPair(pair[0], pair[1]);
    }
    for (const [k, v] of pairs) {
      addPair(k, v);
    }

    const cs = csRewriteWithAttribs(text, sets);
    const r = await this.commitRaw(token, {
      [blockId]: {
        id: blockId,
        version: blk.version ?? 1,
        payload: {
          ops: [
            {
              p: ["text"],
              subType: {
                t: "easysync",
                o: {
                  zone_changesets: { "0": cs },
                  apool: { numToAttrib, nextNum: idx, attribToNum },
                },
              },
            },
          ],
        },
      },
    });
    this.assertOk(r, "设置文字样式");

    const after = ((await this.clientVars(token)).block_map ?? {})[blockId];
    const t = after?.data?.text;
    return {
      code: r.code,
      msg: r.msg ?? "",
      changeset: cs,
      attribs: t?.initialAttributedTexts?.attribs,
      apool: t?.apool,
    };
  }

  async setBlockStyle(
    token: string,
    blockId: string,
    styles: string[],
    keepAuthor = true,
  ): Promise<Record<string, unknown>> {
    return this.rewriteWithAttribs(token, blockId, styles, [], keepAuthor);
  }

  async setBlockColor(
    token: string,
    blockId: string,
    opts: { textColor?: string; bgColor?: string; extraStyles?: string[] },
  ): Promise<Record<string, unknown>> {
    const pairs: Array<[string, string]> = [];
    if (opts.textColor) pairs.push(["textHighlight", opts.textColor]);
    if (opts.bgColor) pairs.push(["textHighlightBackground", opts.bgColor]);
    return this.rewriteWithAttribs(token, blockId, opts.extraStyles ?? [], pairs);
  }

  // ---------------- 写：结构化块（标题/分割线/引用/高亮/代码/表格） ----------------

  private async addSimpleBlock(
    token: string,
    tp: string,
    text = "",
    index = -1,
    extra: Record<string, unknown> = {},
    textOpts: { rich?: boolean; baseAttrs?: InlineAttrs; folded?: boolean; align?: string } = {},
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, index);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const obj = {
      ...this.textBlockPayload(token, uid, tp, {
        text,
        rich: textOpts.rich ?? (tp !== "code"),
        baseAttrs: textOpts.baseAttrs,
        folded: textOpts.folded,
        align: textOpts.align,
      }),
      ...extra,
    };
    const r = await this.commitRaw(token, {
      [bid]: { id: bid, version: 0, payload: { ops: [{ p: [], action: { oi: obj } }] } },
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r, `创建 ${tp} 块`);

    return {
      block_id: bid,
      type: tp,
      index: idx,
      create: { code: r.code, msg: r.msg ?? "" },
    };
  }

  /** 通用容器块（callout / quote_container），确保至少包含一个子文本块，并一步写入富文本。 */
  private async addContainerBlock(
    token: string,
    tp: string,
    extra: Record<string, unknown>,
    childText = "",
    index = -1,
    rich = true,
  ): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, index);
    const bid = FeishuAPI.newBlockId();
    const childId = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const containerObj: Record<string, unknown> = {
      parent_id: token,
      type: tp,
      children: [childId],
      comments: [],
      revisions: [],
      author: uid,
      folded: false,
      ...extra,
    };
    if (!Array.isArray(containerObj.children) || containerObj.children.length === 0) {
      throw new CliError(`容器块 ${tp} 必须至少包含一个子块`, { errType: "runtime" });
    }

    const childPayload = this.textBlockPayload(bid, uid, "text", {
      text: childText,
      rich,
    });

    const r = await this.commitRaw(token, {
      [bid]: { id: bid, version: 0, payload: { ops: [{ p: [], action: { oi: containerObj } }] } },
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
      [childId]: {
        id: childId,
        version: 0,
        payload: { ops: [{ p: [], action: { oi: childPayload } }] },
      },
    });
    this.assertOk(r, `创建容器块(${tp})`);

    return {
      block_id: bid,
      child_id: childId,
      type: tp,
      index: idx,
      create: { code: r.code, msg: r.msg ?? "" },
    };
  }

  async addHeading(
    token: string,
    text = "",
    level = 2,
    index = -1,
    opts: { folded?: boolean; rich?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (!Number.isInteger(level) || level < 1 || level > 9) {
      throw new CliError(`标题级别 level 必须在 1~9 之间，收到: ${level}`, { errType: "usage" });
    }
    return this.addSimpleBlock(token, `heading${level}`, text, index, {}, {
      folded: opts.folded,
      rich: opts.rich ?? true,
    });
  }

  async addDivider(token: string, index = -1): Promise<Record<string, unknown>> {
    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, index);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const r = await this.commitRaw(token, {
      [bid]: {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  parent_id: token,
                  type: "divider",
                  children: [],
                  comments: [],
                  revisions: [],
                  author: uid,
                  folded: false,
                },
              },
            },
          ],
        },
      },
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r, "插入分割线");
    return { block_id: bid, index: idx, code: r.code, msg: r.msg ?? "" };
  }

  static readonly EMOJI_ID_MAP: Record<string, { id: string; value: string }> = {
    "💡": { id: "bulb", value: "1f4a1" },
    "📘": { id: "blue_book", value: "1f4d8" },
    "🔗": { id: "link", value: "1f517" },
    "📌": { id: "pushpin", value: "1f4cc" },
    "⚠️": { id: "warning", value: "26a0" },
    "⚠": { id: "warning", value: "26a0" },
    "🚨": { id: "rotating_light", value: "1f6a8" },
    "✅": { id: "white_check_mark", value: "2705" },
    "❌": { id: "x", value: "274c" },
    "📝": { id: "memo", value: "1f4dd" },
    "ℹ️": { id: "information_source", value: "2139" },
    "🔥": { id: "fire", value: "1f525" },
    "🚀": { id: "rocket", value: "1f680" },
  };

  /** 将 emoji 字符解析为飞书 callout 所需的 emoji_id 与十六进制 emoji_value（避免误用 "x" 渲染成红叉）。 */
  static resolveCalloutEmoji(emoji: string): { emoji_id: string; emoji_value: string } {
    const trimmed = (emoji || "💡").trim();
    const mapped = FeishuAPI.EMOJI_ID_MAP[trimmed];
    if (mapped) return { emoji_id: mapped.id, emoji_value: mapped.value };
    const codePoints = Array.from(trimmed)
      .map((ch) => ch.codePointAt(0)!)
      .filter((cp) => cp !== 0xfe0f)
      .map((cp) => cp.toString(16));
    return {
      emoji_id: "bulb",
      emoji_value: codePoints.join(" ") || "1f4a1",
    };
  }

  /** 生成严格符合飞书前后端双重约束的 39 位表格行/列 ID（`row`/`col` + 36 位字母数字）。 */
  static newTableAxisId(prefix: "row" | "col"): string {
    return `${prefix}${randomAlnum(36)}`;
  }

  async addCallout(
    token: string,
    opts: { text?: string; theme?: string; emoji?: string; index?: number } = {},
  ): Promise<Record<string, unknown>> {
    const theme = opts.theme || "yellow";
    const [bg, border] = FeishuAPI.CALLOUT_THEMES[theme] ?? FeishuAPI.CALLOUT_THEMES.yellow!;
    const { emoji_id, emoji_value } = FeishuAPI.resolveCalloutEmoji(opts.emoji || "💡");
    return this.addContainerBlock(
      token,
      "callout",
      {
        emoji_id,
        emoji_value,
        background_color: bg,
        border_color: border,
        text_color: "",
        align: "left",
      },
      opts.text ?? "",
      opts.index ?? -1,
    );
  }

  async addQuote(
    token: string,
    opts: { text?: string; container?: boolean; index?: number } = {},
  ): Promise<Record<string, unknown>> {
    if (opts.container) {
      return this.addContainerBlock(token, "quote_container", {}, opts.text ?? "", opts.index ?? -1);
    }
    return this.addSimpleBlock(token, "quote", opts.text ?? "", opts.index ?? -1);
  }

  async addCodeBlock(
    token: string,
    code = "",
    language = "Plain Text",
    index = -1,
  ): Promise<Record<string, unknown>> {
    const extra = {
      language,
      wrap: false,
      caption: {
        text: {
          initialAttributedTexts: { text: { "0": "\n" }, attribs: { "0": "|1+1" } },
          apool: { numToAttrib: {}, nextNum: 0 },
        },
        folded: false,
      },
    };
    const res = await this.addSimpleBlock(token, "code", code, index, extra, { rich: false });
    return { ...res, language };
  }

  async addTable(
    token: string,
    opts: {
      rows?: number;
      cols?: number;
      headerRow?: boolean;
      cells?: string[][];
      columnWidths?: number[];
      headerBg?: string;
      rich?: boolean;
      index?: number;
    } = {},
  ): Promise<Record<string, unknown>> {
    const rows = opts.rows ?? 2;
    const cols = opts.cols ?? 2;
    if (!Number.isInteger(rows) || rows <= 0 || !Number.isInteger(cols) || cols <= 0) {
      throw new CliError(`表格行列必须为正整数，收到 rows=${rows}, cols=${cols}`, {
        errType: "usage",
      });
    }

    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, opts.index ?? -1);
    const uid = await this.memberId();
    const tid = FeishuAPI.newBlockId();

    // 行列 ID 必须 39 位且分别以 row / col 开头（后端 schema ^[0-9a-zA-Z]{39}$ + 前端正则 /(row.+)(col.+)/）
    const rowsId = Array.from({ length: rows }, () => FeishuAPI.newTableAxisId("row"));
    const colsId = Array.from({ length: cols }, () => FeishuAPI.newTableAxisId("col"));
    const columnSet: Record<string, { column_width: number }> = {};
    if (opts.columnWidths && opts.columnWidths.length > 0) {
      for (let c = 0; c < cols; c++) {
        const w = opts.columnWidths[c];
        if (typeof w === "number" && w > 0) {
          columnSet[colsId[c]!] = { column_width: Math.round(w) };
        }
      }
    }

    const cellIds: string[] = [];
    const cellSet: Record<string, unknown> = {};
    const cm: Record<string, unknown> = {};
    const headerRow = opts.headerRow ?? true;
    const rich = opts.rich ?? true;
    let written = 0;

    for (let rIdx = 0; rIdx < rows; rIdx++) {
      for (let cIdx = 0; cIdx < cols; cIdx++) {
        const cid = FeishuAPI.newBlockId();
        const txId = FeishuAPI.newBlockId();
        cellIds.push(cid);
        cellSet[rowsId[rIdx]! + colsId[cIdx]!] = {
          block_id: cid,
          merge_info: { row_span: 1, col_span: 1 },
        };

        const rawVal = opts.cells?.[rIdx]?.[cIdx] ?? "";
        const val = rawVal ? String(rawVal) : "";
        if (val) written++;

        const cellObj: Record<string, unknown> = {
          parent_id: tid,
          type: "table_cell",
          children: [txId],
          comments: [],
          revisions: [],
          author: uid,
          folded: false,
        };
        if (headerRow && rIdx === 0 && opts.headerBg) {
          cellObj.background_color = opts.headerBg;
        }
        cm[cid] = {
          id: cid,
          version: 0,
          payload: { ops: [{ p: [], action: { oi: cellObj } }] },
        };
        cm[txId] = {
          id: txId,
          version: 0,
          payload: {
            ops: [
              {
                p: [],
                action: {
                  oi: this.textBlockPayload(cid, uid, "text", {
                    text: val,
                    rich,
                    baseAttrs: headerRow && rIdx === 0 ? { bold: true } : undefined,
                  }),
                },
              },
            ],
          },
        };
      }
    }

    cm[tid] = {
      id: tid,
      version: 0,
      payload: {
        ops: [
          {
            p: [],
            action: {
              oi: {
                parent_id: token,
                type: "table",
                children: cellIds,
                comments: [],
                revisions: [],
                author: uid,
                rows_id: rowsId,
                columns_id: colsId,
                cell_set: cellSet,
                column_set: columnSet,
                header_row: headerRow,
                header_column: false,
                folded: false,
              },
            },
          },
        ],
      },
    };

    cm[token] = {
      id: token,
      version: root.version ?? 1,
      payload: { ops: [{ p: ["children", idx], action: { li: tid } }] },
    };

    const r = await this.commitRaw(token, cm);
    this.assertOk(r, "创建表格");

    return {
      block_id: tid,
      rows,
      cols,
      cells: cellIds,
      create: { code: r.code, msg: r.msg ?? "" },
      written,
    };
  }

  /** 批量原子向文档根节点末尾追加一批预构建块（供 Markdown 原生导入高速提交）。 */
  async appendRootBatch(
    token: string,
    builder: (uid: string, rootToken: string) => {
      rootChildIds: string[];
      extraChangeMap: Record<string, unknown>;
    },
  ): Promise<{ added: number; blockIds: string[] }> {
    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const uid = await this.memberId();
    const startIdx = (root.data?.children ?? []).length;
    const { rootChildIds, extraChangeMap } = builder(uid, token);
    if (rootChildIds.length === 0) return { added: 0, blockIds: [] };

    const liOps = rootChildIds.map((bid, offset) => ({
      p: ["children", startIdx + offset],
      action: { li: bid },
    }));
    const cm: Record<string, unknown> = {
      ...extraChangeMap,
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: liOps },
      },
    };
    const r = await this.commitRaw(token, cm);
    this.assertOk(r, `批量写入 ${rootChildIds.length} 个块`);
    return { added: rootChildIds.length, blockIds: rootChildIds };
  }

  // ---------------- 媒体下载与上传（支持秒传去重、多分片与失败自动回滚） ----------------

  /** 纯 HTTP 下载云文档内图片或附件的原始明文字节。 */
  async downloadFile(fileToken: string, refererDocToken = ""): Promise<{
    bytes: Uint8Array;
    contentType: string;
  }> {
    const url = `https://${this.host}/space/api/box/stream/download/all/${encodeURIComponent(fileToken)}/`;
    const referer = refererDocToken
      ? `https://${this.host}/docx/${refererDocToken}`
      : `https://${this.host}/drive/me/`;
    const headers = this.buildHeaders(url, referer, null);
    const resp = await this.fetchImpl(url, { method: "GET", headers });
    if (!resp.ok) {
      throw new CliError(`下载媒体文件失败 (${fileToken}): HTTP ${resp.status}`, {
        errType: "feishu_api",
      });
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return {
      bytes,
      contentType: resp.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  private async uploadBytesToMountNode(opts: {
    token: string;
    blockId: string;
    name: string;
    data: Uint8Array;
    mountPoint: "docx_image" | "docx_file";
  }): Promise<{ fileToken: string; numBlocks: number; uploadedBlocks: number }> {
    const referer = `https://${this.host}/docx/${opts.token}`;

    // 1. prepare（新建占位块需稍等片刻在文件服务可见，否则报 90001044）
    let pre: ApiResponse = { code: -1, msg: "not started" };
    let upData: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.prepareRetryDelayMs > 0) {
        await Bun.sleep(this.prepareRetryDelayMs);
      }
      pre = await this.postJson(
        "/space/api/box/upload/prepare/",
        {
          mount_point: opts.mountPoint,
          mount_node_token: opts.blockId,
          name: opts.name,
          size: opts.data.byteLength,
          extra: { drive_route_token: opts.token },
          size_checker: false,
        },
        referer,
      );
      upData = (pre.data ?? undefined) as Record<string, unknown> | undefined;
      if (pre.code === 0 && upData?.upload_id) break;
    }

    const uploadId = upData?.upload_id ? String(upData.upload_id) : "";
    if (!uploadId) {
      throw new CliError(`上传 prepare 失败: code=${pre.code} msg=${pre.msg ?? ""}`, {
        errType: "feishu_api",
        details: { pre },
      });
    }

    // 2. 切分分片并声明 upload/blocks，根据 needed_upload_blocks 跳过已秒传分片
    const blockSize = Number(upData?.block_size) || 4 * 1024 * 1024;
    const numBlocks = Math.max(1, Math.ceil(opts.data.byteLength / blockSize));
    const chunks: Array<{ seq: number; bytes: Uint8Array; checksum: string }> = [];
    const declBlocks: Array<Record<string, unknown>> = [];

    for (let seq = 0; seq < numBlocks; seq++) {
      const bytes = opts.data.subarray(
        seq * blockSize,
        Math.min((seq + 1) * blockSize, opts.data.byteLength),
      );
      const checksum = String(adler32(bytes));
      const hash = createHash("sha256").update(bytes).digest("base64");
      chunks.push({ seq, bytes, checksum });
      declBlocks.push({
        hash,
        seq,
        size: bytes.byteLength,
        checksum,
        isUploaded: true,
      });
    }

    const decl = await this.postJson(
      "/space/api/box/upload/blocks/",
      { blocks: declBlocks, upload_id: uploadId, mount_point: opts.mountPoint },
      referer,
    );
    this.assertOk(decl, "声明上传分片");

    // 仅上传服务端要求的分片（空数组说明秒传命中，无需再传二进制）
    const neededRaw = (decl.data as { needed_upload_blocks?: Array<{ seq?: number }> } | undefined)
      ?.needed_upload_blocks;
    const neededSeqs = Array.isArray(neededRaw)
      ? new Set(neededRaw.map((b) => Number(b.seq)))
      : new Set(chunks.map((c) => c.seq));

    // 3. 逐片向正确分片端点 /stream/upload/block/ 上传二进制流
    let uploadedBlocks = 0;
    for (const item of chunks) {
      if (!neededSeqs.has(item.seq)) continue;
      const uploadUrl =
        `https://internal-api-drive-stream.feishu.cn/space/api/box/stream/upload/block/` +
        `?upload_id=${encodeURIComponent(uploadId)}&seq=${item.seq}` +
        `&size=${item.bytes.byteLength}&checksum=${encodeURIComponent(item.checksum)}` +
        `&mount_point=${encodeURIComponent(opts.mountPoint)}`;
      const res = await this.request("POST", uploadUrl, {
        referer,
        bodyBytes: item.bytes,
        contentType: "application/octet-stream",
        timeoutMs: 120_000,
      });
      this.assertOk(res, `上传文件分片(${item.seq + 1}/${numBlocks})`);
      uploadedBlocks++;
    }

    // 4. finish 换取 file_token
    const fin = await this.postJson(
      "/space/api/box/upload/finish/",
      {
        upload_id: uploadId,
        num_blocks: numBlocks,
        mount_point: opts.mountPoint,
        push_open_history_record: 0,
      },
      referer,
    );
    this.assertOk(fin, "完成文件上传");
    const fileToken = String((fin.data as Record<string, unknown> | undefined)?.file_token ?? "");
    if (!fileToken) {
      throw new CliError(`上传 finish 未返回 file_token`, { errType: "feishu_api", details: { fin } });
    }
    return { fileToken, numBlocks, uploadedBlocks };
  }

  async addImageBlock(
    token: string,
    filePath: string,
    opts: { index?: number; align?: string; displayWidth?: number } = {},
  ): Promise<Record<string, unknown>> {
    if (!fs.existsSync(filePath)) {
      throw new CliError(`图片文件不存在: ${filePath}`, { errType: "usage" });
    }
    const data = new Uint8Array(fs.readFileSync(filePath));
    const name = path.basename(filePath);
    const ext = path.extname(name).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
    };
    const mime = mimeMap[ext] ?? "image/png";
    const { width: origW, height: origH } = await getImageDimensions(filePath, {
      width: 100,
      height: 100,
    });
    const finalW =
      opts.displayWidth && opts.displayWidth > 0 ? Math.round(opts.displayWidth) : origW;
    const finalH =
      opts.displayWidth && opts.displayWidth > 0 && origW > 0
        ? Math.max(1, Math.round((origH * finalW) / origW))
        : origH;
    const align = opts.align || "center";

    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, opts.index ?? -1);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const imgObj = {
      src: "",
      token: "",
      mimeType: mime,
      size: data.byteLength,
      name,
      scale: 1,
      width: origW,
      height: origH,
    };

    const r0 = await this.commitRaw(token, {
      [bid]: {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  type: "image",
                  children: [],
                  comments: [],
                  revisions: [],
                  author: uid,
                  image: imgObj,
                  align,
                  area_comments: {},
                  parent_id: token,
                },
              },
            },
          ],
        },
      },
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r0, "创建图片占位块");

    try {
      const { fileToken, numBlocks } = await this.uploadBytesToMountNode({
        token,
        blockId: bid,
        name,
        data,
        mountPoint: "docx_image",
      });

      const blk = ((await this.clientVars(token)).block_map ?? {})[bid];
      const curImg = { ...(blk?.data?.image ?? imgObj) };
      const newImg = {
        ...curImg,
        token: fileToken,
        mimeType: mime,
        size: data.byteLength,
        name,
        align,
        width: finalW,
        height: finalH,
      };
      const r1 = await this.commitRaw(token, {
        [bid]: {
          id: bid,
          version: blk?.version ?? 1,
          payload: { ops: [{ p: ["image"], action: { od: curImg, oi: newImg } }] },
        },
      });
      this.assertOk(r1, "回填图片凭证");

      return {
        block_id: bid,
        file_token: fileToken,
        bytes: data.byteLength,
        blocks: numBlocks,
        width: finalW,
        height: finalH,
        code: r1.code,
        msg: r1.msg ?? "",
      };
    } catch (err) {
      // 上传或回填任一步失败立即清理占位块，杜绝残留坏块
      await this.safeDeleteBlock(token, bid);
      throw err;
    }
  }

  async addFileBlock(
    token: string,
    opts: { filePath?: string; name?: string; content?: Uint8Array; index?: number },
  ): Promise<Record<string, unknown>> {
    let data: Uint8Array;
    let name: string;

    if (opts.content !== undefined) {
      data = opts.content;
      name = opts.name || "attachment.bin";
    } else if (opts.filePath) {
      if (!fs.existsSync(opts.filePath)) {
        throw new CliError(`附件文件不存在: ${opts.filePath}`, { errType: "usage" });
      }
      data = new Uint8Array(fs.readFileSync(opts.filePath));
      name = opts.name || path.basename(opts.filePath);
    } else {
      throw new CliError("需要提供 filePath 或 content", { errType: "usage" });
    }

    const ext = path.extname(name).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".json": "application/json",
      ".txt": "text/plain",
      ".md": "text/markdown",
      ".csv": "text/csv",
      ".pdf": "application/pdf",
      ".zip": "application/zip",
      ".py": "text/x-python",
      ".ts": "text/typescript",
      ".js": "application/javascript",
      ".yaml": "application/x-yaml",
      ".yml": "application/x-yaml",
      ".html": "text/html",
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const mime = mimeMap[ext] ?? "application/octet-stream";

    const d = await this.clientVars(token);
    const root = (d.block_map ?? {})[token];
    if (!root) {
      throw new CliError(`文档根节点不存在: ${token}`, { errType: "feishu_api" });
    }
    const kids = root.data?.children ?? [];
    const idx = this.resolveInsertIndex(kids, opts.index ?? -1);
    const bid = FeishuAPI.newBlockId();
    const uid = await this.memberId();

    const finfo = {
      token: "",
      mimeType: mime,
      size: data.byteLength,
      name,
      width: 0,
      height: 0,
      originWidth: 0,
      originHeight: 0,
    };

    const r0 = await this.commitRaw(token, {
      [bid]: {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  parent_id: token,
                  type: "file",
                  children: [],
                  comments: [],
                  revisions: [],
                  author: uid,
                  align: "",
                  file: finfo,
                  folded: false,
                },
              },
            },
          ],
        },
      },
      [token]: {
        id: token,
        version: root.version ?? 1,
        payload: { ops: [{ p: ["children", idx], action: { li: bid } }] },
      },
    });
    this.assertOk(r0, "创建附件占位块");

    try {
      const { fileToken, numBlocks } = await this.uploadBytesToMountNode({
        token,
        blockId: bid,
        name,
        data,
        mountPoint: "docx_file",
      });

      const blk = ((await this.clientVars(token)).block_map ?? {})[bid];
      const curTok = blk?.data?.file?.token ?? "";
      // 前端真实回填路径为嵌套路径 p:["file","token"]
      const r1 = await this.commitRaw(token, {
        [bid]: {
          id: bid,
          version: blk?.version ?? 1,
          payload: { ops: [{ p: ["file", "token"], action: { od: curTok, oi: fileToken } }] },
        },
      });
      this.assertOk(r1, "回填附件凭证");

      return {
        block_id: bid,
        file_token: fileToken,
        name,
        mime,
        bytes: data.byteLength,
        blocks: numBlocks,
        code: r1.code,
        msg: r1.msg ?? "",
      };
    } catch (err) {
      // 任一步失败立刻清理占位块，避免文档留下「文件上传失败」坏块
      await this.safeDeleteBlock(token, bid);
      throw err;
    }
  }

  // ---------------- 对象生命周期 ----------------

  async createDoc(parentToken = "", title = ""): Promise<Record<string, unknown>> {
    const cleanParent = parentToken ? parseToken(parentToken) : "";
    const j = await this.postForm("/space/api/explorer/v2/create/object/", {
      type: "22",
      parent_token: cleanParent,
    });
    this.assertOk(j, "新建文档");
    const entities = (j.data as { entities?: { nodes?: Record<string, DriveNode> } } | undefined)?.entities;
    const node = Object.values(entities?.nodes ?? {})[0];
    const token = node?.obj_token;
    if (!token) {
      throw new CliError("新建文档响应缺少 obj_token", { errType: "feishu_api", details: { j } });
    }
    const res: Record<string, unknown> = {
      node_token: node?.token ?? "",
      obj_token: token,
      url: `https://${this.host}/docx/${token}`,
    };
    if (title) {
      res.rename = await this.renameDoc(token, title);
    }
    return res;
  }

  async cloneDoc(srcToken: string, parentToken = "", title = ""): Promise<Record<string, unknown>> {
    const cleanSrc = parseToken(srcToken);
    const cleanParent = parentToken ? parseToken(parentToken) : "";
    const j = await this.postForm("/space/api/explorer/v2/clone/", {
      obj_token: cleanSrc,
      obj_type: "22",
      parent_token: cleanParent,
      title,
      need_comment: "0",
      copy_source: "7",
    });
    this.assertOk(j, "复制文档");
    const d = (j.data ?? {}) as {
      obj_token?: string;
      entities?: { obj_token?: string; nodes?: Record<string, DriveNode> };
    };
    let tok = d.obj_token || d.entities?.obj_token || "";
    if (!tok) {
      const firstNode = Object.values(d.entities?.nodes ?? {})[0];
      tok = firstNode?.obj_token || firstNode?.token || "";
    }
    if (!tok) {
      throw new CliError("复制文档响应缺少目标 obj_token", { errType: "feishu_api", details: { j } });
    }
    return { obj_token: tok, url: `https://${this.host}/docx/${tok}` };
  }

  async renameDoc(token: string, title: string): Promise<Record<string, unknown>> {
    const j = await this.postJson(
      "/space/api/doc.v2/update_title",
      { token, title, obj_type: 22 },
      `https://${this.host}/docx/${token}`,
    );
    this.assertOk(j, "修改文档标题");
    return { code: j.code, msg: j.msg ?? "" };
  }

  async deleteDoc(token: string): Promise<Record<string, unknown>> {
    const j = await this.postForm("/space/api/explorer/v2/remove/object/", {
      obj_token: token,
      obj_type: "22",
      apply: "1",
    });
    this.assertOk(j, "删除文档");
    return { code: j.code, msg: j.msg ?? "" };
  }

  // ---------------- 目录遍历 ----------------

  private static extractNodes(j: ApiResponse): DriveNode[] {
    const ent = (j.data as { entities?: { nodes?: Record<string, DriveNode> } } | undefined)?.entities;
    return Object.values(ent?.nodes ?? {});
  }

  private async pageAll(basePath: string, maxPages = 40): Promise<{ items: DriveNode[]; truncated: boolean }> {
    const out: DriveNode[] = [];
    let label = "";
    let truncated = false;

    for (let page = 0; page < maxPages; page++) {
      const url = label ? `${basePath}&last_label=${encodeURIComponent(label)}` : basePath;
      const j = await this.get(url);
      this.assertOk(j, "拉取目录分页");
      out.push(...FeishuAPI.extractNodes(j));
      const d = (j.data ?? {}) as { has_more?: boolean; last_label?: string };
      if (!d.has_more) break;
      label = d.last_label ?? "";
      if (!label) break;
      if (page === maxPages - 1) {
        truncated = true;
      }
    }
    return { items: out, truncated };
  }

  async mySpace(limit = 200): Promise<DriveNode[]> {
    return (await this.pageAll(`/space/api/explorer/v3/my_space/obj/?asc=0&rank=3&thumbnail_mode=0&length=${limit}`))
      .items;
  }

  async children(token: string, limit = 100): Promise<DriveNode[]> {
    const ot = LIST_OBJ_TYPES.map((t) => `obj_type=${t}`).join("&");
    return (
      await this.pageAll(
        `/space/api/explorer/v3/children/list/?${ot}&length=${limit}&asc=1&rank=5` +
          `&token=${encodeURIComponent(token)}&interflow_filter=CLIENT_VARS&thumbnail_mode=0`,
      )
    ).items;
  }

  async sharedFolders(): Promise<DriveNode[]> {
    return (await this.pageAll("/space/api/explorer/v2/share/folder/list/?asc=0&rank=3&hidden=0&length=50"))
      .items;
  }

  async trash(): Promise<DriveNode[]> {
    return (await this.pageAll("/space/api/explorer/v3/trash/list/?length=100&trash_type=explorer&trash_type=wiki_personal"))
      .items;
  }

  /** 我的空间 + 共享文件夹全量递归（同时递归我的空间子文件夹并防环）。 */
  async tree(maxDepth = 8): Promise<{ count: number; nodes: Record<string, DriveNode> }> {
    const nodes: Record<string, DriveNode> = {};
    const visitedFolders = new Set<string>();

    const addItems = (items: DriveNode[], basePath = "") => {
      for (const n of items) {
        const key = n.token || n.obj_token;
        if (!key) continue;
        if (!(key in nodes)) {
          nodes[key] = { ...n, _path: basePath || "/" };
        }
      }
    };

    const walk = async (tok: string, curPath: string, depth: number): Promise<void> => {
      if (!tok || depth > maxDepth || visitedFolders.has(tok)) return;
      visitedFolders.add(tok);
      const kids = await this.children(tok);
      addItems(kids, curPath);
      for (const k of kids) {
        if (FeishuAPI.isFolder(k)) {
          const childTok = k.token || k.obj_token || "";
          await walk(childTok, `${curPath}/${k.name ?? ""}`, depth + 1);
        }
      }
    };

    const myItems = await this.mySpace();
    addItems(myItems, "/");
    for (const item of myItems) {
      if (FeishuAPI.isFolder(item)) {
        const tok = item.token || item.obj_token || "";
        await walk(tok, `/${item.name ?? ""}`, 0);
      }
    }

    const sharedRoots = await this.sharedFolders();
    addItems(sharedRoots, "/");
    for (const folder of sharedRoots) {
      const tok = folder.token || folder.obj_token || "";
      await walk(tok, `/${folder.name ?? ""}`, 0);
    }

    return { count: Object.keys(nodes).length, nodes };
  }

  static isFolder(n: DriveNode): boolean {
    if (n.node_type === 1) return true;
    const url = n.url ?? "";
    if (url.includes("/drive/folder/")) return true;
    try {
      const info = JSON.parse(n.icon_info || "{}") as { obj_type?: number };
      return info.obj_type === 0;
    } catch {
      return false;
    }
  }

  static kind(n: DriveNode): string {
    const url = n.url ?? "";
    const pairs: Array<[string, string]> = [
      ["/docx/", "docx"],
      ["/doc/", "doc"],
      ["/sheets/", "sheet"],
      ["/base/", "bitable"],
      ["/app/", "bitable"],
      ["/wiki/", "wiki"],
      ["/mindnotes/", "mindnote"],
      ["/slides/", "slides"],
      ["/drive/folder/", "folder"],
      ["/file/", "file"],
    ];
    for (const [seg, k] of pairs) {
      if (url.includes(seg)) return k;
    }
    if (typeof n.type === "number" && n.type in TYPE_NAME) {
      return TYPE_NAME[n.type]!;
    }
    try {
      const info = JSON.parse(n.icon_info || "{}") as { obj_type?: number };
      return (info.obj_type !== undefined ? TYPE_NAME[info.obj_type] : undefined) ?? "?";
    } catch {
      return "?";
    }
  }
}
