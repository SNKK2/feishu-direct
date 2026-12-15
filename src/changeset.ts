/** 飞书 easysync changeset、base36 编码、Adler-32 与 URL token 工具集。 */

/** 飞书 easysync 使用小写 base36 表示非负整数长度。 */
export function n36(n: number): string {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`n36 仅接受非负整数，收到: ${n}`);
  }
  return n.toString(36);
}

/** 飞书 changeset 长度按 JS UTF-16 code unit 计（emoji 占 2），与 JS 字符串长度一致。 */
export function len16(text: string): number {
  return text.length;
}

/** 计算文本中换行符个数，返回 easysync 换行计数标记 `|N`（无换行返回空串）。 */
export function nlMark(text: string): string {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count > 0 ? `|${n36(count)}` : "";
}

/** 生成 changeset 头：Z:<oldLen><|><delta>，`>` 表示增长/不变，`<` 表示缩短。 */
export function csHeader(oldLen: number, newLen: number): string {
  const delta = newLen - oldLen;
  return `Z:${n36(oldLen)}${delta >= 0 ? ">" : "<"}${n36(Math.abs(delta))}`;
}

/**
 * 在块内 pos 处插入文本。
 * oldInput 建议传入完整旧文本（以便准确生成跨行保留标记 `|N`），也兼容仅传入旧长度。
 */
export function csInsert(
  oldInput: string | number,
  pos: number,
  text: string,
  attrOps = "*0",
): string {
  const oldLen = typeof oldInput === "string" ? len16(oldInput) : oldInput;
  if (!Number.isInteger(oldLen) || oldLen < 0) {
    throw new RangeError(`非法旧文本长度: ${oldLen}`);
  }
  if (!Number.isInteger(pos) || pos < 0 || pos > oldLen) {
    throw new RangeError(`插入位置越界: pos=${pos}, oldLen=${oldLen}`);
  }
  const addLen = len16(text);
  if (addLen === 0) {
    return `${csHeader(oldLen, oldLen)}$`;
  }

  let ops = "";
  if (pos > 0) {
    const prefixNl = typeof oldInput === "string" ? nlMark(oldInput.slice(0, pos)) : "";
    ops += `${prefixNl}=${n36(pos)}`;
  }
  ops += `${attrOps}${nlMark(text)}+${n36(addLen)}`;
  const restLen = oldLen - pos;
  if (restLen > 0) {
    const suffixNl = typeof oldInput === "string" ? nlMark(oldInput.slice(pos)) : "";
    ops += `${suffixNl}=${n36(restLen)}`;
  }
  return `${csHeader(oldLen, oldLen + addLen)}${ops}$${text}`;
}

/** 在块末尾追加文本。 */
export function csAppend(oldInput: string | number, text: string, attrOps = "*0"): string {
  const oldLen = typeof oldInput === "string" ? len16(oldInput) : oldInput;
  return csInsert(oldInput, oldLen, text, attrOps);
}

/** 整块替换文本（自动避开空旧文本生成 `-0`、空新文本生成 `+0`，并保留多行 `|N` 标记）。 */
export function csReplace(oldInput: string | number, text: string, attrOps = "*0"): string {
  const oldLen = typeof oldInput === "string" ? len16(oldInput) : oldInput;
  if (!Number.isInteger(oldLen) || oldLen < 0) {
    throw new RangeError(`非法旧文本长度: ${oldLen}`);
  }
  const newLen = len16(text);
  if (oldLen === 0 && newLen === 0) {
    return "Z:0>0$";
  }

  let ops = "";
  if (oldLen > 0) {
    const oldNl = typeof oldInput === "string" ? nlMark(oldInput) : "";
    ops += `${oldNl}-${n36(oldLen)}`;
  }
  if (newLen > 0) {
    ops += `${attrOps}${nlMark(text)}+${n36(newLen)}`;
  }
  return `${csHeader(oldLen, newLen)}${ops}$${text}`;
}

/** 给整块文本应用新属性集（删除原文并以指定 `*M` 属性重插，delta 严格为 0 且支持多行）。 */
export function csRewriteWithAttribs(text: string, attrSets: string[]): string {
  if (text.length === 0) {
    return "Z:0>0$";
  }
  return csReplace(text, text, attrSets.join(""));
}

/** RFC 1950 标准无符号 32 位 Adler-32 校验和（用于飞书分片上传 checksum）。 */
export function adler32(data: Uint8Array): number {
  const MOD_ADLER = 65521;
  const NMAX = 5552;
  let a = 1;
  let b = 0;
  let i = 0;
  const len = data.length;

  while (i < len) {
    const chunkEnd = Math.min(i + NMAX, len);
    for (; i < chunkEnd; i++) {
      a += data[i]!;
      b += a;
    }
    a %= MOD_ADLER;
    b %= MOD_ADLER;
  }
  return ((b << 16) | a) >>> 0;
}

const TOKEN_SEGMENTS = [
  "/docx/",
  "/doc/",
  "/wiki/",
  "/sheets/",
  "/base/",
  "/app/",
  "/drive/folder/",
  "/file/",
  "/mindnotes/",
  "/slides/",
];

/** 从飞书文档/多维表/文件夹/文件 URL 或裸 token 中提取对象 token。 */
export function parseToken(urlOrToken: string): string {
  let s = (urlOrToken || "").trim();
  for (const seg of TOKEN_SEGMENTS) {
    const idx = s.indexOf(seg);
    if (idx !== -1) {
      s = s.slice(idx + seg.length);
      break;
    }
  }
  const qIdx = s.indexOf("?");
  if (qIdx !== -1) s = s.slice(0, qIdx);
  const hIdx = s.indexOf("#");
  if (hIdx !== -1) s = s.slice(0, hIdx);
  return s.replace(/^\/+|\/+$/g, "");
}

/** 从飞书多维表 URL（支持 /base/<tok>?table=tbl...&view=vew... 与 /app/<tok>）提取 token 及可选 tableId/viewId。 */
export function parseBaseUrlRef(urlOrToken: string): {
  token: string;
  tableId?: string;
  viewId?: string;
} {
  const raw = (urlOrToken || "").trim();
  const token = parseToken(raw);
  let tableId: string | undefined;
  let viewId: string | undefined;
  const qIdx = raw.indexOf("?");
  if (qIdx !== -1) {
    const hashIdx = raw.indexOf("#", qIdx);
    const qs = raw.slice(qIdx + 1, hashIdx === -1 ? undefined : hashIdx);
    const sp = new URLSearchParams(qs);
    const t = sp.get("table")?.trim();
    const v = sp.get("view")?.trim();
    if (t) tableId = t;
    if (v) viewId = v;
  }
  return { token, tableId, viewId };
}

/** 规范化飞书租户域名（去除协议头与路径）。 */
export function normalizeHost(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]!
    .trim();
}
