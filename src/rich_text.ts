/** 飞书 Docx 行内富文本解析器：将 Markdown 行内语法编译为 easysync attribs 与 apool。 */

import { csHeader, len16, n36, nlMark } from "./changeset.ts";

export interface InlineAttrs {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inlineCode?: boolean;
  textHighlight?: string;
  textHighlightBackground?: string;
  link?: string;
}

export interface TextRun {
  text: string;
  attrs?: InlineAttrs;
}

export interface CompiledBlockText {
  initialAttributedTexts: {
    text: Record<string, string>;
    attribs: Record<string, string>;
  };
  apool: {
    numToAttrib: Record<string, [string, string]>;
    nextNum: number;
    attribToNum: Record<string, number>;
  };
}

const INLINE_TOKEN_RE = /(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\n]+\*)/g;

/** 递归解析单段 Markdown 行内语法（粗体、斜体、删除线、行内代码、链接）为扁平 TextRun 列表。 */
export function parseInlineMarkdown(input: string, baseAttrs: InlineAttrs = {}): TextRun[] {
  if (!input) return [];
  const runs: TextRun[] = [];
  let pos = 0;

  const pushRun = (text: string, attrs: InlineAttrs) => {
    if (!text) return;
    runs.push({ text, attrs: { ...attrs } });
  };

  for (const m of input.matchAll(INLINE_TOKEN_RE)) {
    const start = m.index ?? 0;
    if (start > pos) {
      pushRun(input.slice(pos, start), baseAttrs);
    }
    const tok = m[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      runs.push(...parseInlineMarkdown(tok.slice(2, -2), { ...baseAttrs, bold: true }));
    } else if (tok.startsWith("~~") && tok.endsWith("~~")) {
      runs.push(...parseInlineMarkdown(tok.slice(2, -2), { ...baseAttrs, strike: true }));
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      pushRun(tok.slice(1, -1), { ...baseAttrs, inlineCode: true });
    } else if (tok.startsWith("[")) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm && /^(https?:\/\/|mailto:|tel:)/i.test(lm[2]!)) {
        runs.push(
          ...parseInlineMarkdown(lm[1]!, {
            ...baseAttrs,
            link: encodeURIComponent(lm[2]!),
          }),
        );
      } else {
        pushRun(tok, baseAttrs);
      }
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      runs.push(...parseInlineMarkdown(tok.slice(1, -1), { ...baseAttrs, italic: true }));
    }
    pos = start + tok.length;
  }

  if (pos < input.length) {
    pushRun(input.slice(pos), baseAttrs);
  }
  return runs;
}

function attrsToPairs(attrs: InlineAttrs | undefined): Array<[string, string]> {
  if (!attrs) return [];
  const pairs: Array<[string, string]> = [];
  if (attrs.bold) pairs.push(["bold", "true"]);
  if (attrs.italic) pairs.push(["italic", "true"]);
  if (attrs.underline) pairs.push(["underline", "true"]);
  if (attrs.strike) pairs.push(["strikethrough", "true"]);
  if (attrs.inlineCode) pairs.push(["inlineCode", "true"]);
  if (attrs.textHighlight) pairs.push(["textHighlight", attrs.textHighlight]);
  if (attrs.textHighlightBackground) {
    pairs.push(["textHighlightBackground", attrs.textHighlightBackground]);
  }
  if (attrs.link) pairs.push(["link", attrs.link]);
  return pairs;
}

/**
 * 将 TextRun 列表编译为可直接写入飞书 `oi` 块对象的 `text` 字段结构（零额外 commit）。
 * 正确处理 UTF-16 长度与多行 `|N` 换行计数标记。
 */
export function compileBlockText(runs: TextRun[], authorUid: string): CompiledBlockText {
  const numToAttrib: Record<string, [string, string]> = {};
  const attribToNum: Record<string, number> = {};
  let nextNum = 0;

  const ensureAttr = (k: string, v: string): number => {
    const key = `${k},${v}`;
    const existing = attribToNum[key];
    if (existing !== undefined) return existing;
    const id = nextNum++;
    numToAttrib[String(id)] = [k, v];
    attribToNum[key] = id;
    return id;
  };

  const authorId = ensureAttr("author", authorUid);
  let fullText = "";
  let attribOps = "";

  for (const run of runs) {
    if (!run.text) continue;
    const ids = [authorId];
    for (const [k, v] of attrsToPairs(run.attrs)) {
      ids.push(ensureAttr(k, v));
    }
    // 按编号排序保持规范有序
    ids.sort((a, b) => a - b);
    const starPrefix = ids.map((id) => `*${n36(id)}`).join("");
    attribOps += `${starPrefix}${nlMark(run.text)}+${n36(len16(run.text))}`;
    fullText += run.text;
  }

  if (!fullText) {
    return {
      initialAttributedTexts: { text: { "0": "" }, attribs: { "0": "" } },
      apool: { numToAttrib: {}, nextNum: 0, attribToNum: {} },
    };
  }

  return {
    initialAttributedTexts: {
      text: { "0": fullText },
      attribs: { "0": attribOps },
    },
    apool: { numToAttrib, nextNum, attribToNum },
  };
}

/**
 * 生成用新富文本替换旧文本的 easysync changeset + apool（供编辑已有块使用）。
 */
export function compileRichReplace(
  oldText: string,
  runs: TextRun[],
  authorUid: string,
): { changeset: string; apool: CompiledBlockText["apool"] } {
  const compiled = compileBlockText(runs, authorUid);
  const newText = compiled.initialAttributedTexts.text["0"] ?? "";
  const insertOps = compiled.initialAttributedTexts.attribs["0"] ?? "";
  const oldLen = len16(oldText);
  const newLen = len16(newText);

  if (oldLen === 0 && newLen === 0) {
    return { changeset: "Z:0>0$", apool: compiled.apool };
  }

  const delOp = oldLen > 0 ? `${nlMark(oldText)}-${n36(oldLen)}` : "";
  const cs = `${csHeader(oldLen, newLen)}${delOp}${insertOps}$${newText}`;
  return { changeset: cs, apool: compiled.apool };
}

/** 快捷将纯文本或 Markdown 行内语法编译为块内 `text` 字段对象。 */
export function buildRichTextField(
  text: string,
  authorUid: string,
  opts: { rich?: boolean; baseAttrs?: InlineAttrs } = {},
): CompiledBlockText {
  if (!text) {
    return compileBlockText([], authorUid);
  }
  const runs: TextRun[] =
    opts.rich === false
      ? [{ text, attrs: opts.baseAttrs }]
      : parseInlineMarkdown(text, opts.baseAttrs);
  return compileBlockText(runs, authorUid);
}
