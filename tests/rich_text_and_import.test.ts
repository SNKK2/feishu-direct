import { describe, expect, test } from "bun:test";
import { FeishuAPI, type FetchLike } from "../src/api_client.ts";
import {
  auditDocument,
  importMarkdownToDoc,
  normalizeCodeLanguage,
  parseMarkdownToNativeNodes,
} from "../src/doc_import.ts";
import {
  buildRichTextField,
  compileRichReplace,
  parseInlineMarkdown,
} from "../src/rich_text.ts";

function jsonResp(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("行内富文本编译器（rich_text）", () => {
  test("解析混合行内 Markdown 并编译为正确的 attribs 与 apool", () => {
    const runs = parseInlineMarkdown("**触发**：返回 `data.uid` 查看 [文档](https://example.com)");
    expect(runs.map((r) => r.text)).toEqual(["触发", "：返回 ", "data.uid", " 查看 ", "文档"]);
    expect(runs[0]?.attrs?.bold).toBe(true);
    expect(runs[2]?.attrs?.inlineCode).toBe(true);
    expect(runs[4]?.attrs?.link).toBe(encodeURIComponent("https://example.com"));

    const compiled = buildRichTextField("**A** `b`", "u_1");
    expect(compiled.initialAttributedTexts.text["0"]).toBe("A b");
    expect(compiled.initialAttributedTexts.attribs["0"]).toBe("*0*1+1*0+1*0*2+1");
    expect(compiled.apool.numToAttrib).toEqual({
      "0": ["author", "u_1"],
      "1": ["bold", "true"],
      "2": ["inlineCode", "true"],
    });
  });

  test("多行与 emoji 富文本替换正确生成 |N 标记与 UTF-16 长度", () => {
    const { changeset } = compileRichReplace(
      "old\nline",
      parseInlineMarkdown("🚀**新**\n`code`"),
      "u_1",
    );
    // oldLen=8 (|1), newLen = 2(🚀)+1(新)+1(\n)+4(code) = 8 => delta = 0
    expect(changeset.startsWith("Z:8>0|1-8")).toBe(true);
    expect(changeset).toContain("|1+1");
  });
});

describe("Markdown 原生解析、导入与文档体检（doc_import）", () => {
  test("parseMarkdownToNativeNodes 覆盖折叠标题、高亮块、列宽表格、图宽、附件与列表", () => {
    const md = [
      "<!-- widths: 150,550 -->",
      "| 属性 | 值 |",
      "| --- | --- |",
      "| **编号** | `DELIV-07` |",
      "",
      "---",
      "",
      "> [!NOTE]",
      "> 支持 `inlineCode` 高亮块",
      "",
      "> [!CALLOUT theme=neutral emoji=🔗]",
      "> 接口概览",
      "",
      "1. 第一项",
      "2. 第二项",
      "- [x] 已完成",
      "",
      "![架构图|740](./arch.png)",
      "*图 1-1：系统架构图*",
      "[attach:spec.yaml](./spec.yaml)",
      "",
      "## 完整原文 <!-- folded -->",
      "```yaml",
      "openapi: 3.0.3",
      "```",
    ].join("\n");

    const nodes = parseMarkdownToNativeNodes(md, "/tmp/demo");
    expect(nodes[0]).toMatchObject({
      kind: "table",
      columnWidths: [150, 550],
      headerRow: true,
    });
    expect(nodes[1]).toEqual({ kind: "divider" });
    expect(nodes[2]).toMatchObject({ kind: "callout", theme: "blue", emoji: "📘" });
    expect(nodes[3]).toMatchObject({ kind: "callout", theme: "neutral", emoji: "🔗" });
    expect(nodes[4]).toMatchObject({ kind: "list", listType: "ordered", seq: "1" });
    expect(nodes[5]).toMatchObject({ kind: "list", listType: "ordered", seq: "auto" });
    expect(nodes[6]).toMatchObject({ kind: "list", listType: "todo", done: true });
    expect(nodes[7]).toMatchObject({
      kind: "image",
      filePath: "/tmp/demo/arch.png",
      displayWidth: 740,
    });
    expect(nodes[8]).toMatchObject({
      kind: "paragraph",
      align: "center",
      baseAttrs: { italic: true, textHighlight: "rgb(143,149,158)" },
    });
    expect(nodes[9]).toMatchObject({
      kind: "file",
      filePath: "/tmp/demo/spec.yaml",
      name: "spec.yaml",
    });
    expect(nodes[10]).toMatchObject({ kind: "heading", level: 2, folded: true });
    expect(nodes[11]).toMatchObject({ kind: "code", language: "YAML" });
    expect(normalizeCodeLanguage("ts")).toBe("TypeScript");
    expect(normalizeCodeLanguage("json")).toBe("JSON");
  });

  test("auditDocument 精准检出坏表轴、1x1 假表格、缺行内代码、坏媒体与染色标题", async () => {
    const mockFetch: FetchLike = async (input) => {
      if (String(input).includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: {
            meta_map: { doc1: { title: "测试文档" } },
            block_sequence: ["doc1", "h1", "t_single", "t_badaxis", "img_bad", "p_empty", "p_ord"],
            block_map: {
              doc1: { id: "doc1", version: 1, data: { type: "page", children: ["h1", "p_empty"] } },
              h1: {
                id: "h1",
                data: {
                  type: "heading2",
                  text: {
                    initialAttributedTexts: { text: { "0": "3.1 2.1.1 标题过长" } },
                    apool: { numToAttrib: { "0": ["textHighlight", "rgb(36,91,219)"] } },
                  },
                },
              },
              t_single: {
                id: "t_single",
                data: {
                  type: "table",
                  rows_id: ["row" + "a".repeat(36)],
                  columns_id: ["col" + "b".repeat(36)],
                },
              },
              t_badaxis: {
                id: "t_badaxis",
                data: {
                  type: "table",
                  rows_id: ["x".repeat(39), "y".repeat(39)],
                  columns_id: ["z".repeat(39), "w".repeat(39)],
                },
              },
              img_bad: { id: "img_bad", data: { type: "image", image: { token: "" } } },
              p_empty: {
                id: "p_empty",
                data: {
                  type: "text",
                  parent_id: "doc1",
                  text: { initialAttributedTexts: { text: { "0": "" } } },
                },
              },
              p_ord: {
                id: "p_ord",
                data: {
                  type: "text",
                  parent_id: "doc1",
                  text: { initialAttributedTexts: { text: { "0": "1. 假有序列表" } } },
                },
              },
            },
          },
        });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const report = await auditDocument(api, "doc1");
    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain("broken_media");
    expect(codes).toContain("broken_table_axis");
    expect(codes).toContain("single_cell_tables");
    expect(codes).toContain("colored_headings");
    expect(codes).toContain("long_or_stacked_headings");
    expect(codes).toContain("tables_without_header");
    expect(codes).toContain("fake_ordered_lists");
    expect(codes).toContain("empty_text_blocks");
  });

  test("importMarkdownToDoc 批量原子提交原生块且校验 row/col 表轴前缀", async () => {
    const commits: any[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/space/api/user/")) return jsonResp({ code: 0, data: { id: "u_1" } });
      if (url.includes("client_vars")) {
        return jsonResp({
          code: 0,
          data: { block_map: { doc1: { id: "doc1", version: 1, data: { children: [] } } } },
        });
      }
      if (url.includes("user_change")) {
        commits.push(JSON.parse(String(init?.body)));
        return jsonResp({ code: 0, msg: "success" });
      }
      return jsonResp({ code: 0 });
    };

    const api = new FeishuAPI("demo.feishu.cn", { _csrf_token: "ok" }, { fetchImpl: mockFetch });
    const res = await importMarkdownToDoc(
      api,
      "doc1",
      "# 标题\n\n正文含 `code`\n\n<!-- widths: 150,550 -->\n| K | V |\n| --- | --- |\n| A | `1` |\n",
    );
    expect(res.blocks_created).toBe(3);
    expect(res.batch_commits).toBe(1);
    const tblObj = Object.values<any>(commits[0].change_map)
      .map((c) => c.payload.ops[0]?.action?.oi)
      .find((o) => o?.type === "table");
    expect(tblObj.rows_id[0].startsWith("row")).toBe(true);
    expect(tblObj.columns_id[0].startsWith("col")).toBe(true);
  });
});
