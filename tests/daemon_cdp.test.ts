import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CdpClient } from "../src/cdp_client.ts";
import {
  candidateChromeBinaries,
  extractFeishuCookiesFromCdp,
  findChromeBinary,
  hasIsolatedProfile,
  inferTenantHostFromCookieMap,
} from "../src/chrome_profile.ts";
import {
  CdpDaemonServer,
  candidatePortFiles,
  detectChromeDebug,
  discoverChromeWs,
  pingDaemon,
  stopDaemon,
  type DaemonPaths,
} from "../src/daemon.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makePaths(): DaemonPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-daemon-test-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    stateDir: dir,
    sockPath: path.join(dir, "daemon.sock"),
    pidPath: path.join(dir, "daemon.pid"),
    logPath: path.join(dir, "daemon.log"),
  };
}

describe("CDP Daemon 与 CdpClient 端到端链路", () => {
  test("经 Unix Socket daemon 转发 CDP 命令、接收事件、检测超时与断连立即 reject", async () => {
    let activeWs: any = null;
    const mockChrome = Bun.serve({
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open(ws) {
          activeWs = ws;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.method === "Target.getTargets") {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  targetInfos: [
                    { targetId: "t0", type: "page", url: "https://open.feishu.cn/document/home" },
                    { targetId: "t0b", type: "page", url: "https://oa.feishu.cn/home" },
                    { targetId: "t1", type: "page", url: "https://team-a.feishu.cn/docx/ABC" },
                  ],
                },
              }),
            );
          } else if (msg.method === "Runtime.evaluate") {
            if (msg.params?.expression === "THROW_ERR") {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    exceptionDetails: {
                      text: "Uncaught ReferenceError",
                      exception: { description: "ReferenceError: x is not defined" },
                    },
                  },
                }),
              );
            } else {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  result: { result: { value: 42 } },
                }),
              );
            }
          } else if (msg.method === "Slow.neverReply") {
            // 故意不回复，验证超时清理
          }
        },
      },
    });
    cleanups.push(() => mockChrome.stop(true));

    const wsUrl = `ws://127.0.0.1:${mockChrome.port}/devtools/browser/test`;
    const paths = makePaths();
    const daemon = new CdpDaemonServer(wsUrl, 5, paths, () => {});
    cleanups.push(() => daemon.close());

    await daemon.connectChrome();
    await daemon.listen();

    // 1. pingDaemon 检测在线
    const st = await pingDaemon(paths);
    expect(st.running).toBe(true);
    expect(st.alive).toBe(true);
    expect(st.chrome_ws).toBe(wsUrl);

    // 2. CdpClient 走 daemon 模式
    const client = new CdpClient({ direct: false, sockPath: paths.sockPath });
    await client.connect();
    cleanups.push(() => client.close());
    expect(client.mode).toBe("daemon");

    // 自动探测租户域名
    const prevEnv = process.env.FEISHU_HOST;
    delete process.env.FEISHU_HOST;
    try {
      expect(await client.detectFeishuHost("")).toBe("team-a.feishu.cn");
    } finally {
      if (prevEnv !== undefined) process.env.FEISHU_HOST = prevEnv;
    }

    // 正常 eval 与异常 eval 检查 exceptionDetails
    expect(await client.eval<number>("1 + 41", "sid1")).toBe(42);
    await expect(client.eval("THROW_ERR", "sid1")).rejects.toThrow("ReferenceError");

    // 3. 事件推送与 waitEvent 拦截
    const since = Date.now() / 1000 - 0.1;
    activeWs.send(
      JSON.stringify({
        method: "Page.fileChooserOpened",
        params: { backendNodeId: 777 },
      }),
    );
    const ev = await client.waitEvent("Page.fileChooserOpened", since, 2);
    expect(ev?.params?.backendNodeId).toBe(777);

    // 4. 超时调用正常报错且不阻塞后续请求
    await expect(client.send("Slow.neverReply", {}, undefined, 0.2)).rejects.toThrow("超时");
    expect(await client.eval<number>("ok", "sid1")).toBe(42);

    // 5. 模拟 Chrome 断开：正在等待的请求应立刻 reject，不死等 30s
    const start = Date.now();
    const pendingPromise = client.send("Slow.neverReply", {}, undefined, 10);
    await Bun.sleep(50);
    activeWs.close();
    await expect(pendingPromise).rejects.toThrow("断开");
    expect(Date.now() - start).toBeLessThan(2000);

    // 6. 优雅停机后 socket 与 pid 文件均被清理
    const stopRes = await stopDaemon(paths);
    expect(stopRes.stopped).toBe(true);
    expect(fs.existsSync(paths.sockPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
  });

  test("直连模式在 WebSocket 断开时立即 reject pending 请求", async () => {
    let activeWs: any = null;
    const mockChrome = Bun.serve({
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open(ws) {
          activeWs = ws;
        },
        message() {
          // 不回复
        },
      },
    });
    cleanups.push(() => mockChrome.stop(true));

    const client = new CdpClient({
      direct: true,
      chromeWsUrl: `ws://127.0.0.1:${mockChrome.port}/ws`,
    });
    await client.connect();
    cleanups.push(() => client.close());
    expect(client.mode).toBe("direct");

    const t0 = Date.now();
    const p = client.send("Never.reply", {}, undefined, 10);
    await Bun.sleep(50);
    activeWs.close();
    await expect(p).rejects.toThrow("断开");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("跨平台多浏览器 DevToolsActivePort 自动探测优先匹配最新活跃浏览器与自定义环境变量", () => {
    const macList = candidatePortFiles("darwin", "/Users/u", {});
    expect(macList.map((x) => x.browser)).toContain("Google Chrome");
    expect(macList.map((x) => x.browser)).toContain("Microsoft Edge");
    expect(macList.map((x) => x.browser)).toContain("Brave Browser");
    expect(macList.map((x) => x.browser)).toContain("Arc");

    const linuxList = candidatePortFiles("linux", "/home/u", { XDG_CONFIG_HOME: "/home/u/.cfg" });
    expect(linuxList[0]?.path).toBe("/home/u/.cfg/google-chrome/DevToolsActivePort");

    const winList = candidatePortFiles("win32", "C:\\Users\\u", {
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    });
    expect(winList[0]?.path).toContain("DevToolsActivePort");

    const customList = candidatePortFiles("darwin", "/Users/u", {
      FEISHU_CHROME_PORT_FILE: "/tmp/custom-port",
    });
    expect(customList[0]?.browser).toContain("Custom");

    // 构造两个模拟端口文件，验证优先选最近修改的合法文件，并忽略坏格式文件
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-port-detect-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const oldFile = path.join(dir, "old");
    const newFile = path.join(dir, "new");
    const badFile = path.join(dir, "bad");
    fs.writeFileSync(oldFile, "9222\n/devtools/browser/old-id\n");
    fs.writeFileSync(newFile, "9333\n/devtools/browser/new-id\n");
    fs.writeFileSync(badFile, "not-a-port\n");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(oldFile, past, past);

    const detected = detectChromeDebug([
      { browser: "Bad", path: badFile },
      { browser: "Google Chrome", path: oldFile },
      { browser: "Microsoft Edge", path: newFile },
    ]);
    expect(detected?.browser).toBe("Microsoft Edge");
    expect(detected?.wsUrl).toBe("ws://127.0.0.1:9333/devtools/browser/new-id");
    expect(discoverChromeWs(oldFile)).toBe("ws://127.0.0.1:9222/devtools/browser/old-id");
    expect(() => discoverChromeWs(badFile)).toThrow("DevToolsActivePort");
  });

  test("隔离 Profile 浏览器可执行文件探测、Profile 识别与租户域名推断", () => {
    const macBins = candidateChromeBinaries("darwin", {});
    expect(macBins[0]?.browser).toBe("Google Chrome");
    expect(macBins.map((b) => b.browser)).toContain("Microsoft Edge");

    const customBins = candidateChromeBinaries("linux", { FEISHU_CHROME_BIN: "/opt/my-chrome" });
    expect(customBins[0]).toEqual({ browser: "Custom (FEISHU_CHROME_BIN)", path: "/opt/my-chrome" });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-iso-unit-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    expect(hasIsolatedProfile(dir)).toBe(false);
    fs.mkdirSync(path.join(dir, "Default"));
    expect(hasIsolatedProfile(dir)).toBe(true);

    const fakeBin = path.join(dir, "chrome");
    fs.writeFileSync(fakeBin, "");
    expect(findChromeBinary([{ browser: "Fake", path: fakeBin }])).toEqual({
      browser: "Fake",
      path: fakeBin,
    });

    expect(
      inferTenantHostFromCookieMap({
        "oa.feishu.cn|x": "1",
        "login.feishu.cn|y": "2",
        "acme.feishu.cn|session": "abc",
      }),
    ).toBe("acme.feishu.cn");
  });

  test("回归修复：extractFeishuCookiesFromCdp 严格按目标根域隔离 .larkoffice.com 与 .feishu.cn Cookie", async () => {
    const fakeCdp = {
      detectFeishuHost: async () => "demo.feishu.cn",
      send: async (method: string) => {
        if (method === "Storage.getCookies") {
          return {
            result: {
              cookies: [
                { domain: ".larkoffice.com", name: "session", value: "lark_intl_session_123456" },
                { domain: ".larkoffice.com", name: "_csrf_token", value: "lark_csrf" },
                { domain: ".feishu.cn", name: "session", value: "feishu_cn_session_987654" },
                { domain: ".feishu.cn", name: "_csrf_token", value: "feishu_csrf" },
                { domain: "demo.feishu.cn", name: "sub_only", value: "sub_val" },
              ],
            },
          };
        }
        return { result: { targetInfos: [{ type: "page", url: "https://demo.feishu.cn/drive/me/" }] } };
      },
    } as unknown as CdpClient;

    const extracted = await extractFeishuCookiesFromCdp(fakeCdp, "demo.feishu.cn");
    expect(extracted.host).toBe("demo.feishu.cn");
    expect(extracted.hasSession).toBe(true);
    expect(extracted.cookies.session).toBe("feishu_cn_session_987654");
    expect(extracted.cookies._csrf_token).toBe("feishu_csrf");
    expect(extracted.cookies.sub_only).toBe("sub_val");

    // 仅存在 larkoffice.com session 时，对 feishu.cn 不应误判已登录
    const larkOnlyCdp = {
      detectFeishuHost: async () => "demo.feishu.cn",
      send: async (method: string) =>
        method === "Storage.getCookies"
          ? {
              result: {
                cookies: [
                  { domain: ".larkoffice.com", name: "session", value: "lark_only_session_123" },
                  { domain: ".feishu.cn", name: "_csrf_token", value: "feishu_csrf" },
                ],
              },
            }
          : { result: { targetInfos: [] } },
    } as unknown as CdpClient;
    const mismatch = await extractFeishuCookiesFromCdp(larkOnlyCdp, "demo.feishu.cn");
    expect(mismatch.hasSession).toBe(false);
    expect(mismatch.cookies.session).toBeUndefined();
  });
});
