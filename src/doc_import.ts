/** 飞书云文档结构体检（doc audit）、媒体无损下载（doc media）与纯 HTTP Markdown 原生整篇导入（doc import）。 */

import * as fs from "node:fs";
import * as path from "node:path";
import { FeishuAPI } from "./api_client.ts";
import { parseImageDimensions } from "./image_meta.ts";
import { buildRichTextField, type InlineAttrs } from "./rich_text.ts";

const CODE_LANG_MAP: Record<string, string> = {
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  ts: "TypeScript",
  typescript: "TypeScript",
  js: "JavaScript",
  javascript: "JavaScript",
  py: "Python",
  python: "Python",
  go: "Go",
  golang: "Go",
  sh: "Bash",
  bash: "Bash",
  shell: "Shell",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  xml: "XML",
  md: "Markdown",
  markdown: "Markdown",
  java: "Java",
  rust: "Rust",
  cpp: "C++",
  c: "C",
  text: "Plain Text",
  txt: "Plain Text",
  "": "Plain Text",
};

export function normalizeCodeLanguage(raw: string): string {
  const key = raw.trim().toLowerCase();
  return CODE_LANG_MAP[key] ?? (raw.trim() || "Plain Text");
}

// ---------------- 1. 文档结构与排版体检（doc audit） ----------------

export interface AuditIssue {
  severity: "high" | "medium" | "low";
  code: string;
  message: string;
  blocks?: string[];
}

export interface DocumentAuditReport {
  token: string;
  title: string;
  total_blocks: number;
  type_counts: Record<string, number>;
  style_counts: Record<string, number>;
  issues: AuditIssue[];
}

export async function auditDocument(api: FeishuAPI, token: string): Promise<DocumentAuditReport> {
  const d = await api.clientVars(token);
  const bm = (d.block_map ?? {}) as Record<string, any>;
  const seq = d.block_sequence ?? [];
  const meta = Object.values(d.meta_map ?? {})[0];

  const typeCounts: Record<string, number> = {};
  const styleCounts: Record<string, number> = {};
  const emptyTextIds: string[] = [];
  const singleCellTableIds: string[] = [];
  const noHeaderTableIds: string[] = [];
  const brokenMediaIds: string[] = [];
  const brokenTableAxisIds: string[] = [];
  const coloredHeadingIds: string[] = [];
  const longOrStackedHeadingIds: string[] = [];
  const fakeOrderedIds: string[] = [];

  for (const bid of seq) {
    const b = bm[bid];
    if (!b) continue;
    const data = b.data ?? {};
    const tp: string = data.type ?? "unknown";
    typeCounts[tp] = (typeCounts[tp] ?? 0) + 1;

    const txt = FeishuAPI.blockText(b);
    const apool = (data.text?.apool?.numToAttrib ?? {}) as Record<string, [string, string]>;
    const blockStyleKeys = new Set<string>();
    for (const pair of Object.values(apool)) {
      if (!Array.isArray(pair) || pair[0] === "author") continue;
      styleCounts[pair[0]] = (styleCounts[pair[0]] ?? 0) + 1;
      blockStyleKeys.add(pair[0]);
    }

    if (tp === "text" && txt.trim() === "" && data.parent_id === token) {
      emptyTextIds.push(bid);
    }
    if (tp === "text" && /^\d+\.\s+/.test(txt.trim())) {
      fakeOrderedIds.push(bid);
    }
    if (tp.startsWith("heading")) {
      if (blockStyleKeys.has("textHighlight")) {
        coloredHeadingIds.push(bid);
      }
      if (txt.length > 45 || /^\d+\.\d+\s+\d+\.\d+/.test(txt.trim())) {
        longOrStackedHeadingIds.push(bid);
      }
    }
    if (tp === "table") {
      const rowsId: string[] = data.rows_id ?? [];
      const colsId: string[] = data.columns_id ?? [];
      const rCount = rowsId.length;
      const cCount = colsId.length;
      const badAxis =
        rowsId.some((r) => !r.startsWith("row")) || colsId.some((c) => !c.startsWith("col"));
      if (badAxis) {
        brokenTableAxisIds.push(bid);
      }
      if (rCount === 1 && cCount === 1) {
        singleCellTableIds.push(bid);
      } else if (!data.header_row) {
        noHeaderTableIds.push(bid);
      }
    }
    if (tp === "image" && !data.image?.token) {
      brokenMediaIds.push(bid);
    }
    if (tp === "file" && !data.file?.token) {
      brokenMediaIds.push(bid);
    }
  }

  const issues: AuditIssue[] = [];
  if (brokenMediaIds.length > 0) {
    issues.push({
      severity: "high",
      code: "broken_media",
      message: `存在 ${brokenMediaIds.length} 个凭证为空的图片/附件坏块（前端会显示加载/上传失败）`,
      blocks: brokenMediaIds,
    });
  }
  if (brokenTableAxisIds.length > 0) {
    issues.push({
      severity: "high",
      code: "broken_table_axis",
      message: `存在 ${brokenTableAxisIds.length} 张表格的 rows_id/columns_id 未以 row/col 开头，会导致飞书前端渲染崩溃`,
      blocks: brokenTableAxisIds,
    });
  }
  if (singleCellTableIds.length > 0) {
    issues.push({
      severity: "high",
      code: "single_cell_tables",
      message: `存在 ${singleCellTableIds.length} 个 1×1 单格表（常见于 Word 导入退化的代码块/引用块，建议改为原生 code 或 callout 块）`,
      blocks: singleCellTableIds,
    });
  }
  if ((styleCounts.textHighlight ?? 0) > 15 && !(styleCounts.inlineCode ?? 0)) {
    issues.push({
      severity: "high",
      code: "missing_inline_code",
      message: `全篇出现 ${styleCounts.textHighlight} 处彩色文字但 0 处原生行内代码（inlineCode），建议将字段名/路径/状态码改为原生行内代码`,
    });
  }
  if (coloredHeadingIds.length > 0) {
    issues.push({
      severity: "medium",
      code: "colored_headings",
      message: `${coloredHeadingIds.length} 个标题被手动染了文字颜色，建议恢复默认深黑以建立清晰层级`,
      blocks: coloredHeadingIds,
    });
  }
  if (longOrStackedHeadingIds.length > 0) {
    issues.push({
      severity: "medium",
      code: "long_or_stacked_headings",
      message: `${longOrStackedHeadingIds.length} 个标题过长（>45 字）或含双重叠号（如 3.1 2.1.1），影响左侧大纲可读性`,
      blocks: longOrStackedHeadingIds,
    });
  }
  if (noHeaderTableIds.length > 0) {
    issues.push({
      severity: "medium",
      code: "tables_without_header",
      message: `${noHeaderTableIds.length} 张数据表未开启标题行（header_row），建议开启表头并按内容调整列宽`,
      blocks: noHeaderTableIds,
    });
  }
  if (fakeOrderedIds.length > 0) {
    issues.push({
      severity: "low",
      code: "fake_ordered_lists",
      message: `${fakeOrderedIds.length} 个段落手打了「1. / 2.」序号而非原生 ordered 列表，多行时无法悬挂对齐`,
      blocks: fakeOrderedIds,
    });
  }
  if (emptyTextIds.length > 0) {
    issues.push({
      severity: "low",
      code: "empty_text_blocks",
      message: `文档顶层存在 ${emptyTextIds.length} 个空白段落，建议清理`,
      blocks: emptyTextIds,
    });
  }

  return {
    token,
    title: meta?.title ?? "",
    total_blocks: seq.length,
    type_counts: typeCounts,
    style_counts: styleCounts,
    issues,
  };
}

// ---------------- 2. 批量下载文档媒体原文件（doc media） ----------------

export async function downloadDocMedia(
  api: FeishuAPI,
  token: string,
  outDir: string,
): Promise<{
  token: string;
  out_dir: string;
  count: number;
  items: Array<Record<string, unknown>>;
}> {
  const absDir = path.resolve(outDir);
  fs.mkdirSync(absDir, { recursive: true });
  const d = await api.clientVars(token);
  const bm = (d.block_map ?? {}) as Record<string, any>;
  const seq = d.block_sequence ?? [];

  const items: Array<Record<string, unknown>> = [];
  let idx = 0;

  for (const bid of seq) {
    const b = bm[bid];
    const data = b?.data;
    if (!data) continue;
    let fileToken = "";
    let rawName = "";
    let kind = "";

    if (data.type === "image" && data.image?.token) {
      fileToken = String(data.image.token);
      rawName = String(data.image.name || `image_${idx + 1}.png`);
      kind = "image";
    } else if (data.type === "file" && data.file?.token) {
      fileToken = String(data.file.token);
      rawName = String(data.file.name || `file_${idx + 1}.bin`);
      kind = "file";
    } else {
      continue;
    }

    idx++;
    const safeName = `${String(idx).padStart(2, "0")}_${path.basename(rawName)}`;
    const dest = path.join(absDir, safeName);
    const { bytes, contentType } = await api.downloadFile(fileToken, token);
    fs.writeFileSync(dest, bytes);
    const dims = kind === "image" ? parseImageDimensions(bytes) : null;
    items.push({
      index: idx,
      block_id: bid,
      kind,
      file_token: fileToken,
      name: rawName,
      saved_to: dest,
      bytes: bytes.byteLength,
      content_type: contentType,
      ...(dims ? { real_width: dims.width, real_height: dims.height } : {}),
    });
  }

  return { token, out_dir: absDir, count: items.length, items };
}

// ---------------- 3. 纯 HTTP Markdown 原生整篇导入（doc import） ----------------

export type NativeDocNode =
  | { kind: "heading"; level: number; text: string; folded?: boolean }
  | { kind: "divider" }
  | { kind: "paragraph"; text: string; align?: string; baseAttrs?: InlineAttrs }
  | { kind: "list"; listType: "bullet" | "ordered" | "todo"; text: string; seq?: string; done?: boolean }
  | { kind: "quote"; lines: string[] }
  | { kind: "callout"; theme: string; emoji: string; lines: string[] }
  | { kind: "code"; language: string; code: string }
  | { kind: "table"; rows: string[][]; columnWidths?: number[]; headerRow: boolean }
  | { kind: "image"; filePath: string; displayWidth?: number; caption?: string }
  | { kind: "file"; filePath: string; name?: string };

const ALERT_PRESETS: Record<string, { theme: string; emoji: string }> = {
  NOTE: { theme: "blue", emoji: "📘" },
  TIP: { theme: "green", emoji: "💡" },
  IMPORTANT: { theme: "purple", emoji: "📌" },
  WARNING: { theme: "yellow", emoji: "⚠️" },
  CAUTION: { theme: "red", emoji: "🚨" },
};

/** 将增强 Markdown 解析为飞书原生块 AST 列表（支持折叠标题、高亮块、列宽表格、图宽、附件与行内富文本）。 */
export function parseMarkdownToNativeNodes(mdText: string, baseDir = process.cwd()): NativeDocNode[] {
  const lines = mdText.split(/\r?\n/);
  const nodes: NativeDocNode[] = [];
  let pendingTableWidths: number[] | undefined;
  let pendingFolded = false;
  let orderedSeq = 0;

  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    const s = ln.trim();
    if (!s) {
      orderedSeq = 0;
      i++;
      continue;
    }

    // HTML 指令注释：<!-- widths: 180,630 --> / <!-- folded -->
    const widthsMatch = s.match(/^<!--\s*widths\s*:\s*([0-9,\s]+)\s*-->$/i);
    if (widthsMatch) {
      pendingTableWidths = widthsMatch[1]!
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      i++;
      continue;
    }
    if (/^<!--\s*folded\s*-->$/i.test(s)) {
      pendingFolded = true;
      i++;
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(s)) {
      orderedSeq = 0;
      nodes.push({ kind: "divider" });
      i++;
      continue;
    }

    // 围栏代码块
    if (s.startsWith("```")) {
      orderedSeq = 0;
      const lang = normalizeCodeLanguage(s.slice(3).trim());
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      nodes.push({ kind: "code", language: lang, code: codeLines.join("\n") });
      continue;
    }

    // 附件语法：[attach](path) 或 [attach:显示名.yaml](path)
    const attachM = s.match(/^\[attach(?::([^\]]+))?\]\(([^)]+)\)$/i);
    if (attachM) {
      orderedSeq = 0;
      const rel = attachM[2]!.trim();
      const absP = path.isAbsolute(rel) ? rel : path.resolve(baseDir, rel);
      nodes.push({ kind: "file", filePath: absP, name: attachM[1]?.trim() || undefined });
      i++;
      continue;
    }

    // 图片语法：![alt](path) 或 ![alt|720](path)
    const imgM = s.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgM) {
      orderedSeq = 0;
      const rawAlt = imgM[1]!.trim();
      let displayWidth: number | undefined;
      const pipeIdx = rawAlt.lastIndexOf("|");
      if (pipeIdx !== -1) {
        const w = Number(rawAlt.slice(pipeIdx + 1).trim());
        if (Number.isFinite(w) && w > 0) displayWidth = w;
      }
      const rel = imgM[2]!.trim();
      const absP = path.isAbsolute(rel) ? rel : path.resolve(baseDir, rel);
      nodes.push({ kind: "image", filePath: absP, displayWidth });
      i++;
      continue;
    }

    // 标题 H1~H6（可选行尾 <!-- folded -->）
    const hm = s.match(/^(#{1,6})\s+(.+)$/);
    if (hm) {
      orderedSeq = 0;
      let text = hm[2]!.trim();
      let folded = pendingFolded;
      pendingFolded = false;
      if (/\s*<!--\s*folded\s*-->$/i.test(text)) {
        folded = true;
        text = text.replace(/\s*<!--\s*folded\s*-->$/i, "").trim();
      }
      nodes.push({ kind: "heading", level: hm[1]!.length, text, folded });
      i++;
      continue;
    }

    // 引用块与高亮块（> [!NOTE] / > [!CALLOUT theme=blue emoji=📘] / 普通 > ）
    if (s.startsWith(">")) {
      orderedSeq = 0;
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>+\s?/, ""));
        i++;
      }
      const first = qLines[0] ?? "";
      const alertM = first.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](.*)$/i);
      const customCalloutM = first.match(/^\[!CALLOUT(?:\s+([^\]]+))?\](.*)$/i);
      if (alertM) {
        const preset = ALERT_PRESETS[alertM[1]!.toUpperCase()] ?? ALERT_PRESETS.NOTE!;
        const restFirst = alertM[2]!.trim();
        const body = [...(restFirst ? [restFirst] : []), ...qLines.slice(1)].filter(Boolean);
        nodes.push({
          kind: "callout",
          theme: preset.theme,
          emoji: preset.emoji,
          lines: body.length > 0 ? body : [" "],
        });
      } else if (customCalloutM) {
        const kvStr = customCalloutM[1] ?? "";
        const theme = kvStr.match(/theme=(\w+)/i)?.[1] ?? "blue";
        const emoji = kvStr.match(/emoji=(\S+)/i)?.[1] ?? "💡";
        const restFirst = customCalloutM[2]!.trim();
        const body = [...(restFirst ? [restFirst] : []), ...qLines.slice(1)].filter(Boolean);
        nodes.push({
          kind: "callout",
          theme,
          emoji,
          lines: body.length > 0 ? body : [" "],
        });
      } else {
        const clean = qLines.filter((l) => l.length > 0);
        if (clean.length > 0) {
          nodes.push({ kind: "quote", lines: clean });
        }
      }
      continue;
    }

    // 表格
    if (s.startsWith("|") && s.slice(1).includes("|")) {
      orderedSeq = 0;
      const tRows: string[][] = [];
      let rowIdx = 0;
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const parts = lines[i]!
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim().replace(/<br\s*\/?>/gi, "\n"));
        const isSep =
          rowIdx === 1 &&
          parts.some(Boolean) &&
          parts.every((c) => !c || /^:?-{2,}:?$/.test(c));
        i++;
        rowIdx++;
        if (isSep) continue;
        tRows.push(parts);
      }
      if (tRows.length > 0) {
        nodes.push({
          kind: "table",
          rows: tRows,
          columnWidths: pendingTableWidths,
          headerRow: true,
        });
        pendingTableWidths = undefined;
      }
      continue;
    }

    // 待办列表 - [ ] / - [x]
    const todoM = ln.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (todoM) {
      orderedSeq = 0;
      nodes.push({
        kind: "list",
        listType: "todo",
        done: todoM[1]!.toLowerCase() === "x",
        text: todoM[2]!.trim(),
      });
      i++;
      continue;
    }

    // 无序列表
    const bulletM = ln.match(/^\s*[-*]\s+(.+)$/);
    if (bulletM) {
      orderedSeq = 0;
      nodes.push({ kind: "list", listType: "bullet", text: bulletM[1]!.trim() });
      i++;
      continue;
    }

    // 有序列表
    const ordM = ln.match(/^\s*(\d+)\.\s+(.+)$/);
    if (ordM) {
      orderedSeq++;
      nodes.push({
        kind: "list",
        listType: "ordered",
        seq: orderedSeq === 1 ? ordM[1]! : "auto",
        text: ordM[2]!.trim(),
      });
      i++;
      continue;
    }

    // 居中浅灰图注行（如 *图 1-1：...*）
    if (s.startsWith("*图 ") && s.endsWith("*") && s.length > 4) {
      orderedSeq = 0;
      nodes.push({
        kind: "paragraph",
        text: s.slice(1, -1),
        align: "center",
        baseAttrs: { italic: true, textHighlight: "rgb(143,149,158)" },
      });
      i++;
      continue;
    }

    // 普通段落
    orderedSeq = 0;
    nodes.push({ kind: "paragraph", text: s });
    i++;
  }

  return nodes;
}

/** 将原生节点批量构造为单次 `user_change` 所需的 rootChildIds 与 extraChangeMap。 */
function compileBatchNodes(
  batch: Array<Exclude<NativeDocNode, { kind: "image" } | { kind: "file" }>>,
  uid: string,
  rootToken: string,
): { rootChildIds: string[]; extraChangeMap: Record<string, unknown> } {
  const rootChildIds: string[] = [];
  const cm: Record<string, unknown> = {};

  const makeTextObj = (
    parentId: string,
    tp: string,
    text: string,
    opts: { rich?: boolean; baseAttrs?: InlineAttrs; align?: string; folded?: boolean; extra?: Record<string, unknown> } = {},
  ) => {
    const obj: Record<string, unknown> = {
      parent_id: parentId,
      type: tp,
      children: [],
      comments: [],
      revisions: [],
      author: uid,
      text: buildRichTextField(text, uid, { rich: opts.rich, baseAttrs: opts.baseAttrs }),
      folded: Boolean(opts.folded),
      ...(opts.extra ?? {}),
    };
    if (opts.align) obj.align = opts.align;
    return obj;
  };

  for (const node of batch) {
    if (node.kind === "heading") {
      const bid = FeishuAPI.newBlockId();
      rootChildIds.push(bid);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: makeTextObj(rootToken, `heading${node.level}`, node.text, {
                  folded: node.folded,
                }),
              },
            },
          ],
        },
      };
    } else if (node.kind === "divider") {
      const bid = FeishuAPI.newBlockId();
      rootChildIds.push(bid);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  parent_id: rootToken,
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
      };
    } else if (node.kind === "paragraph") {
      const bid = FeishuAPI.newBlockId();
      rootChildIds.push(bid);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: makeTextObj(rootToken, "text", node.text, {
                  align: node.align,
                  baseAttrs: node.baseAttrs,
                }),
              },
            },
          ],
        },
      };
    } else if (node.kind === "list") {
      const bid = FeishuAPI.newBlockId();
      rootChildIds.push(bid);
      const extra: Record<string, unknown> = {};
      if (node.listType === "ordered" && node.seq) extra.seq = node.seq;
      if (node.listType === "todo") extra.done = Boolean(node.done);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: { oi: makeTextObj(rootToken, node.listType, node.text, { extra }) },
            },
          ],
        },
      };
    } else if (node.kind === "code") {
      const bid = FeishuAPI.newBlockId();
      rootChildIds.push(bid);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: makeTextObj(rootToken, "code", node.code, {
                  rich: false,
                  extra: {
                    language: node.language,
                    wrap: false,
                    caption: {
                      text: {
                        initialAttributedTexts: { text: { "0": "\n" }, attribs: { "0": "|1+1" } },
                        apool: { numToAttrib: {}, nextNum: 0 },
                      },
                      folded: false,
                    },
                  },
                }),
              },
            },
          ],
        },
      };
    } else if (node.kind === "quote") {
      if (node.lines.length === 1) {
        const bid = FeishuAPI.newBlockId();
        rootChildIds.push(bid);
        cm[bid] = {
          id: bid,
          version: 0,
          payload: { ops: [{ p: [], action: { oi: makeTextObj(rootToken, "quote", node.lines[0]!) } }] },
        };
      } else {
        const bid = FeishuAPI.newBlockId();
        const childIds = node.lines.map(() => FeishuAPI.newBlockId());
        rootChildIds.push(bid);
        cm[bid] = {
          id: bid,
          version: 0,
          payload: {
            ops: [
              {
                p: [],
                action: {
                  oi: {
                    parent_id: rootToken,
                    type: "quote_container",
                    children: childIds,
                    comments: [],
                    revisions: [],
                    author: uid,
                    folded: false,
                  },
                },
              },
            ],
          },
        };
        node.lines.forEach((line, idx) => {
          const cid = childIds[idx]!;
          cm[cid] = {
            id: cid,
            version: 0,
            payload: { ops: [{ p: [], action: { oi: makeTextObj(bid, "text", line) } }] },
          };
        });
      }
    } else if (node.kind === "callout") {
      const bid = FeishuAPI.newBlockId();
      const childIds = node.lines.map(() => FeishuAPI.newBlockId());
      const [bg, border] = FeishuAPI.CALLOUT_THEMES[node.theme] ?? FeishuAPI.CALLOUT_THEMES.blue!;
      const { emoji_id, emoji_value } = FeishuAPI.resolveCalloutEmoji(node.emoji);
      rootChildIds.push(bid);
      cm[bid] = {
        id: bid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  parent_id: rootToken,
                  type: "callout",
                  children: childIds,
                  comments: [],
                  revisions: [],
                  author: uid,
                  folded: false,
                  emoji_id,
                  emoji_value,
                  background_color: bg,
                  border_color: border,
                  text_color: "",
                  align: "left",
                },
              },
            },
          ],
        },
      };
      node.lines.forEach((line, idx) => {
        const cid = childIds[idx]!;
        cm[cid] = {
          id: cid,
          version: 0,
          payload: { ops: [{ p: [], action: { oi: makeTextObj(bid, "text", line) } }] },
        };
      });
    } else if (node.kind === "table") {
      const rows = node.rows.length;
      const cols = Math.max(...node.rows.map((r) => r.length));
      const tid = FeishuAPI.newBlockId();
      const rowsId = Array.from({ length: rows }, () => FeishuAPI.newTableAxisId("row"));
      const colsId = Array.from({ length: cols }, () => FeishuAPI.newTableAxisId("col"));
      const columnSet: Record<string, { column_width: number }> = {};
      if (node.columnWidths) {
        for (let c = 0; c < cols; c++) {
          const w = node.columnWidths[c];
          if (typeof w === "number" && w > 0) {
            columnSet[colsId[c]!] = { column_width: Math.round(w) };
          }
        }
      }
      const cellIds: string[] = [];
      const cellSet: Record<string, unknown> = {};

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const cid = FeishuAPI.newBlockId();
          const txId = FeishuAPI.newBlockId();
          cellIds.push(cid);
          cellSet[rowsId[r]! + colsId[c]!] = {
            block_id: cid,
            merge_info: { row_span: 1, col_span: 1 },
          };
          const cellObj: Record<string, unknown> = {
            parent_id: tid,
            type: "table_cell",
            children: [txId],
            comments: [],
            revisions: [],
            author: uid,
            folded: false,
          };
          if (node.headerRow && r === 0) {
            cellObj.background_color = "rgb(245,246,247)";
          }
          cm[cid] = { id: cid, version: 0, payload: { ops: [{ p: [], action: { oi: cellObj } }] } };
          cm[txId] = {
            id: txId,
            version: 0,
            payload: {
              ops: [
                {
                  p: [],
                  action: {
                    oi: makeTextObj(cid, "text", node.rows[r]?.[c] ?? "", {
                      baseAttrs: node.headerRow && r === 0 ? { bold: true } : undefined,
                    }),
                  },
                },
              ],
            },
          };
        }
      }

      rootChildIds.push(tid);
      cm[tid] = {
        id: tid,
        version: 0,
        payload: {
          ops: [
            {
              p: [],
              action: {
                oi: {
                  parent_id: rootToken,
                  type: "table",
                  children: cellIds,
                  comments: [],
                  revisions: [],
                  author: uid,
                  rows_id: rowsId,
                  columns_id: colsId,
                  cell_set: cellSet,
                  column_set: columnSet,
                  header_row: node.headerRow,
                  header_column: false,
                  folded: false,
                },
              },
            },
          ],
        },
      };
    }
  }

  return { rootChildIds, extraChangeMap: cm };
}

/** 将一份增强 Markdown 纯 HTTP 原生批量导入至目标飞书云文档（replace=true 时先清空旧正文）。 */
export async function importMarkdownToDoc(
  api: FeishuAPI,
  token: string,
  mdText: string,
  opts: { baseDir?: string; batchSize?: number; replace?: boolean } = {},
): Promise<Record<string, unknown>> {
  let clearedBlocks = 0;
  if (opts.replace) {
    const clr = await api.clearDocumentBlocks(token);
    clearedBlocks = clr.removed;
  }
  const nodes = parseMarkdownToNativeNodes(mdText, opts.baseDir ?? process.cwd());
  const batchLimit = opts.batchSize ?? 25;

  let commits = 0;
  let totalBlocks = 0;
  let imagesUploaded = 0;
  let filesUploaded = 0;

  let pendingBatch: Array<Exclude<NativeDocNode, { kind: "image" } | { kind: "file" }>> = [];
  let pendingWeight = 0;

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return;
    const toSend = pendingBatch;
    pendingBatch = [];
    pendingWeight = 0;
    const res = await api.appendRootBatch(token, (uid, rootToken) =>
      compileBatchNodes(toSend, uid, rootToken),
    );
    commits++;
    totalBlocks += res.added;
  };

  for (const node of nodes) {
    if (node.kind === "image") {
      await flushBatch();
      await api.addImageBlock(token, node.filePath, {
        align: "center",
        displayWidth: node.displayWidth,
      });
      imagesUploaded++;
      totalBlocks++;
      continue;
    }
    if (node.kind === "file") {
      await flushBatch();
      await api.addFileBlock(token, {
        filePath: node.filePath,
        name: node.name,
      });
      filesUploaded++;
      totalBlocks++;
      continue;
    }

    // 表格与超长代码块按体量折算权重，避免单次 commit 过大
    const weight =
      node.kind === "table"
        ? Math.max(4, node.rows.length * 2)
        : node.kind === "code" && node.code.length > 4000
          ? batchLimit
          : 1;

    if (pendingWeight + weight > batchLimit && pendingBatch.length > 0) {
      await flushBatch();
    }
    pendingBatch.push(node);
    pendingWeight += weight;
  }

  await flushBatch();
  return {
    token,
    url: `https://${api.host}/docx/${token}`,
    ...(opts.replace ? { cleared_blocks: clearedBlocks } : {}),
    nodes_parsed: nodes.length,
    blocks_created: totalBlocks,
    batch_commits: commits,
    images_uploaded: imagesUploaded,
    files_uploaded: filesUploaded,
  };
}
