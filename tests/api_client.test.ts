import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CookieJar,
  FeishuAPI,
  loadCookieCache,
  saveCookieCache,
  type FetchLike,
} from "../src/api_client.ts";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-api-test-"));
  tmpDirs.push(dir);
  return dir;
}

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CookieJar 与缓存管理", () => {
  test("按子域优先级匹配 Cookie 并吸收 Set-Cookie 更新 _csrf_token", () => {
    const jar = new CookieJar(
      {
        "feishu.cn|session": "root_sess",
        "feishu.cn|_csrf_token": "old_csrf",
        "demo.feishu.cn|session": "sub_sess",
        "internal-api-drive-stream.feishu.cn|stream_tok": "s123",
      },
      "demo.feishu.cn",
    );

    const h1 = jar.buildCookieHeader("https://demo.feishu.cn/space/api/user/");
    expect(h1).toContain("session=sub_sess");
    expect(h1).toContain("_csrf_token=old_csrf");
    expect(h1).not.toContain("stream_tok");

    const h2 = jar.buildCookieHeader(
      "https://internal-api-drive-stream.feishu.cn/space/api/box/stream/upload/merge_block/",
    );
    expect(h2).toContain("session=root_sess");
    expect(h2).toContain("stream_tok=s123");

    const updated = jar.absorbSetCookies(
      ["_csrf_token=new_csrf_999; Domain=.feishu.cn; Path=/"],
      "demo.feishu.cn",
    );
    expect(updated).toBe(true);
    expect(jar.getCsrfToken("demo.feishu.cn")).toBe("new_csrf_999");
  });

  test("回归修复：显式同根域 Cookie 始终优先于脏无前缀裸键，杜绝 larkoffice.com 与 feishu.cn 互串", () => {
    // 模拟历史脏缓存：裸键 session 来自国际版 .larkoffice.com，但 feishu.cn|session 合法存在
    const jar = new CookieJar(
      {
        session: "wrong_lark_bare_session",
        "larkoffice.com|session": "wrong_lark_session",
        "feishu.cn|session": "valid_feishu_root_session",
        "feishu.cn|_csrf_token": "valid_feishu_csrf",
        _csrf_token: "wrong_lark_csrf",
        bare_only_flag: "fallback_ok",
      },
      "demo.feishu.cn",
    );

    const header = jar.buildCookieHeader("https://demo.feishu.cn/space/api/user/");
    expect(header).toContain("session=valid_feishu_root_session");
    expect(header).not.toContain("wrong_lark");
    expect(header).toContain("bare_only_flag=fallback_ok");
    expect(jar.getCsrfToken("demo.feishu.cn")).toBe("valid_feishu_csrf");

    // 验证 Set-Cookie 轮转更新 feishu.cn|session 后生效，不被旧裸键压制
    jar.absorbSetCookies(["session=rotated_feishu_session; Domain=.feishu.cn; Path=/"], "demo.feishu.cn");
    const header2 = jar.buildCookieHeader("https://demo.feishu.cn/space/api/user/");
    expect(header2).toContain("session=rotated_feishu_session");
  });

  test("Cookie 缓存以 0o600 原子写入且按 host 隔离", () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, "cookies.json");
    saveCookieCache({ _csrf_token: "tok1", "a.feishu.cn|session": "s" }, "a.feishu.cn", cacheFile);

    const mode = fs.statSync(cacheFile).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(loadCookieCache("a.feishu.cn", cacheFile)?.cookies._csrf_token).toBe("tok1");
    expect(loadCookieCache("b.feishu.cn", cacheFile)).toBeNull();
  });
});

describe("FeishuAPI 核心逻辑与回归测试（Mock Fetch）", () => {
  test("遇 403 CSRF 失效自动刷新 Cookie 并重试一次成功", async () => {
    let refreshCount = 0;
    let userCalls = 0;

    const mockFetch: FetchLike = async (_input, init) => {
      userCalls++;
      const headers = init?.headers as Record<string, string>;
      if (headers["X-CSRFToken"] === "expired_csrf") {
        return jsonResp({ code: 403, msg: "csrf token error" }, 403);
      }
      return jsonResp({ code: 0, data: { id: "u_1001", name: "测试员" } });
    };

    const api = await FeishuAPI.create({
      host: "demo.feishu.cn",
      fetchImpl: mockFetch,
      cookieLoader: async (force) => {
        if (force) refreshCount++;
        return {
          host: "demo.feishu.cn",
          cookies: { _csrf_token: force ? "fresh_csrf" : "expired_csrf" },
        };
      },
    });

    const user = await api.whoami();
    expect(user.id).toBe("u_1001");
    expect(refreshCount).toBe(1);
    expect(userCalls).toBe(2);

    // 验证 whoami 缓存：再次调用不再发起网络请求
    const user2 = await api.whoami();
    expect(user2.name).toBe("测试员");
    expect(userCalls).toBe(2);
  });

  test("生产模式遇 403 CSRF 失效优先走纯 HTTP /accounts/csrf 吸收 Set-Cookie 续签，零浏览器调用", async () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, "cookies.json");
    // 写入一个 2 小时前（超过 30 分钟）的本地持久缓存，验证 FeishuAPI.create() 直接复用而不触发 CDP
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        ts: Date.now() / 1000 - 7200,
        host: "demo.feishu.cn",
        cookies: { _csrf_token: "old_csrf", "demo.feishu.cn|session": "sess_alive" },
      }),
      { mode: 0o600 },
    );

    const hitUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      hitUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.includes("/accounts/csrf")) {
        return jsonResp(
          { code: 0, message: "ok" },
          200,
          { "Set-Cookie": "_csrf_token=rotated_csrf_888; Domain=.feishu.cn; Path=/" },
        );
      }
      if (url.includes("/space/api/user/")) {
        if (headers["X-CSRFToken"] === "old_csrf") {
          return jsonResp({ code: 403, msg: "csrf token error" }, 403);
        }
        return jsonResp({ code: 0, data: { id: "u_http_ok", name: "续签成功" } });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = await FeishuAPI.create({ cachePath: cacheFile, fetchImpl: mockFetch });
    const u = await api.whoami();
    expect(u.id).toBe("u_http_ok");
    expect(hitUrls.some((u) => u.includes("/accounts/csrf"))).toBe(true);
    // 验证新 CSRF 已回写磁盘缓存
    expect(loadCookieCache("demo.feishu.cn", cacheFile)?.cookies._csrf_token).toBe("rotated_csrf_888");
  });

  test("遇飞书 code=5（please log in again）会话失效自动触发 cookieLoader 刷新重试", async () => {
    let refreshed = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Cookie?.includes("dead_sess")) {
        return jsonResp({ code: 5, msg: "Something went wrong, please log in again.", data: {} });
      }
      return jsonResp({ code: 0, data: { id: "u_recovered", name: "恢复成功" } });
    };

    const api = await FeishuAPI.create({
      host: "demo.feishu.cn",
      fetchImpl: mockFetch,
      cookieLoader: async (force) => {
        if (force) refreshed++;
        return {
          host: "demo.feishu.cn",
          cookies: {
            _csrf_token: "tok",
            "demo.feishu.cn|session": force ? "live_sess" : "dead_sess",
          },
        };
      },
    });
    const u = await api.whoami();
    expect(u.id).toBe("u_recovered");
    expect(refreshed).toBe(1);
  });

  test("setBlockStyle 发送合法 delta=0 且带多行 |N 标记的 changeset", async () => {
    const capturedChanges: any[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) {
        return jsonResp({ code: 0, data: { id: "u_99" } });
      }
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            block_map: {
              blk1: {
                id: "blk1",
                version: 3,
                data: {
                  type: "text",
                  text: {
                    initialAttributedTexts: {
                      text: { "0": "hello\nworld" },
                      attribs: { "0": "*0|1+b" },
                    },
                  },
                },
              },
            },
          },
        });
      }
      if (url.includes("user_change")) {
        capturedChanges.push(JSON.parse(String(init?.body)));
        return jsonResp({ code: 0, msg: "success", data: { type: "ACCEPT_COMMIT" } });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const res = await api.setBlockStyle("doc1", "blk1", ["bold", "code"]);
    expect(res.code).toBe(0);
    expect(res.changeset).toBe("Z:b>0|1-b*0*1*2|1+b$hello\nworld");

    const op = capturedChanges[0].change_map.blk1.payload.ops[0];
    expect(op.subType.o.apool.numToAttrib).toEqual({
      "0": ["author", "u_99"],
      "1": ["bold", "true"],
      "2": ["inlineCode", "true"],
    });
  });

  test("deleteBlock 通过 parent_id 支持删除容器块内的子块", async () => {
    let deleteBody: any = null;
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) {
        return jsonResp({ code: 0, data: { id: "u_1" } });
      }
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            block_map: {
              doc1: { id: "doc1", version: 5, data: { type: "page", children: ["callout1"] } },
              callout1: {
                id: "callout1",
                version: 2,
                data: { type: "callout", parent_id: "doc1", children: ["childA", "childB"] },
              },
              childB: { id: "childB", version: 1, data: { type: "text", parent_id: "callout1" } },
            },
          },
        });
      }
      if (url.includes("user_change")) {
        deleteBody = JSON.parse(String(init?.body));
        return jsonResp({ code: 0, msg: "success" });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const res = await api.deleteBlock("doc1", "childB");
    expect(res.parent_id).toBe("callout1");
    expect(res.index).toBe(1);
    expect(deleteBody.change_map.callout1.payload.ops[0]).toEqual({
      p: ["children", 1],
      action: { ld: "childB" },
    });
  });

  test("addFileBlock 回填或上传失败时自动调用 deleteBlock 清理占位块（防坏块残留）", async () => {
    let createdBlockId = "";
    let deletedBlockId = "";

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) {
        return jsonResp({ code: 0, data: { id: "u_1" } });
      }
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            block_map: {
              doc1: {
                id: "doc1",
                version: 10,
                data: { type: "page", children: createdBlockId ? [createdBlockId] : [] },
              },
              ...(createdBlockId
                ? {
                    [createdBlockId]: {
                      id: createdBlockId,
                      version: 1,
                      data: { type: "file", parent_id: "doc1", file: { token: "" } },
                    },
                  }
                : {}),
            },
          },
        });
      }
      if (url.includes("user_change")) {
        const body = JSON.parse(String(init?.body));
        // 检测建块、回填或删除动作
        for (const [bid, change] of Object.entries<any>(body.change_map)) {
          const op = change.payload.ops[0];
          if (op.action?.oi?.type === "file") {
            createdBlockId = bid;
            return jsonResp({ code: 0, msg: "ok" });
          }
          if (op.p?.[0] === "file" && op.p?.[1] === "token") {
            // 模拟最后一步回填失败！
            return jsonResp({ code: 4000028, msg: "version conflict" });
          }
          if (op.action?.ld) {
            deletedBlockId = op.action.ld;
            return jsonResp({ code: 0, msg: "deleted" });
          }
        }
        return jsonResp({ code: 0 });
      }
      if (url.includes("upload/prepare")) {
        return jsonResp({ code: 0, data: { upload_id: "up_1", block_size: 4096 } });
      }
      if (url.includes("upload/blocks")) {
        return jsonResp({ code: 0 });
      }
      if (url.includes("/stream/upload/block/")) {
        return jsonResp({ code: 0 });
      }
      if (url.includes("upload/finish")) {
        return jsonResp({ code: 0, data: { file_token: "ftok_abc" } });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI(
      "demo.feishu.cn",
      { _csrf_token: "ok" },
      { fetchImpl: mockFetch, prepareRetryDelayMs: 0 },
    );

    await expect(
      api.addFileBlock("doc1", {
        name: "spec.json",
        content: new TextEncoder().encode('{"ok":true}'),
      }),
    ).rejects.toThrow("回填附件凭证失败");

    expect(createdBlockId.length).toBe(27);
    expect(deletedBlockId).toBe(createdBlockId);
  });

  test("addFileBlock 多分片上传走 /stream/upload/block/ 携带 seq/size/checksum，且秒传命中时跳过上传", async () => {
    let createdBlockId = "";
    const uploadUrls: string[] = [];
    let declaredBlocks: any[] = [];
    let dedupeHit = false;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) return jsonResp({ code: 0, data: { id: "u_1" } });
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            block_map: {
              doc1: { id: "doc1", version: 1, data: { type: "page", children: [] } },
              ...(createdBlockId
                ? {
                    [createdBlockId]: {
                      id: createdBlockId,
                      version: 1,
                      data: { type: "file", parent_id: "doc1", file: { token: "" } },
                    },
                  }
                : {}),
            },
          },
        });
      }
      if (url.includes("user_change")) {
        const body = JSON.parse(String(init?.body));
        for (const [bid, change] of Object.entries<any>(body.change_map)) {
          if (change.payload.ops[0].action?.oi?.type === "file") createdBlockId = bid;
        }
        return jsonResp({ code: 0, msg: "ok" });
      }
      if (url.includes("upload/prepare")) {
        return jsonResp({ code: 0, data: { upload_id: "up_multi", block_size: 4 } });
      }
      if (url.includes("upload/blocks")) {
        declaredBlocks = JSON.parse(String(init?.body)).blocks;
        return jsonResp({
          code: 0,
          data: {
            needed_upload_blocks: dedupeHit
              ? []
              : declaredBlocks.map((b) => ({ seq: b.seq, size: b.size, checksum: b.checksum })),
          },
        });
      }
      if (url.includes("/stream/upload/block/")) {
        uploadUrls.push(url);
        return jsonResp({ code: 0 });
      }
      if (url.includes("upload/finish")) {
        return jsonResp({ code: 0, data: { file_token: "ftok_multi" } });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI(
      "demo.feishu.cn",
      { _csrf_token: "ok" },
      { fetchImpl: mockFetch, prepareRetryDelayMs: 0 },
    );

    const res = await api.addFileBlock("doc1", {
      name: "big.bin",
      content: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), // 10 字节 / 4 = 3 分片
    });
    expect(res.blocks).toBe(3);
    expect(declaredBlocks.length).toBe(3);
    expect(declaredBlocks.map((b) => [b.seq, b.size])).toEqual([
      [0, 4],
      [1, 4],
      [2, 2],
    ]);
    expect(uploadUrls.length).toBe(3);
    expect(uploadUrls[0]).toContain("seq=0");
    expect(uploadUrls[0]).toContain("size=4");
    expect(uploadUrls[0]).toContain("checksum=");
    expect(uploadUrls[0]).toContain("mount_point=docx_file");
    expect(uploadUrls[2]).toContain("seq=2");

    // 验证秒传命中（needed_upload_blocks: []）时跳过二进制上传
    dedupeHit = true;
    uploadUrls.length = 0;
    const res2 = await api.addFileBlock("doc1", {
      name: "same.bin",
      content: new Uint8Array([1, 2, 3, 4]),
    });
    expect(res2.file_token).toBe("ftok_multi");
    expect(uploadUrls.length).toBe(0);
  });

  test("addTable 行列 ID 严格符合 row/col + 36 位前缀，单次 commit 写入列宽与富文本单元格", async () => {
    let clientVarsCalls = 0;
    let userChangeCalls = 0;
    let tablePayload: any = null;
    let lastChangeMap: Record<string, any> = {};

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) return jsonResp({ code: 0, data: { id: "u_1" } });
      if (url.includes("client_vars")) {
        clientVarsCalls++;
        return jsonResp({
          code: 0,
          data: { block_map: { doc1: { id: "doc1", version: 2, data: { children: [] } } } },
        });
      }
      if (url.includes("user_change")) {
        userChangeCalls++;
        const body = JSON.parse(String(init?.body));
        lastChangeMap = body.change_map;
        for (const change of Object.values<any>(body.change_map)) {
          if (change.payload.ops[0]?.action?.oi?.type === "table") {
            tablePayload = change.payload.ops[0].action.oi;
          }
        }
        return jsonResp({ code: 0, msg: "ok" });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const res = await api.addTable("doc1", {
      rows: 2,
      cols: 3,
      headerRow: true,
      headerBg: "rgb(245,246,247)",
      columnWidths: [120, 200, 400],
      cells: [
        ["H1", "H2", "H3"],
        ["`V1`", "**V2**", "V3"],
      ],
    });
    expect(res.written).toBe(6);
    expect(tablePayload.header_row).toBe(true);
    expect(tablePayload.rows_id.every((id: string) => /^row[0-9a-zA-Z]{36}$/.test(id))).toBe(true);
    expect(tablePayload.columns_id.every((id: string) => /^col[0-9a-zA-Z]{36}$/.test(id))).toBe(true);
    expect(tablePayload.column_set[tablePayload.columns_id[0]].column_width).toBe(120);
    expect(tablePayload.column_set[tablePayload.columns_id[2]].column_width).toBe(400);
    // 一步到位：1 次 client_vars + 1 次 user_change
    expect(clientVarsCalls).toBe(1);
    expect(userChangeCalls).toBe(1);
    // 校验单元格内已直接编译行内代码 inlineCode
    const allTextOps = Object.values(lastChangeMap)
      .map((c) => c.payload?.ops?.[0]?.action?.oi)
      .filter((o) => o?.type === "text");
    expect(
      allTextOps.some((o) =>
        Object.values(o.text?.apool?.numToAttrib ?? {}).some(
          (p: any) => p[0] === "inlineCode" && p[1] === "true",
        ),
      ),
    ).toBe(true);
  });

  test("resolveCalloutEmoji 正确映射飞书内置 emoji_id（不再误用红叉 x）", () => {
    expect(FeishuAPI.resolveCalloutEmoji("💡")).toEqual({ emoji_id: "bulb", emoji_value: "1f4a1" });
    expect(FeishuAPI.resolveCalloutEmoji("📘")).toEqual({ emoji_id: "blue_book", emoji_value: "1f4d8" });
    expect(FeishuAPI.resolveCalloutEmoji("🔗")).toEqual({ emoji_id: "link", emoji_value: "1f517" });
    expect(FeishuAPI.resolveCalloutEmoji("❌")).toEqual({ emoji_id: "x", emoji_value: "274c" });
  });

  test("tree() 同时递归我的空间与共享文件夹并防环，分页遇错抛异常", async () => {
    const visitedChildrenTokens: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("my_space/obj")) {
        return jsonResp({
          code: 0,
          data: {
            entities: {
              nodes: {
                myFld: { token: "myFld", name: "个人目录", node_type: 1, url: "/drive/folder/myFld" },
              },
            },
          },
        });
      }
      if (url.includes("share/folder/list")) {
        return jsonResp({
          code: 0,
          data: {
            entities: {
              nodes: {
                shFld: { token: "shFld", name: "共享目录", node_type: 1, url: "/drive/folder/shFld" },
              },
            },
          },
        });
      }
      if (url.includes("children/list")) {
        const tok = new URL(url).searchParams.get("token")!;
        visitedChildrenTokens.push(tok);
        if (tok === "myFld") {
          return jsonResp({
            code: 0,
            data: {
              entities: {
                nodes: {
                  d1: { token: "d1", obj_token: "d1", name: "笔记", url: "/docx/d1" },
                  // 模拟环引用回 myFld
                  loop: { token: "myFld", name: "个人目录", node_type: 1, url: "/drive/folder/myFld" },
                },
              },
            },
          });
        }
        return jsonResp({
          code: 0,
          data: {
            entities: {
              nodes: {
                d2: { token: "d2", obj_token: "d2", name: "共享文档", url: "/docx/d2" },
              },
            },
          },
        });
      }
      if (url.includes("trash/list")) {
        return jsonResp({ code: 9999, msg: "permission denied" });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const tree = await api.tree();
    expect(visitedChildrenTokens).toEqual(["myFld", "shFld"]);
    expect(Object.keys(tree.nodes).sort()).toEqual(["d1", "d2", "myFld", "shFld"]);
    expect(tree.nodes.d1?._path).toBe("/个人目录");
    expect(tree.nodes.d2?._path).toBe("/共享目录");

    // 遇错抛 CliError 而非返回空数组
    await expect(api.trash()).rejects.toThrow("拉取目录分页失败");
  });

  test("addHeading 校验 level 范围；deleteDoc 遇审批拒绝码抛 CliError", async () => {
    const mockFetch: FetchLike = async () =>
      jsonResp({ code: 233525003, msg: "need approval" });
    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });

    await expect(api.addHeading("doc1", "t", 0)).rejects.toThrow("1~9");
    await expect(api.addHeading("doc1", "t", 10)).rejects.toThrow("1~9");
    await expect(api.deleteDoc("doc1")).rejects.toThrow("233525003");
  });

  test("listComments 纯 HTTP 拉取划词/全文/已解决评论、引用原文与嵌套回复并支持 scope 过滤", async () => {
    const batchBodies: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/comment/commentid/all")) {
        return jsonResp({
          code: 0,
          data: {
            partCommentIDs: ["c_part_1"],
            wholeCommentIDs: ["c_whole_1"],
            finishCommentIDs: ["c_done_1"],
            entities: { users: { u_1: { cn_name: "张三" } } },
          },
        });
      }
      if (url.includes("/space/api/comment/batch")) {
        batchBodies.push(String(init?.body ?? ""));
        return jsonResp({
          code: 0,
          data: {
            comments: {
              c_part_1: {
                comment_id: "c_part_1",
                is_whole: 0,
                finish: 0,
                quote: "限流参数",
                delete_flag: 0,
                create_timestamp: 100,
                update_timestamp: 101,
                comment_list: [
                  {
                    reply_id: "r1",
                    user_id: "u_1",
                    name: "张三",
                    content: "这里 QPS 建议改成 500",
                    create_time: "2026-12-14 17:00:00",
                    update_time: "2026-12-14 17:00:00",
                    delete_flag: 0,
                  },
                  {
                    reply_id: "r_del",
                    user_id: "u_1",
                    content: "已删除回复",
                    delete_flag: 1,
                  },
                ],
              },
              c_whole_1: {
                comment_id: "c_whole_1",
                is_whole: 1,
                finish: 0,
                quote: "",
                delete_flag: 0,
                create_timestamp: 200,
                update_timestamp: 200,
                comment_list: [
                  {
                    reply_id: "r2",
                    user_id: "u_2",
                    name: "李四",
                    content: "整体排版很清晰",
                    create_time: "2026-12-14 17:10:00",
                    update_time: "2026-12-14 17:10:00",
                    delete_flag: 0,
                  },
                ],
              },
              c_done_1: {
                comment_id: "c_done_1",
                is_whole: 0,
                finish: 1,
                quote: "旧版本",
                delete_flag: 0,
                create_timestamp: 50,
                update_timestamp: 60,
                comment_list: [
                  {
                    reply_id: "r3",
                    user_id: "u_1",
                    name: "张三",
                    content: "已修正",
                    create_time: "2026-12-14 16:00:00",
                    update_time: "2026-12-14 16:00:00",
                    delete_flag: 0,
                  },
                ],
              },
            },
            reactions: [
              {
                refer_key: "r1",
                reaction_key: "THUMBSUP",
                count: 2,
                cur_user: { react: true },
              },
              {
                refer_key: "r1",
                reaction_key: "OK",
                count: 0,
                cur_user: { react: false },
              },
            ],
          },
        });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const all = await api.listComments("doc1");
    expect(all.counts).toEqual({ part: 1, whole: 1, resolved: 1, total: 3 });
    expect(all.comments[0]).toMatchObject({
      comment_id: "c_part_1",
      kind: "part",
      resolved: false,
      quote: "限流参数",
    });
    expect(all.comments[0]!.replies.length).toBe(1); // 过滤掉 delete_flag=1
    expect(all.comments[0]!.replies[0]!.reactions).toEqual([
      { key: "THUMBSUP", count: 2, reacted: true },
    ]); // 过滤掉 count=0
    expect(all.comments[1]!.replies[0]!.reactions).toEqual([]);
    expect(all.comments[1]!.kind).toBe("whole");
    expect(all.comments[2]!.resolved).toBe(true);
    expect(batchBodies[0]).toContain("comment_ids=c_part_1");
    expect(batchBodies[0]).toContain("need_reply=true");
    expect(batchBodies[0]).toContain("need_reaction=true");

    const openOnly = await api.listComments("doc1", { scope: "open" });
    expect(openOnly.comments.map((c) => c.comment_id)).toEqual(["c_part_1", "c_whole_1"]);
  });

  test("reactComment 支持直接传 replyId、传 commentId 自动定位主发言、别名映射与取消点赞", async () => {
    expect(FeishuAPI.resolveReactionKey()).toBe("THUMBSUP");
    expect(FeishuAPI.resolveReactionKey("like")).toBe("THUMBSUP");
    expect(FeishuAPI.resolveReactionKey("👍")).toBe("THUMBSUP");
    expect(FeishuAPI.resolveReactionKey("ok")).toBe("OK");
    expect(FeishuAPI.resolveReactionKey("+1")).toBe("JIAYI");
    expect(FeishuAPI.resolveReactionKey("❤️")).toBe("HEART");
    expect(FeishuAPI.resolveReactionKey("CUSTOM_KEY")).toBe("CUSTOM_KEY");

    const reqs: Array<{ url: string; contentType: string; body: URLSearchParams }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = new URLSearchParams(String(init?.body ?? ""));
      reqs.push({ url, contentType: headers["Content-Type"] ?? "", body });

      if (url.includes("/space/api/comment/commentid/all")) {
        return jsonResp({
          code: 0,
          data: { partCommentIDs: ["cid_9"], wholeCommentIDs: [], finishCommentIDs: [] },
        });
      }
      if (url.includes("/space/api/comment/batch")) {
        return jsonResp({
          code: 0,
          data: {
            comments: {
              cid_9: {
                comment_id: "cid_9",
                is_whole: 0,
                finish: 0,
                delete_flag: 0,
                comment_list: [
                  { reply_id: "rid_main", user_id: "u_1", content: "主评论", delete_flag: 0 },
                  { reply_id: "rid_sub", user_id: "u_2", content: "跟帖", delete_flag: 0 },
                ],
              },
            },
          },
        });
      }
      if (url.includes("/space/api/reaction/add/")) {
        return jsonResp({ code: 0, msg: "Success", data: { count: 1, cur_user: { react: true } } });
      }
      if (url.includes("/space/api/reaction/delete/")) {
        return jsonResp({ code: 0, msg: "Success", data: { count: 0, cur_user: { react: false } } });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });

    // 1. 直接指定 replyId 点赞（emoji 别名）
    const r1 = await api.reactComment("doc1", { replyId: "rid_sub", emoji: "👍" });
    expect(r1).toMatchObject({
      reply_id: "rid_sub",
      reaction_key: "THUMBSUP",
      action: "add",
      count: 1,
      reacted: true,
    });
    expect(reqs[0]!.url).toContain("/space/api/reaction/add/");
    expect(reqs[0]!.contentType).toContain("application/x-www-form-urlencoded");
    expect(reqs[0]!.body.get("refer_key")).toBe("rid_sub");
    expect(reqs[0]!.body.get("reaction_key")).toBe("THUMBSUP");
    expect(reqs[0]!.body.get("refer_type")).toBe("COMMENT_REACTION");
    expect(reqs[0]!.body.get("obj_type")).toBe("22");
    expect(reqs[0]!.body.get("obj_token")).toBe("doc1");

    // 2. 传 commentId 自动定位主发言 reply_id 并取消点赞
    const r2 = await api.reactComment("doc1", {
      commentId: "cid_9",
      emoji: "ok",
      remove: true,
    });
    expect(r2).toMatchObject({
      comment_id: "cid_9",
      reply_id: "rid_main",
      reaction_key: "OK",
      action: "remove",
      count: 0,
      reacted: false,
    });
    const lastReq = reqs[reqs.length - 1]!;
    expect(lastReq.url).toContain("/space/api/reaction/delete/");
    expect(lastReq.body.get("refer_key")).toBe("rid_main");
    expect(lastReq.body.get("reaction_key")).toBe("OK");

    // 3. 缺参及不存在的评论 ID 报错
    await expect(api.reactComment("doc1", {})).rejects.toThrow("--reply");
    await expect(api.reactComment("doc1", { commentId: "cid_missing" })).rejects.toThrow(
      "未找到评论 cid_missing",
    );
  });

  test("addComment / replyComment / resolveComment 构造正确的表单字段并处理空内容校验", async () => {
    const reqs: Array<{ url: string; body: URLSearchParams }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      reqs.push({ url, body });
      if (url.includes("/comment/add/")) {
        return jsonResp({
          code: 0,
          msg: "Success",
          data: {
            comment_id: "cid_100",
            comment: { comment_list: [{ reply_id: "rid_100", create_time: "2026-12-14 18:00:00" }] },
          },
        });
      }
      if (url.includes("/comment/reply/add/")) {
        return jsonResp({
          code: 0,
          msg: "Success",
          data: { comment_id: "cid_100", reply_id: "rid_200", create_time: "2026-12-14 18:01:00" },
        });
      }
      if (url.includes("/comment/update/")) {
        return jsonResp({ code: 0, msg: "Success" });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });

    // 1. 全文评论
    const c1 = await api.addComment("doc1", { content: "整篇不错" });
    expect(c1.comment_id).toBe("cid_100");
    expect(c1.kind).toBe("whole");
    expect(reqs[0]!.body.get("is_whole")).toBe("1");
    expect(reqs[0]!.body.get("content")).toBe("整篇不错");
    expect(reqs[0]!.body.get("notify")).toBe("true");

    // 2. 局部引文评论（禁用通知）
    const c2 = await api.addComment("doc1", {
      content: "这里补说明",
      quote: "RT < 200ms",
      notify: false,
    });
    expect(c2.kind).toBe("part");
    expect(reqs[1]!.body.get("is_whole")).toBe("0");
    expect(reqs[1]!.body.get("quote")).toBe("RT < 200ms");
    expect(reqs[1]!.body.get("notify")).toBe("false");

    // 3. 回复评论
    const rep = await api.replyComment("doc1", "cid_100", { content: "收到，已修改" });
    expect(rep.reply_id).toBe("rid_200");
    expect(reqs[2]!.url).toContain("/space/api/comment/reply/add/");
    expect(reqs[2]!.body.get("comment_id")).toBe("cid_100");
    expect(reqs[2]!.body.get("content")).toBe("收到，已修改");

    // 4. 解决 & 重新打开
    const res1 = await api.resolveComment("doc1", "cid_100", true);
    expect(res1.resolved).toBe(true);
    expect(reqs[3]!.body.get("finish")).toBe("1");

    const res2 = await api.resolveComment("doc1", "cid_100", false);
    expect(res2.resolved).toBe(false);
    expect(reqs[4]!.body.get("finish")).toBe("0");

    // 5. 空内容拒绝
    await expect(api.addComment("doc1", { content: "   " })).rejects.toThrow("不能为空");
    await expect(api.replyComment("doc1", "cid_100", { content: "" })).rejects.toThrow("不能为空");
  });

  test("clearDocumentBlocks 按倒序批量 ld 清空文档全部顶层子块", async () => {
    let deleteOps: any[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) return jsonResp({ code: 0, data: { id: "u_1" } });
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            block_map: {
              doc1: { id: "doc1", version: 7, data: { children: ["b1", "b2", "b3"] } },
            },
          },
        });
      }
      if (url.includes("user_change")) {
        const body = JSON.parse(String(init?.body));
        deleteOps = body.change_map.doc1.payload.ops;
        return jsonResp({ code: 0, msg: "ok" });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const res = await api.clearDocumentBlocks("doc1");
    expect(res.removed).toBe(3);
    expect(deleteOps).toEqual([
      { p: ["children", 2], action: { ld: "b3" } },
      { p: ["children", 1], action: { ld: "b2" } },
      { p: ["children", 0], action: { ld: "b1" } },
    ]);
  });
});
