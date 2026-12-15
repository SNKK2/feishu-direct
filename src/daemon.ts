/** Chrome CDP 单连接保活守护进程：只需在 Chrome 点一次「允许」，后续全部命令零弹窗复用。 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export const STATE_DIR = path.join(os.homedir(), ".feishu-cli");
export const SOCK_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");
export const ACTIVE_PORT_FILE = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Google",
  "Chrome",
  "DevToolsActivePort",
);

export interface DaemonPaths {
  stateDir: string;
  sockPath: string;
  pidPath: string;
  logPath: string;
}

export const DEFAULT_DAEMON_PATHS: DaemonPaths = {
  stateDir: STATE_DIR,
  sockPath: SOCK_PATH,
  pidPath: PID_PATH,
  logPath: LOG_PATH,
};

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  _ts?: number;
  [k: string]: unknown;
}

export interface DaemonStatus {
  running: boolean;
  alive: boolean;
  pid?: number | null;
  ok?: boolean;
  uptime?: number;
  chrome_ws?: string;
}

export interface BrowserPortCandidate {
  browser: string;
  path: string;
}

export interface DetectedChromeDebug {
  browser: string;
  path: string;
  wsUrl: string;
  mtimeMs: number;
}

/** 按操作系统生成全部主流 Chromium 系浏览器 DevToolsActivePort 候选路径（优先 FEISHU_CHROME_PORT_FILE）。 */
export function candidatePortFiles(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): BrowserPortCandidate[] {
  const list: BrowserPortCandidate[] = [];
  if (env.FEISHU_CHROME_PORT_FILE?.trim()) {
    list.push({ browser: "Custom (FEISHU_CHROME_PORT_FILE)", path: env.FEISHU_CHROME_PORT_FILE.trim() });
  }
  if (platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    list.push(
      { browser: "Google Chrome", path: path.join(base, "Google", "Chrome", "DevToolsActivePort") },
      { browser: "Google Chrome Canary", path: path.join(base, "Google", "Chrome Canary", "DevToolsActivePort") },
      { browser: "Google Chrome Beta", path: path.join(base, "Google", "Chrome Beta", "DevToolsActivePort") },
      { browser: "Chromium", path: path.join(base, "Chromium", "DevToolsActivePort") },
      { browser: "Microsoft Edge", path: path.join(base, "Microsoft Edge", "DevToolsActivePort") },
      { browser: "Brave Browser", path: path.join(base, "BraveSoftware", "Brave-Browser", "DevToolsActivePort") },
      { browser: "Arc", path: path.join(base, "Arc", "User Data", "DevToolsActivePort") },
    );
  } else if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    list.push(
      { browser: "Google Chrome", path: path.join(localApp, "Google", "Chrome", "User Data", "DevToolsActivePort") },
      { browser: "Google Chrome Canary", path: path.join(localApp, "Google", "Chrome SxS", "User Data", "DevToolsActivePort") },
      { browser: "Chromium", path: path.join(localApp, "Chromium", "User Data", "DevToolsActivePort") },
      { browser: "Microsoft Edge", path: path.join(localApp, "Microsoft", "Edge", "User Data", "DevToolsActivePort") },
      { browser: "Brave Browser", path: path.join(localApp, "BraveSoftware", "Brave-Browser", "User Data", "DevToolsActivePort") },
    );
  } else {
    const cfg = env.XDG_CONFIG_HOME || path.join(home, ".config");
    list.push(
      { browser: "Google Chrome", path: path.join(cfg, "google-chrome", "DevToolsActivePort") },
      { browser: "Google Chrome Beta", path: path.join(cfg, "google-chrome-beta", "DevToolsActivePort") },
      { browser: "Chromium", path: path.join(cfg, "chromium", "DevToolsActivePort") },
      { browser: "Microsoft Edge", path: path.join(cfg, "microsoft-edge", "DevToolsActivePort") },
      { browser: "Brave Browser", path: path.join(cfg, "BraveSoftware", "Brave-Browser", "DevToolsActivePort") },
    );
  }
  return list;
}

function parsePortFileContent(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const lines = fs
      .readFileSync(filePath, "utf-8")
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

/** 自动扫描本机已开启远程调试的浏览器（多浏览器同时存在时优先最近更新的端口文件）。 */
export function detectChromeDebug(
  candidates: BrowserPortCandidate[] = candidatePortFiles(),
): DetectedChromeDebug | null {
  const hits: DetectedChromeDebug[] = [];
  for (const c of candidates) {
    const wsUrl = parsePortFileContent(c.path);
    if (!wsUrl) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(c.path).mtimeMs;
    } catch {
      // 忽略
    }
    hits.push({ browser: c.browser, path: c.path, wsUrl, mtimeMs });
  }
  if (hits.length === 0) return null;
  // 若用户显式设置了 FEISHU_CHROME_PORT_FILE（首位），优先返回；否则按最近修改时间降序
  if (hits[0]!.browser.startsWith("Custom")) return hits[0]!;
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits[0]!;
}

/** 读取 Chrome/Edge/Brave DevToolsActivePort 获取浏览器级别 WebSocket 地址。 */
export function discoverChromeWs(portFile?: string): string {
  if (portFile) {
    const ws = parsePortFileContent(portFile);
    if (ws) return ws;
    throw new Error(
      `未找到有效的 DevToolsActivePort (${portFile})，请先在浏览器开启远程调试（chrome://inspect/#remote-debugging）`,
    );
  }
  const detected = detectChromeDebug();
  if (detected) return detected.wsUrl;
  throw new Error(
    "未检测到已开启远程调试的 Chrome/Edge/Brave（未找到 DevToolsActivePort）。" +
      "请在浏览器打开 chrome://inspect/#remote-debugging 并勾选启用远程调试，或通过 FEISHU_CHROME_PORT_FILE 指定路径。",
  );
}

interface PendingRequest {
  resolve: (msg: CdpMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 建立带超时控制的 WebSocket 连接。 */
export function connectWebSocket(url: string, openTimeoutSec: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // 忽略关闭错误
      }
      reject(new Error(`连接 WebSocket 超时（${openTimeoutSec}s）`));
    }, openTimeoutSec * 1000);

    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = (ev as { message?: string }).message || "连接被拒绝或握手失败";
      reject(new Error(detail));
    });
    ws.addEventListener("close", (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`WebSocket 在握手阶段关闭 (code=${ev.code})`));
    });
  });
}

/** 维持单条 Chrome Browser CDP 长连接，通过本地 Unix Socket 转发多客户端命令与事件。 */
export class CdpDaemonServer {
  readonly chromeWsUrl: string;
  readonly openTimeout: number;
  readonly startedAt: number = Date.now() / 1000;
  private ws: WebSocket | null = null;
  private mid = 0;
  private pending = new Map<number, PendingRequest>();
  private events: CdpMessage[] = [];
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private paths: DaemonPaths;
  private onShutdown?: () => void;

  constructor(
    chromeWsUrl: string,
    openTimeout = 35,
    paths: DaemonPaths = DEFAULT_DAEMON_PATHS,
    onShutdown?: () => void,
  ) {
    this.chromeWsUrl = chromeWsUrl;
    this.openTimeout = openTimeout;
    this.paths = paths;
    this.onShutdown = onShutdown;
  }

  get isAlive(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connectChrome(): Promise<void> {
    const ws = await connectWebSocket(this.chromeWsUrl, this.openTimeout);
    this.ws = ws;

    ws.addEventListener("message", (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        const msg = JSON.parse(raw) as CdpMessage;
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        } else {
          msg._ts = Date.now() / 1000;
          this.events.push(msg);
          if (this.events.length > 200) {
            this.events = this.events.slice(-200);
          }
        }
      } catch {
        // 忽略非法帧
      }
    });

    const handleDisconnect = (reason: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.keepAliveTimer) {
        clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = null;
      }
      const err = new Error(reason);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    };

    ws.addEventListener("close", () => handleDisconnect("Chrome CDP 长连接已断开，请执行 feishu daemon restart"));
    ws.addEventListener("error", () => handleDisconnect("Chrome CDP 连接发生异常，请执行 feishu daemon restart"));

    // 定期发轻量 Browser.getVersion 维持长连接活性并及早探测死链
    this.keepAliveTimer = setInterval(() => {
      if (this.isAlive) {
        this.cdpCall("Browser.getVersion", {}, undefined, 5).catch(() => {});
      }
    }, 25_000);
  }

  async cdpCall(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutSec = 30,
  ): Promise<CdpMessage> {
    if (!this.isAlive || !this.ws) {
      throw new Error("Chrome CDP 长连接已断开，请执行 feishu daemon restart");
    }
    const reqId = ++this.mid;
    const payload: Record<string, unknown> = { id: reqId, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<CdpMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`CDP 调用超时（${method}, ${timeoutSec}s）`));
      }, timeoutSec * 1000);

      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async waitEvent(methodName: string, since: number, timeoutSec: number): Promise<CdpMessage | null> {
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      for (let i = this.events.length - 1; i >= 0; i--) {
        const ev = this.events[i]!;
        if (ev.method === methodName && (ev._ts ?? 0) >= since) {
          return ev;
        }
      }
      await Bun.sleep(150);
    }
    return null;
  }

  private async handleRequest(req: Record<string, unknown>, socket: net.Socket): Promise<boolean> {
    const op = req.op;
    let resp: Record<string, unknown>;
    try {
      if (op === "ping") {
        resp = {
          ok: true,
          alive: this.isAlive,
          uptime: Math.round((Date.now() / 1000 - this.startedAt) * 10) / 10,
          chrome_ws: this.chromeWsUrl,
        };
      } else if (op === "cdp") {
        const res = await this.cdpCall(
          String(req.method),
          (req.params as Record<string, unknown>) ?? {},
          req.sessionId ? String(req.sessionId) : undefined,
          Number(req.timeout ?? 30),
        );
        resp = { ok: true, result: res };
      } else if (op === "wait_event") {
        const ev = await this.waitEvent(
          String(req.method),
          Number(req.since ?? 0),
          Number(req.timeout ?? 10),
        );
        resp = { ok: true, event: ev };
      } else if (op === "shutdown") {
        resp = { ok: true, message: "shutting down" };
        socket.write(`${JSON.stringify(resp)}\n`);
        setTimeout(() => {
          this.close().finally(() => {
            if (this.onShutdown) {
              this.onShutdown();
            } else {
              process.exit(0);
            }
          });
        }, 50);
        return false;
      } else {
        resp = { ok: false, error: `未知操作: ${String(op)}` };
      }
    } catch (err) {
      resp = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(resp)}\n`);
    }
    return true;
  }

  async listen(): Promise<void> {
    fs.mkdirSync(this.paths.stateDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.paths.sockPath)) {
      fs.unlinkSync(this.paths.sockPath);
    }

    const server = net.createServer((socket) => {
      this.clients.add(socket);
      socket.once("close", () => this.clients.delete(socket));
      let buffer = "";
      let chain = Promise.resolve();

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          nlIdx = buffer.indexOf("\n");
          if (!line) continue;

          chain = chain.then(async () => {
            let req: Record<string, unknown>;
            try {
              req = JSON.parse(line) as Record<string, unknown>;
            } catch {
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify({ ok: false, error: "非法 JSON 请求" })}\n`);
              }
              return;
            }
            const keepGoing = await this.handleRequest(req, socket);
            if (!keepGoing && !socket.destroyed) {
              socket.end();
            }
          });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.paths.sockPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    fs.chmodSync(this.paths.sockPath, 0o600);
    fs.writeFileSync(this.paths.pidPath, String(process.pid), { encoding: "utf-8", mode: 0o600 });
    this.server = server;
  }

  async close(): Promise<void> {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("daemon 已关闭"));
    }
    this.pending.clear();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // 忽略
      }
      this.ws = null;
    }
    // 主动断开所有已连接的 Unix Socket 客户端，防止 server.close() 永久挂起
    for (const sock of this.clients) {
      try {
        sock.destroy();
      } catch {
        // 忽略
      }
    }
    this.clients.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    try {
      if (fs.existsSync(this.paths.sockPath)) fs.unlinkSync(this.paths.sockPath);
    } catch {
      // 忽略
    }
    try {
      if (fs.existsSync(this.paths.pidPath)) fs.unlinkSync(this.paths.pidPath);
    } catch {
      // 忽略
    }
  }
}

/** 发送单次 JSONL 请求到本地 Unix Socket 并返回响应对象。 */
export function sendUnixJsonl(
  sockPath: string,
  req: Record<string, unknown>,
  timeoutMs = 2000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = "";
    const socket = net.createConnection({ path: sockPath });

    const done = (err: Error | null, res?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      done(new Error(`Unix Socket 请求超时（${timeoutMs}ms）`));
    }, timeoutMs);

    socket.once("error", (err) => done(err));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      const nlIdx = buf.indexOf("\n");
      if (nlIdx !== -1) {
        const line = buf.slice(0, nlIdx);
        try {
          done(null, JSON.parse(line) as Record<string, unknown>);
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    socket.once("end", () => {
      if (!settled) done(new Error("daemon 连接提前关闭"));
    });
  });
}

/** 探测本地 daemon 状态。 */
export async function pingDaemon(paths: DaemonPaths = DEFAULT_DAEMON_PATHS): Promise<DaemonStatus> {
  if (!fs.existsSync(paths.sockPath)) {
    return { running: false, alive: false };
  }
  try {
    const res = await sendUnixJsonl(paths.sockPath, { op: "ping" }, 2000);
    let pid: number | null = null;
    if (fs.existsSync(paths.pidPath)) {
      const parsed = Number(fs.readFileSync(paths.pidPath, "utf-8").trim());
      pid = Number.isInteger(parsed) ? parsed : null;
    }
    return {
      running: true,
      alive: Boolean(res.alive),
      pid,
      ok: Boolean(res.ok),
      uptime: typeof res.uptime === "number" ? res.uptime : undefined,
      chrome_ws: typeof res.chrome_ws === "string" ? res.chrome_ws : undefined,
    };
  } catch {
    return { running: false, alive: false };
  }
}

/** 停止已运行的 daemon 并清理 socket/pid 文件。 */
export async function stopDaemon(
  paths: DaemonPaths = DEFAULT_DAEMON_PATHS,
): Promise<{ stopped: boolean }> {
  let stopped = false;
  if (fs.existsSync(paths.sockPath)) {
    try {
      await sendUnixJsonl(paths.sockPath, { op: "shutdown" }, 1500);
      stopped = true;
      await Bun.sleep(150);
    } catch {
      // 回落到 PID 终止
    }
  }
  if (fs.existsSync(paths.pidPath)) {
    try {
      const pid = Number(fs.readFileSync(paths.pidPath, "utf-8").trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        process.kill(pid, "SIGTERM");
        stopped = true;
      }
    } catch {
      // 进程可能已退出
    }
    try {
      fs.unlinkSync(paths.pidPath);
    } catch {
      // 忽略
    }
  }
  if (fs.existsSync(paths.sockPath)) {
    try {
      fs.unlinkSync(paths.sockPath);
    } catch {
      // 忽略
    }
  }
  return { stopped };
}

/** 拉起后台 Bun daemon 并等待其连接 Chrome 就绪。 */
export async function startDaemonBackground(
  openTimeout = 35,
  paths: DaemonPaths = DEFAULT_DAEMON_PATHS,
): Promise<{ ok: boolean; info: Record<string, unknown> }> {
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  await stopDaemon(paths);

  const daemonScript = path.resolve(import.meta.dir, "daemon.ts");
  const rootDir = path.resolve(import.meta.dir, "..");
  // 兼容源码直跑模式（bun run daemon.ts）与单文件独立编译产物模式（self exec daemon _serve）
  const isSourceBunMode =
    fs.existsSync(daemonScript) && path.basename(process.execPath).toLowerCase().includes("bun");
  const spawnCmd = isSourceBunMode
    ? [process.execPath, "run", daemonScript, "--serve", String(openTimeout)]
    : [process.execPath, "daemon", "_serve", String(openTimeout)];
  const spawnCwd = isSourceBunMode ? rootDir : os.homedir();

  // 清空旧日志
  fs.writeFileSync(paths.logPath, "", { encoding: "utf-8", mode: 0o600 });

  const logFd = fs.openSync(paths.logPath, "w", 0o600);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(spawnCmd, {
      cwd: spawnCwd,
      stdin: "ignore",
      stdout: logFd,
      stderr: logFd,
      detached: true,
    });
  } finally {
    // 子进程已继承 fd，立即关闭父进程句柄防泄漏
    fs.closeSync(logFd);
  }
  proc.unref();

  const deadline = Date.now() + (openTimeout + 3) * 1000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const errTxt = fs.existsSync(paths.logPath)
        ? fs.readFileSync(paths.logPath, "utf-8").trim().slice(-400)
        : "";
      return { ok: false, info: { pid: proc.pid, error: errTxt || "daemon 提前退出" } };
    }
    if (fs.existsSync(paths.sockPath)) {
      const st = await pingDaemon(paths);
      if (st.running && st.alive) {
        return { ok: true, info: { pid: proc.pid, socket: paths.sockPath, ...st } };
      }
    }
    await Bun.sleep(300);
  }

  try {
    process.kill(proc.pid, "SIGTERM");
  } catch {
    // 忽略
  }
  return {
    ok: false,
    info: {
      error: `等待 Chrome 远程调试授权超时（${openTimeout}s），请在 Chrome 弹窗点击「允许」后重试`,
    },
  };
}

export async function serveDaemonMain(openTimeout: number): Promise<void> {
  const chromeWs = discoverChromeWs();
  const srv = new CdpDaemonServer(chromeWs, openTimeout, DEFAULT_DAEMON_PATHS);
  await srv.connectChrome();
  await srv.listen();

  const cleanup = () => {
    srv.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args[0] === "--serve") {
    const timeout = args[1] ? Number(args[1]) : 35;
    serveDaemonMain(Number.isFinite(timeout) ? timeout : 35).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  }
}
