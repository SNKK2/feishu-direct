import { describe, expect, test } from "bun:test";
import { FeishuAPI, type FetchLike } from "../src/api_client.ts";
import {
  BitableClient,
  decodeCellValue,
  decodeMaybeGzipJson,
  encodeCellValue,
  encodeGzipBase64Json,
  formatRecordsAsCsv,
  formatRecordsAsMarkdown,
  genBitableId,
  nextRankString,
  parseCsv,
  parseRecordFilter,
  resolveBitableFieldType,
  type BitableFieldMeta,
} from "../src/bitable.ts";
import { parseBaseUrlRef, parseToken } from "../src/changeset.ts";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("多维表底层工具与单元格编解码", () => {
  test("parseBaseUrlRef / parseToken 正确提取 /base/、/app/ 与 query 中的 table/view", () => {
    expect(
      parseBaseUrlRef("https://demo.feishu.cn/base/BasDemoToken000000000000001?table=tblAAA&view=vewBBB#top"),
    ).toEqual({
      token: "BasDemoToken000000000000001",
      tableId: "tblAAA",
      viewId: "vewBBB",
    });
    expect(parseBaseUrlRef("https://demo.feishu.cn/app/AppDemoToken000000000000002")).toEqual({
      token: "AppDemoToken000000000000002",
      tableId: undefined,
      viewId: undefined,
    });
    expect(parseToken("https://demo.feishu.cn/app/AppDemoToken000000000000002?from=home")).toBe(
      "AppDemoToken000000000000002",
    );
  });

  test("genBitableId 严格满足服务端长度规则，nextRankString 定长 base36 递增", () => {
    expect(genBitableId("fld")).toMatch(/^fld[0-9a-zA-Z]{7}$/);
    expect(genBitableId("vew")).toMatch(/^vew[0-9a-zA-Z]{7}$/);
    expect(genBitableId("opt")).toMatch(/^opt[0-9a-zA-Z]{7}$/);
    expect(genBitableId("rec")).toMatch(/^rec[0-9a-zA-Z]{11}$/);
    expect(genBitableId("tbl")).toMatch(/^tbl[0-9a-zA-Z]{13}$/);

    const r1 = nextRankString("i00000000", 1_048_576);
    expect(r1).toBe("i0000mh34");
    expect(nextRankString(r1, 1_048_576)).toBe("i00018y68");
  });

  test("gzip/base64 编解码兼容明文 JSON、gzip 字符串与 null", () => {
    const obj = { hello: "飞书多维表", list: [1, 2, 3] };
    const encoded = encodeGzipBase64Json(obj);
    expect(decodeMaybeGzipJson(encoded)).toEqual(obj);
    expect(decodeMaybeGzipJson(JSON.stringify(obj))).toEqual(obj);
    expect(decodeMaybeGzipJson("null")).toBeNull();
    expect(decodeMaybeGzipJson(null)).toBeNull();
  });

  test("字段类型别名解析与全类型单元格编解码（单选/多选/日期/复选框/URL/只读校验）", () => {
    expect(resolveBitableFieldType("select")).toEqual({ type: 3, uiType: "SingleSelect", name: "single_select" });
    expect(resolveBitableFieldType("tags")).toEqual({ type: 4, uiType: "MultiSelect", name: "multi_select" });
    expect(resolveBitableFieldType("bool")).toEqual({ type: 7, uiType: "Checkbox", name: "checkbox" });
    expect(() => resolveBitableFieldType("unknown_xyz")).toThrow("不支持的字段类型");

    const textFld: BitableFieldMeta = { id: "fld1111111", name: "名称", type: 1, type_name: "text", ui_type: "Text", is_primary: true, read_only: false };
    const numFld: BitableFieldMeta = { id: "fld2222222", name: "预算", type: 2, type_name: "number", ui_type: "Number", is_primary: false, read_only: false };
    const selFld: BitableFieldMeta = {
      id: "fld3333333",
      name: "状态",
      type: 3,
      type_name: "single_select",
      ui_type: "SingleSelect",
      is_primary: false,
      read_only: false,
      options: [
        { id: "opt1111111", name: "待处理" },
        { id: "opt2222222", name: "已完成" },
      ],
    };
    const mulFld: BitableFieldMeta = {
      id: "fld4444444",
      name: "标签",
      type: 4,
      type_name: "multi_select",
      ui_type: "MultiSelect",
      is_primary: false,
      read_only: false,
      options: [
        { id: "optA111111", name: "重要" },
        { id: "optB222222", name: "紧急" },
      ],
    };
    const dateFld: BitableFieldMeta = { id: "fld5555555", name: "截止", type: 5, type_name: "datetime", ui_type: "DateTime", is_primary: false, read_only: false };
    const chkFld: BitableFieldMeta = { id: "fld6666666", name: "已验收", type: 7, type_name: "checkbox", ui_type: "Checkbox", is_primary: false, read_only: false };
    const urlFld: BitableFieldMeta = { id: "fld7777777", name: "文档", type: 15, type_name: "url", ui_type: "Url", is_primary: false, read_only: false };
    const fmlFld: BitableFieldMeta = { id: "fld8888888", name: "总计", type: 20, type_name: "formula", ui_type: "Formula", is_primary: false, read_only: true };

    expect(encodeCellValue(textFld, "上线评审")).toEqual({ type: 1, value: [{ type: "text", text: "上线评审" }] });
    expect(decodeCellValue(textFld, [{ type: "text", text: "上线" }, { type: "text", text: "评审" }])).toBe("上线评审");

    expect(encodeCellValue(numFld, "128.5")).toEqual({ type: 2, value: 128.5 });
    expect(() => encodeCellValue(numFld, "abc")).toThrow("需要数字");

    expect(encodeCellValue(selFld, "已完成")).toEqual({ type: 3, value: "opt2222222" });
    expect(decodeCellValue(selFld, "opt2222222")).toBe("已完成");
    expect(() => encodeCellValue(selFld, "不存在状态")).toThrow("可用选项");

    expect(encodeCellValue(mulFld, "重要, 紧急")).toEqual({ type: 4, value: ["optA111111", "optB222222"] });
    expect(decodeCellValue(mulFld, ["optA111111", "optB222222"])).toEqual(["重要", "紧急"]);

    const dtEnc = encodeCellValue(dateFld, "2026-12-20");
    expect(dtEnc.type).toBe(5);
    expect(typeof dtEnc.value).toBe("number");
    expect(String(decodeCellValue(dateFld, dtEnc.value))).toContain("2026-12-20");

    expect(encodeCellValue(chkFld, "是")).toEqual({ type: 7, value: true });
    expect(encodeCellValue(chkFld, "false")).toEqual({ type: 7, value: false });

    expect(encodeCellValue(urlFld, "[飞书](https://www.feishu.cn)")).toEqual({
      type: 15,
      value: [{ type: "url", text: "飞书", link: "https://www.feishu.cn" }],
    });
    expect(decodeCellValue(urlFld, [{ type: "url", text: "飞书", link: "https://www.feishu.cn" }])).toEqual({
      text: "飞书",
      link: "https://www.feishu.cn",
    });

    expect(() => encodeCellValue(fmlFld, 100)).toThrow("只读");
  });

  test("RFC 4180 CSV 解析与 CSV/Markdown 导出及筛选解析", () => {
    const csv = '\uFEFF任务名称,状态,备注\n"需求,评审",待处理,"第一行\n""引用""第二行"\n上线发布,已完成,OK\n';
    const parsed = parseCsv(csv);
    expect(parsed).toEqual([
      { 任务名称: "需求,评审", 状态: "待处理", 备注: '第一行\n"引用"第二行' },
      { 任务名称: "上线发布", 状态: "已完成", 备注: "OK" },
    ]);

    const outCsv = formatRecordsAsCsv(["任务", "标签"], [
      { record_id: "rec1", fields: { 任务: 'A, "B"', 标签: ["重要", "紧急"] } },
    ]);
    expect(outCsv).toBe('record_id,任务,标签\nrec1,"A, ""B""","重要, 紧急"');

    const outMd = formatRecordsAsMarkdown(["任务", "说明"], [
      { record_id: "rec1", fields: { 任务: "A|B", 说明: "第一行\n第二行" } },
    ]);
    expect(outMd).toContain("| rec1 | A\\|B | 第一行<br>第二行 |");

    expect(parseRecordFilter("状态=进行中")).toEqual({ field: "状态", op: "=", value: "进行中" });
    expect(parseRecordFilter("任务名称 ~ 评审")).toEqual({ field: "任务名称", op: "~", value: "评审" });
    expect(parseRecordFilter("状态!=已完成")).toEqual({ field: "状态", op: "!=", value: "已完成" });
  });
});

describe("BitableClient 读写集成测试（Mock Fetch）", () => {
  test("listBases 合并个人空间与跨空间搜索并按 mine/shared/all 分类去重", async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) {
        return jsonResp({ code: 0, data: { id: "u_me", cn_name: "测试用户" } });
      }
      if (url.includes("my_space/obj")) {
        return jsonResp({
          code: 0,
          data: {
            has_more: false,
            entities: {
              nodes: {
                b1: { obj_token: "basMine1", type: 8, name: "我的待办", owner_id: "u_me", url: "https://demo.feishu.cn/base/basMine1", edit_time: 200 },
                b2: { obj_token: "appMine2", type: 8, name: "经营分析", owner_id: "u_me", url: "https://demo.feishu.cn/app/appMine2", edit_time: 300, extra: { base_biz_type: 1 } },
                root: { token: "root", type: 4, name: "我的空间" },
              },
            },
          },
        });
      }
      if (url.includes("refine_search")) {
        return jsonResp({
          code: 0,
          data: {
            has_more: false,
            tokens: ["basMine1", "basOther1"],
            entities: {
              objs: {
                basMine1: { type: 8, title: "我的待办", owner_id: "u_me", url: "https://demo.feishu.cn/base/basMine1", edit_time: 200 },
                basOther1: { type: 8, title: "团队CRM", owner_id: "u_other", url: "https://demo.feishu.cn/base/basOther1", edit_time: 250 },
              },
              users: { u_other: { cn_name: "同事甲" } },
            },
          },
        });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const client = new BitableClient(api);
    const all = await client.listBases("all");
    expect(all.counts).toEqual({ mine: 2, shared: 1, total: 3 });
    expect(all.bases.map((b) => [b.token, b.kind, b.is_mine])).toEqual([
      ["appMine2", "app", true],
      ["basOther1", "base", false],
      ["basMine1", "base", true],
    ]);

    const sharedOnly = await client.listBases("shared");
    expect(sharedOnly.bases.map((b) => b.token)).toEqual(["basOther1"]);
  });

  test("读表/分页读记录/增删改记录/增删字段/增删子表均构造正确纯 HTTP 载荷并校验约束", async () => {
    const rceSubmissions: Array<{ suiteType: string; syncToken: string; routeKey?: string; ops: any[]; xCmd: string }> = [];

    const mockBase = {
      token: "basTest1",
      name: "项目台账",
      rev: 3,
      blocks: ["tblMain000000001", "tblSub0000000002", "blkDash1"],
      blockInfos: {
        tblMain000000001: { id: "tblMain000000001", name: "任务清单" },
        tblSub0000000002: { id: "tblSub0000000002", name: "里程碑" },
        blkDash1: { id: "blkDash1", name: "仪表盘", blockType: 36 },
      },
      rankInfo: { initRank: "i00000000", rankStep: 1_048_576 },
    };

    const mockTable = {
      meta: { id: "tblMain000000001", rev: 5, recordsNum: 2 },
      views: ["vewGrid001"],
      viewMap: {
        vewGrid001: {
          id: "vewGrid001",
          name: "表格视图",
          type: 1,
          property: { fields: ["fldName001", "fldStat002"], records: [] },
        },
      },
      fieldMap: {
        fldName001: { name: "任务名", type: 1, isPrimary: true },
        fldStat002: {
          name: "状态",
          type: 3,
          property: {
            options: [
              { id: "optTodo001", name: "待处理" },
              { id: "optDone002", name: "已完成" },
            ],
          },
        },
      },
      primaryKey: "fldName001",
      rankInfo: {
        nextRank: "i00018y68",
        rankStep: 1_048_576,
        rankMap: { recRow00000001: "i00000000", recRow00000002: "i0000mh34" },
      },
      // 模拟 clientvars 只返回了第 1 条，第 2 条靠 /records 分页补全
      recordMap: {
        recRow00000001: {
          fldName001: { value: [{ type: "text", text: "设计方案" }] },
          fldStat002: { value: "optTodo001" },
        },
      },
      userMap: {},
    };

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) {
        return jsonResp({ code: 0, data: { id: "u_99", cn_name: "测试员" } });
      }
      if (url.includes("/clientvars")) {
        return jsonResp({
          code: 0,
          data: {
            base: encodeGzipBase64Json(mockBase),
            table: encodeGzipBase64Json(mockTable),
          },
        });
      }
      if (url.includes("/v1/bitable/basTest1/records?")) {
        return jsonResp({
          code: 0,
          data: {
            encoding: 1,
            records: encodeGzipBase64Json({
              recordMap: {
                recRow00000002: {
                  fldName001: { value: [{ type: "text", text: "联调验收" }] },
                  fldStat002: { value: "optDone002" },
                },
              },
            }),
          },
        });
      }
      if (url.includes("/space/api/rce/messages")) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}"));
        const ops = decodeMaybeGzipJson<any[]>(body.data.operations) ?? [];
        rceSubmissions.push({
          suiteType: body.type,
          syncToken: body.data.token,
          routeKey: body.data.route_key,
          ops,
          xCmd: headers["x-command"] ?? "",
        });
        return jsonResp({
          code: 0,
          msg: "Success",
          data: { code: 0, type: "ACCEPT_COMMIT", rev: body.data.localRev + 1 },
        });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const client = new BitableClient(api);

    // 1. 列表 & Schema & 分页读取 + 筛选
    const tbls = await client.listTables("basTest1");
    expect(tbls.tables).toEqual([
      { table_id: "tblMain000000001", name: "任务清单", index: 0 },
      { table_id: "tblSub0000000002", name: "里程碑", index: 1 },
    ]);
    expect(tbls.other_blocks[0]?.id).toBe("blkDash1");

    const schema = await client.getSchema("basTest1", "任务清单");
    expect(schema.fields.map((f) => f.name)).toEqual(["任务名", "状态"]);

    const recs = await client.listRecords("basTest1", { table: "任务清单" });
    expect(recs.total).toBe(2); // 自动分页合并第 2 条
    expect(recs.records[1]).toEqual({
      record_id: "recRow00000002",
      fields: { 任务名: "联调验收", 状态: "已完成" },
    });

    const filtered = await client.listRecords("basTest1", { table: "任务清单", filter: "状态=已完成" });
    expect(filtered.records.map((r) => r.record_id)).toEqual(["recRow00000002"]);

    // 2. 新增记录（按字段名和选项名自动编码）
    const addRes = await client.addRecords("basTest1", [{ 任务名: "上线发布", 状态: "待处理" }], { table: "任务清单" });
    expect(addRes.added).toBe(1);
    expect(addRes.rev).toBe(6);
    const addSub = rceSubmissions[0]!;
    expect(addSub.suiteType).toBe("BITABLE_TABLE");
    expect(addSub.syncToken).toBe("tblMain000000001");
    expect(addSub.routeKey).toBe("basTest1");
    expect(addSub.xCmd).toBe("api.bitable.rce.message");
    expect(addSub.ops[0].actions[0].data.cellData).toEqual({
      fldName001: { type: 1, value: [{ type: "text", text: "上线发布" }] },
      fldStat002: { type: 3, value: "optTodo001" },
    });

    // 3. 更新与删除记录
    const updRes = await client.updateRecord("basTest1", "recRow00000001", { 状态: "已完成" });
    expect(updRes.updated_fields).toEqual(["状态"]);
    expect(rceSubmissions[1]!.ops[0].actions[0].action).toBe("data.setRecord");

    const delRes = await client.deleteRecords("basTest1", ["recRow00000001", "recRow00000002"]);
    expect(delRes.removed).toBe(2);
    expect(rceSubmissions[2]!.ops[0].command).toBe("DeleteRecordsV2");

    // 4. 新增字段（单选附带 SetFieldAttr）与删除字段（主列拒绝删除）
    const addFldRes = await client.addField("basTest1", {
      name: "优先级",
      type: "single_select",
      options: ["P0", "P1"],
    });
    expect(addFldRes.field_id).toMatch(/^fld[0-9a-zA-Z]{7}$/);
    expect(addFldRes.options?.length).toBe(2);
    expect(rceSubmissions[3]!.ops[0].actions.map((a: any) => a.action)).toEqual([
      "data.addField",
      "data.setFieldAttr",
    ]);

    await expect(client.deleteField("basTest1", "任务名")).rejects.toThrow("主索引列");
    const delFldRes = await client.deleteField("basTest1", "状态");
    expect(delFldRes.removed_field_id).toBe("fldStat002");

    // 5. 新建子表与删除子表
    const addTblRes = await client.addTable("basTest1", "风险列表", { primaryFieldName: "风险项" });
    expect(addTblRes.table_id).toMatch(/^tbl[0-9a-zA-Z]{13}$/);
    expect(rceSubmissions[5]!.suiteType).toBe("BITABLE_BASE");
    expect(rceSubmissions[5]!.syncToken).toBe("basTest1");
    expect(rceSubmissions[5]!.routeKey).toBeUndefined();

    const delTblRes = await client.deleteTable("basTest1", "里程碑");
    expect(delTblRes.removed_table_id).toBe("tblSub0000000002");
  });
});
