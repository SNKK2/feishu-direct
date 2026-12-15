/** 统一 Chrome CDP 客户端：优先复用本地 daemon 长连接，也支持 --direct 直连。 */

import * as fs from "node:fs";
import * as net from "node:net";
import { normalizeHost } from "./changeset.ts";
import {
  SOCK_PATH,
  connectWebSocket,
  discoverChromeWs,
  type CdpMessage,
} from "./daemon.ts";
import { CliError } from "./output.ts";

interface PendingCall {
  resolve: (msg: CdpMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CdpClientOptions {
  direct?: boolean;
  openTimeout?: number;
  sockPath?: string;
  chromeWsUrl?: string;
}

/** 支持 daemon Unix Socket 代理与 WebSocket 直连双模式的异步 CDP 客户端。 */
export class CdpClient {
  readonly direct: boolean;
  readonly openTimeout: number;
  readonly sockPath: string;
  private explicitWsUrl?: string;

  mode: "daemon" | "direct" = "daemon";
  private socket: net.Socket | null = null;
  private sockBuffer = "";
  private sockWaiter: {
    resolve: (line: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private sockQueue: Promise<unknown> = Promise.resolve();

  private ws: WebSocket | null = null;
  private mid = 0;
  private pending = new Map<number, PendingCall>();
  private events: CdpMessage[] = [];

  constructor(opts: CdpClientOptions = {}) {
    this.direct = Boolean(opts.direct);
    this.openTimeout = opts.openTimeout ?? 35;
    this.sockPath = opts.sockPath ?? SOCK_PATH;
    this.explicitWsUrl = opts.chromeWsUrl;
  }

  async connect(): Promise<this> {
    if (!this.direct && fs.existsSync(this.sockPath)) {
      try {
        await this.connectDaemonSocket();
        this.mode = "daemon";
        return this;
      } catch {
        // daemon 不可用时降级为直连 Chrome
      }
    }

    this.mode = "direct";
    let wsUrl: string;
    try {
      wsUrl = this.explicitWsUrl ?? discoverChromeWs();
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), {
        errType: "chrome",
        subtype: "not_enabled",
        hint: "请打开 Chrome 访问 chrome://inspect/#remote-debugging 并开启远程调试",
        nextCommand: "feishu status",
      });
    }

    let ws: WebSocket;
    try {
      ws = await connectWebSocket(wsUrl, this.openTimeout);
    } catch (err) {
      throw new CliError(
        `连接 Chrome CDP 超时或被拒绝: ${err instanceof Error ? err.message : String(err)}`,
        {
          errType: "chrome",
          subtype: "handshake_timeout",
          hint: "Chrome 136+ 每次新连接需点击「允许」；建议先运行 feishu daemon start 点一次允许即可全天免弹窗",
          nextCommand: "feishu daemon start",
        },
      );
    }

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

    const rejectAllPending = (reason: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const err = new Error(reason);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    };

    ws.addEventListener("close", () => rejectAllPending("Chrome WebSocket 连接已断开"));
    ws.addEventListener("error", () => rejectAllPending("Chrome WebSocket 通信异常"));
    return this;
  }

  private connectDaemonSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ path: this.sockPath });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("连接 daemon socket 超时"));
      }, 2500);

      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        this.setupSocketListeners(socket);
        resolve();
      });

      socket.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
    });
  }

  private setupSocketListeners(socket: net.Socket): void {
    const flushWaiter = () => {
      if (!this.sockWaiter) return;
      const nlIdx = this.sockBuffer.indexOf("\n");
      if (nlIdx !== -1) {
        const line = this.sockBuffer.slice(0, nlIdx);
        this.sockBuffer = this.sockBuffer.slice(nlIdx + 1);
        const w = this.sockWaiter;
        this.sockWaiter = null;
        clearTimeout(w.timer);
        w.resolve(line);
      }
    };

    socket.on("data", (chunk) => {
      this.sockBuffer += chunk.toString("utf-8");
      flushWaiter();
    });

    const failWaiter = (msg: string) => {
      if (this.sockWaiter) {
        const w = this.sockWaiter;
        this.sockWaiter = null;
        clearTimeout(w.timer);
        w.reject(
          new CliError(msg, {
            errType: "daemon",
            nextCommand: "feishu daemon restart",
          }),
        );
      }
    };

    socket.on("close", () => failWaiter("daemon 连接中断"));
    socket.on("error", () => failWaiter("daemon socket 异常中断"));
  }

  private daemonRoundTrip(req: Record<string, unknown>, timeoutSec: number): Promise<Record<string, unknown>> {
    // 串行化单条 Unix Socket 往返，防止并发调用导致行响应错位
    const task = this.sockQueue.then(async () => {
      if (!this.socket || this.socket.destroyed) {
        throw new CliError("daemon 连接已关闭", {
          errType: "daemon",
          nextCommand: "feishu daemon restart",
        });
      }
      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.sockWaiter) {
            this.sockWaiter = null;
          }
          reject(
            new CliError(`daemon 响应超时（${timeoutSec}s）`, {
              errType: "daemon",
              nextCommand: "feishu daemon restart",
            }),
          );
        }, (timeoutSec + 3) * 1000);

        this.sockWaiter = { resolve, reject, timer };
        this.socket!.write(`${JSON.stringify(req)}\n`);
      });

      return JSON.parse(line) as Record<string, unknown>;
    });

    // 保持队列不因单次失败而永久 rejected
    this.sockQueue = task.catch(() => undefined);
    return task;
  }

  async close(): Promise<void> {
    if (this.sockWaiter) {
      clearTimeout(this.sockWaiter.timer);
      this.sockWaiter.reject(new Error("CdpClient 已关闭"));
      this.sockWaiter = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CdpClient 已关闭"));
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
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutSec = 30,
  ): Promise<CdpMessage> {
    if (this.mode === "daemon") {
      const resp = await this.daemonRoundTrip(
        {
          op: "cdp",
          method,
          params,
          sessionId: sessionId ?? null,
          timeout: timeoutSec,
        },
        timeoutSec,
      );
      if (!resp.ok) {
        throw new CliError(String(resp.error ?? "CDP 调用失败"), {
          errType: "cdp",
          nextCommand: "feishu daemon restart",
        });
      }
      return resp.result as CdpMessage;
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new CliError("Chrome CDP 连接已断开", {
        errType: "cdp",
        nextCommand: "feishu daemon start",
      });
    }

    const reqId = ++this.mid;
    const payload: Record<string, unknown> = { id: reqId, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<CdpMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new CliError(`CDP 调用超时（${method}, ${timeoutSec}s）`, { errType: "cdp" }));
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

  async waitEvent(methodName: string, since: number, timeoutSec = 10): Promise<CdpMessage | null> {
    if (this.mode === "daemon") {
      const resp = await this.daemonRoundTrip(
        { op: "wait_event", method: methodName, since, timeout: timeoutSec },
        timeoutSec,
      );
      return (resp.event as CdpMessage | null) ?? null;
    }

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

  async click(
    x: number,
    y: number,
    sid: string,
    button: "left" | "right" = "left",
    clicks = 1,
  ): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button, clickCount: clicks },
      sid,
    );
    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button, clickCount: clicks },
      sid,
    );
  }

  /** 在目标页面上下文执行 JS 表达式并返回值；检测到 JS 异常时主动抛错。 */
  async eval<T = unknown>(expression: string, sid: string, awaitPromise = false): Promise<T> {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise },
      sid,
    );
    const outer = (res.result ?? {}) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (outer.exceptionDetails) {
      const msg =
        outer.exceptionDetails.exception?.description ||
        outer.exceptionDetails.text ||
        "页面 JS 执行异常";
      throw new CliError(`Runtime.evaluate 执行失败: ${msg}`, { errType: "cdp" });
    }
    return outer.result?.value as T;
  }

  /** 优先从参数、环境变量或已打开的 Chrome 标签页自动识别当前用户飞书租户域名。 */
  async detectFeishuHost(explicitHost = ""): Promise<string> {
    if (explicitHost) return normalizeHost(explicitHost);
    if (process.env.FEISHU_HOST) return normalizeHost(process.env.FEISHU_HOST);

    const skipHosts = new Set([
      "login.feishu.cn",
      "accounts.feishu.cn",
      "passport.feishu.cn",
      "open.feishu.cn",
      "www.feishu.cn",
      "oa.feishu.cn",
      "app.feishu.cn",
      "applink.feishu.cn",
    ]);
    const targetsRes = await this.send("Target.getTargets");
    const infos = ((targetsRes.result?.targetInfos ?? []) as Array<{ url?: string }>);
    for (const t of infos) {
      const url = t.url ?? "";
      if (url.includes(".feishu.cn/") || url.includes(".larkoffice.com/")) {
        const host = normalizeHost(url);
        if (host && !skipHosts.has(host)) {
          return host;
        }
      }
    }
    return "feishu.cn";
  }
}

/** 便捷上下文管理器：自动连接并在结束时安全释放连接。 */
export async function withCdp<T>(
  opts: CdpClientOptions,
  fn: (cdp: CdpClient) => Promise<T>,
): Promise<T> {
  const cdp = new CdpClient(opts);
  await cdp.connect();
  try {
    return await fn(cdp);
  } finally {
    await cdp.close();
  }
}
