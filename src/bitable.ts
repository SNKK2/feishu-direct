/**
 * 飞书多维表格（Bitable / Base）纯 HTTP 客户端、字段编解码器与 CSV/Markdown 导出导入工具。
 *
 * 核心协议（零开放平台 AppID，复用 FeishuAPI 登录态）：
 *   - 发现列表：GET /space/api/explorer/v3/my_space/obj/?obj_type=8 + /space/api/search/refine_search/?obj_types=8
 *   - 读取结构与记录：GET /space/api/v1/bitable/<token>/clientvars?needBase=true[&tableId=<tid>]
 *   - 超大表分页记录：GET /space/api/v1/bitable/<token>/records?tableId=&viewId=&offset=&limit=&tableRev=
 *   - 纯 HTTP 写入：POST /space/api/rce/messages?member_id=<uid>（USER_CHANGES + gzip/base64 operations）
 *   - 创建/重命名/删除多维表：/space/api/explorer/v2/create/object/(type=8)、/space/api/bitable/update_meta/、/space/api/explorer/v2/remove/object/(obj_type=8)
 */

import { randomBytes, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { FeishuAPI } from "./api_client.ts";
import { parseBaseUrlRef } from "./changeset.ts";
import { CliError } from "./output.ts";

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 按飞书服务端强校验长度生成多维表各类 ID：fld/vew/opt=10位，rec=14位，tbl=16位。 */
export function genBitableId(prefix: "fld" | "vew" | "opt" | "tbl" | "rec"): string {
  const bodyLen = prefix === "tbl" ? 13 : prefix === "rec" ? 11 : 7;
  const bytes = randomBytes(bodyLen);
  let out = prefix;
  for (let i = 0; i < bodyLen; i++) {
    out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return out;
}

/** 飞书 base36 rank 递增计算（保持定长前导零填充）。 */
export function nextRankString(curRank: string, step = 1_048_576): string {
  const base = (curRank || "i00000000").trim();
  const parsed = Number.parseInt(base, 36);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return "i00000000";
  }
  return (parsed + step).toString(36).padStart(base.length, "0");
}

/** 解码 clientvars / records 中的明文或 gzip+base64 JSON 字段。 */
export function decodeMaybeGzipJson<T = Record<string, any>>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") return raw as T;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as T;
  }
  const unzipped = gunzipSync(Buffer.from(trimmed, "base64")).toString("utf-8");
  return JSON.parse(unzipped) as T;
}

/** 编码 USER_CHANGES operations 数组为 gzip/base64 字符串。 */
export function encodeGzipBase64Json(obj: unknown): string {
  return gzipSync(Buffer.from(JSON.stringify(obj), "utf-8")).toString("base64");
}

/** 飞书多维表字段类型号到标准名称与 UI 类型映射。 */
export const BITABLE_FIELD_TYPE_NAMES: Record<number, { name: string; uiType: string; readOnly?: boolean }> = {
  1: { name: "text", uiType: "Text" },
  2: { name: "number", uiType: "Number" },
  3: { name: "single_select", uiType: "SingleSelect" },
  4: { name: "multi_select", uiType: "MultiSelect" },
  5: { name: "datetime", uiType: "DateTime" },
  7: { name: "checkbox", uiType: "Checkbox" },
  11: { name: "user", uiType: "User" },
  13: { name: "phone", uiType: "Phone" },
  15: { name: "url", uiType: "Url" },
  17: { name: "attachment", uiType: "Attachment" },
  18: { name: "single_link", uiType: "SingleLink" },
  19: { name: "lookup", uiType: "Lookup", readOnly: true },
  20: { name: "formula", uiType: "Formula", readOnly: true },
  21: { name: "duplex_link", uiType: "DuplexLink" },
  22: { name: "location", uiType: "Location" },
  23: { name: "group_chat", uiType: "GroupChat" },
  1001: { name: "created_time", uiType: "CreatedTime", readOnly: true },
  1002: { name: "modified_time", uiType: "ModifiedTime", readOnly: true },
  1003: { name: "created_user", uiType: "CreatedUser", readOnly: true },
  1004: { name: "modified_user", uiType: "ModifiedUser", readOnly: true },
  1005: { name: "auto_number", uiType: "AutoNumber", readOnly: true },
};

const FIELD_TYPE_ALIASES: Record<string, number> = {
  "1": 1,
  text: 1,
  string: 1,
  str: 1,
  "2": 2,
  number: 2,
  num: 2,
  int: 2,
  float: 2,
  "3": 3,
  select: 3,
  single: 3,
  singleselect: 3,
  single_select: 3,
  "4": 4,
  multi: 4,
  multiselect: 4,
  multi_select: 4,
  tags: 4,
  "5": 5,
  date: 5,
  datetime: 5,
  time: 5,
  "7": 7,
  checkbox: 7,
  check: 7,
  bool: 7,
  boolean: 7,
  "11": 11,
  user: 11,
  person: 11,
  "13": 13,
  phone: 13,
  tel: 13,
  "15": 15,
  url: 15,
  link: 15,
  "17": 17,
  attachment: 17,
  file: 17,
};

/** 将用户输入的字段类型别名解析为飞书字段类型号与 fieldUIType。 */
export function resolveBitableFieldType(raw: string | number): {
  type: number;
  uiType: string;
  name: string;
} {
  const key = String(raw ?? "text").trim().toLowerCase().replace(/-/g, "_");
  const num = FIELD_TYPE_ALIASES[key];
  if (!num || !(num in BITABLE_FIELD_TYPE_NAMES)) {
    throw new CliError(
      `不支持的字段类型: ${raw}。可选: text | number | single_select | multi_select | datetime | checkbox | user | phone | url | attachment`,
      { errType: "usage" },
    );
  }
  const meta = BITABLE_FIELD_TYPE_NAMES[num]!;
  return { type: num, uiType: meta.uiType, name: meta.name };
}

export interface BitableOption {
  id: string;
  name: string;
  color?: number;
}

export interface BitableFieldMeta {
  id: string;
  name: string;
  type: number;
  type_name: string;
  ui_type: string;
  is_primary: boolean;
  read_only: boolean;
  options?: BitableOption[];
  property?: Record<string, any>;
}

export interface BitableViewMeta {
  id: string;
  name: string;
  type: number;
  fields: string[];
  records: string[];
}

export interface BitableTableSnapshot {
  id: string;
  rev: number;
  recordsNum: number;
  nextRank: string;
  rankStep: number;
  rankMap: Record<string, string>;
  fields: BitableFieldMeta[];
  fieldById: Map<string, BitableFieldMeta>;
  views: BitableViewMeta[];
  viewById: Map<string, BitableViewMeta>;
  recordMap: Record<string, Record<string, { value: unknown; modifiedTime?: number; modifiedUser?: string }>>;
  userMap: Record<string, any>;
  primaryKey: string;
}

export interface BitableBaseSnapshot {
  token: string;
  name: string;
  rev: number;
  blocks: string[];
  blockInfos: Record<string, { id?: string; name?: string; blockToken?: string; blockType?: number }>;
  rankStep: number;
}

/** 毫秒/秒级时间戳格式化为可读日期（Asia/Shanghai 友好：本地时间 YYYY-MM-DD[ HH:mm:ss]）。 */
function formatTimestamp(ts: number): string {
  const ms = Math.abs(ts) < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hh = d.getHours();
  const mm = d.getMinutes();
  const ss = d.getSeconds();
  if (hh === 0 && mm === 0 && ss === 0) {
    return datePart;
  }
  return `${datePart} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

/** 将文本段数组（Text/Formula/Url）拼接为易读纯文本。 */
function flattenTextSegments(segs: unknown[]): string {
  return segs
    .map((seg) => {
      if (typeof seg === "string") return seg;
      if (!seg || typeof seg !== "object") return String(seg ?? "");
      const s = seg as Record<string, any>;
      if (s.type === "url") return s.text || s.link || "";
      if (s.type === "mention") return s.text || s.name || s.token || "";
      return String(s.text ?? s.value ?? "");
    })
    .join("");
}

/** 将飞书原始单元格值解码为可读值（自动翻译单选/多选 opt、日期、文本段、人员、超链接等）。 */
export function decodeCellValue(
  field: BitableFieldMeta,
  rawValue: unknown,
  usersMap: Record<string, any> = {},
): unknown {
  if (rawValue === null || rawValue === undefined) return null;

  const optName = (optId: string): string => {
    const found = field.options?.find((o) => o.id === optId);
    return found ? found.name : optId;
  };

  switch (field.type) {
    case 1: // Text
      if (Array.isArray(rawValue)) return flattenTextSegments(rawValue);
      return String(rawValue);

    case 2: // Number
      return typeof rawValue === "number" ? rawValue : Number(rawValue);

    case 3: // SingleSelect
      return typeof rawValue === "string" ? optName(rawValue) : rawValue;

    case 4: // MultiSelect
      if (Array.isArray(rawValue)) return rawValue.map((x) => optName(String(x)));
      return rawValue;

    case 5: // DateTime
    case 1001: // CreatedTime
    case 1002: // ModifiedTime
      if (typeof rawValue === "number") return formatTimestamp(rawValue);
      return rawValue;

    case 7: // Checkbox
      return Boolean(rawValue);

    case 11: // User
    case 1003: // CreatedUser
    case 1004: // ModifiedUser
    {
      const list = Array.isArray(rawValue)
        ? rawValue
        : Array.isArray((rawValue as any)?.users)
          ? (rawValue as any).users
          : typeof rawValue === "string"
            ? [{ userId: rawValue }]
            : [];
      return list.map((u: any) => {
        if (typeof u === "string") {
          const info = usersMap[u];
          return info?.name || info?.cn_name || u;
        }
        const uid = String(u.userId ?? u.id ?? "");
        const info = usersMap[uid];
        return u.name || info?.name || info?.cn_name || u.enName || uid;
      });
    }

    case 13: // Phone
      return String(rawValue);

    case 15: // Url
      if (Array.isArray(rawValue)) {
        const urls = rawValue
          .filter((x) => x && typeof x === "object")
          .map((x: any) => ({ text: String(x.text ?? x.link ?? ""), link: String(x.link ?? "") }));
        if (urls.length === 1) return urls[0];
        return urls;
      }
      return rawValue;

    case 17: // Attachment
      if (Array.isArray(rawValue)) {
        return rawValue.map((a: any) => ({
          name: String(a.name ?? ""),
          file_token: String(a.attachmentToken ?? a.file_token ?? a.token ?? ""),
          size: Number(a.size ?? 0),
        }));
      }
      return rawValue;

    case 18: // SingleLink
    case 21: // DuplexLink
      if (Array.isArray(rawValue)) return rawValue;
      if (rawValue && typeof rawValue === "object" && Array.isArray((rawValue as any).recordIds)) {
        return (rawValue as any).recordIds;
      }
      return rawValue;

    case 19: // Lookup
    case 20: // Formula
      if (rawValue && typeof rawValue === "object" && "value" in (rawValue as any)) {
        const inner = (rawValue as any).value;
        if (Array.isArray(inner) && inner.every((x) => x && typeof x === "object" && "text" in x)) {
          return flattenTextSegments(inner);
        }
        return inner;
      }
      if (Array.isArray(rawValue) && rawValue.every((x) => x && typeof x === "object" && "text" in x)) {
        return flattenTextSegments(rawValue);
      }
      return rawValue;

    default:
      if (Array.isArray(rawValue) && rawValue.every((x) => x && typeof x === "object" && "text" in x)) {
        return flattenTextSegments(rawValue);
      }
      return rawValue;
  }
}

/** 将用户输入的易读值编码为飞书 Bitable `cellData[fldId]` 格式 `{ type, value }`。 */
export function encodeCellValue(
  field: BitableFieldMeta,
  input: unknown,
): { type: number; value: unknown } {
  if (field.read_only) {
    throw new CliError(`字段「${field.name}」(${field.type_name}) 为只读计算/系统字段，不能写入`, {
      errType: "usage",
    });
  }
  if (input === null || input === undefined) {
    return { type: field.type, value: null };
  }
  if (typeof input === "string" && input === "" && field.type !== 1) {
    return { type: field.type, value: null };
  }

  const resolveOptionId = (tokenOrName: string): string => {
    const clean = tokenOrName.trim();
    const opts = field.options ?? [];
    const byId = opts.find((o) => o.id === clean);
    if (byId) return byId.id;
    const byName = opts.find((o) => o.name === clean);
    if (byName) return byName.id;
    if (clean.startsWith("opt") && clean.length === 10) return clean;
    const avail = opts.map((o) => o.name).join(" / ") || "(当前无预设选项)";
    throw new CliError(`字段「${field.name}」中未找到选项「${clean}」，可用选项: ${avail}`, {
      errType: "usage",
    });
  };

  switch (field.type) {
    case 1: {
      // Text
      if (Array.isArray(input) && input.every((x) => x && typeof x === "object" && "type" in x)) {
        return { type: 1, value: input };
      }
      const text = String(input);
      return { type: 1, value: text ? [{ type: "text", text }] : null };
    }

    case 2: {
      // Number
      const num = typeof input === "number" ? input : Number(String(input).trim());
      if (!Number.isFinite(num)) {
        throw new CliError(`字段「${field.name}」需要数字，收到: ${String(input)}`, { errType: "usage" });
      }
      return { type: 2, value: num };
    }

    case 3: {
      // SingleSelect
      const s = String(input).trim();
      return { type: 3, value: s ? resolveOptionId(s) : null };
    }

    case 4: {
      // MultiSelect
      const rawItems = Array.isArray(input)
        ? input.map((x) => String(x).trim()).filter(Boolean)
        : String(input)
            .split(/[,，]/)
            .map((x) => x.trim())
            .filter(Boolean);
      return { type: 4, value: rawItems.length > 0 ? rawItems.map(resolveOptionId) : null };
    }

    case 5: {
      // DateTime（飞书要求毫秒时间戳）
      if (typeof input === "number") {
        const ms = Math.abs(input) < 1e12 ? input * 1000 : input;
        return { type: 5, value: Math.round(ms) };
      }
      const s = String(input).trim();
      if (/^\d{10,13}$/.test(s)) {
        const n = Number(s);
        return { type: 5, value: s.length <= 10 ? n * 1000 : n };
      }
      // 兼容 YYYY-MM-DD / YYYY/MM/DD（按本地时区零点构造，与 formatTimestamp 严格对称）
      const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
      if (dateOnly) {
        const dt = new Date(
          Number(dateOnly[1]),
          Number(dateOnly[2]) - 1,
          Number(dateOnly[3]),
          0,
          0,
          0,
          0,
        );
        return { type: 5, value: dt.getTime() };
      }
      const ms = Date.parse(s.replace(/\//g, "-"));
      if (Number.isNaN(ms)) {
        throw new CliError(`字段「${field.name}」日期格式无效: ${s}（示例: 2026-12-20 或毫秒时间戳）`, {
          errType: "usage",
        });
      }
      return { type: 5, value: ms };
    }

    case 7: {
      // Checkbox
      if (typeof input === "boolean") return { type: 7, value: input };
      const low = String(input).trim().toLowerCase();
      if (["true", "1", "yes", "on", "是", "✓", "√"].includes(low)) return { type: 7, value: true };
      if (["false", "0", "no", "off", "否", ""].includes(low)) return { type: 7, value: false };
      throw new CliError(`字段「${field.name}」需要布尔值（true/false），收到: ${String(input)}`, {
        errType: "usage",
      });
    }

    case 13: // Phone
      return { type: 13, value: String(input).trim() || null };

    case 15: {
      // Url
      if (Array.isArray(input)) return { type: 15, value: input };
      if (typeof input === "object" && input !== null) {
        const o = input as { text?: string; link?: string; url?: string };
        const link = String(o.link ?? o.url ?? "").trim();
        const text = String(o.text ?? link).trim();
        if (!link) return { type: 15, value: null };
        return { type: 15, value: [{ type: "url", text, link }] };
      }
      const s = String(input).trim();
      if (!s) return { type: 15, value: null };
      // 支持 Markdown 风格 "[标题](https://...)" 或纯 URL
      const mdMatch = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(s);
      if (mdMatch) {
        return { type: 15, value: [{ type: "url", text: mdMatch[1]!, link: mdMatch[2]! }] };
      }
      return { type: 15, value: [{ type: "url", text: s, link: s }] };
    }

    case 18:
    case 21: {
      // SingleLink / DuplexLink
      const ids = Array.isArray(input)
        ? input.map((x) => String(x).trim()).filter(Boolean)
        : String(input)
            .split(/[,，]/)
            .map((x) => x.trim())
            .filter(Boolean);
      return { type: field.type, value: ids.length > 0 ? ids : null };
    }

    default:
      return { type: field.type, value: input };
  }
}

// ---------------- CSV / Markdown 零依赖解析与格式化 ----------------

/** 将单元格解码值转为纯文本表示（用于 CSV/Markdown 导出与筛选匹配）。 */
export function stringifyCellValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (item && typeof item === "object") {
          const o = item as Record<string, any>;
          if (o.link) return o.text && o.text !== o.link ? `${o.text} (${o.link})` : String(o.link);
          if (o.name) return String(o.name);
          return JSON.stringify(o);
        }
        return String(item ?? "");
      })
      .join(", ");
  }
  if (typeof val === "object") {
    const o = val as Record<string, any>;
    if (o.link) return o.text && o.text !== o.link ? `${o.text} (${o.link})` : String(o.link);
    return JSON.stringify(o);
  }
  return String(val);
}

/** RFC 4180 标准 CSV 解析器（支持引号包裹、"" 转义、单元格内换行与 UTF-8 BOM）。 */
export function parseCsv(rawText: string): Array<Record<string, string>> {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmptyRows = rows.filter((r) => r.some((cell) => cell.trim() !== ""));
  if (nonEmptyRows.length < 2) return [];

  const headers = nonEmptyRows[0]!.map((h) => h.trim());
  const out: Array<Record<string, string>> = [];
  for (let r = 1; r < nonEmptyRows.length; r++) {
    const cells = nonEmptyRows[r]!;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      obj[h] = cells[c] ?? "";
    }
    out.push(obj);
  }
  return out;
}

function escapeCsvCell(text: string): string {
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 格式化记录集为标准 CSV（首列为 record_id，其余按表字段顺序）。 */
export function formatRecordsAsCsv(
  columns: string[],
  records: Array<{ record_id: string; fields: Record<string, unknown> }>,
): string {
  const headers = ["record_id", ...columns];
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const rec of records) {
    const row = [rec.record_id, ...columns.map((c) => stringifyCellValue(rec.fields[c]))];
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

/** 格式化记录集为 Markdown 表格。 */
export function formatRecordsAsMarkdown(
  columns: string[],
  records: Array<{ record_id: string; fields: Record<string, unknown> }>,
): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
  const headers = ["record_id", ...columns];
  const lines = [
    `| ${headers.map(esc).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const rec of records) {
    const vals = [rec.record_id, ...columns.map((c) => stringifyCellValue(rec.fields[c]))];
    lines.push(`| ${vals.map(esc).join(" | ")} |`);
  }
  return lines.join("\n");
}

/** 解析轻量筛选表达式：`字段名=值`（精确匹配）、`字段名!=值` 或 `字段名~关键词`（包含匹配）。 */
export function parseRecordFilter(expr: string): {
  field: string;
  op: "=" | "!=" | "~";
  value: string;
} {
  const trimmed = expr.trim();
  const m = /^([^=!~]+?)\s*(!=|=|~)\s*(.*)$/.exec(trimmed);
  if (!m) {
    throw new CliError(`筛选表达式格式错误: ${expr}（支持 "字段=值"、"字段!=值" 或 "字段~关键词"）`, {
      errType: "usage",
    });
  }
  return {
    field: m[1]!.trim(),
    op: m[2] as "=" | "!=" | "~",
    value: m[3]!.trim(),
  };
}

// ---------------- BitableClient 高层封装 ----------------

export class BitableClient {
  private readonly api: FeishuAPI;

  constructor(api: FeishuAPI) {
    this.api = api;
  }

  private referer(token: string): string {
    return `https://${this.api.host}/base/${token}`;
  }

  /** 列出当前账号名下与共享可见的多维表（obj_type=8）。 */
  async listBases(scope: "mine" | "shared" | "all" = "all"): Promise<{
    scope: string;
    counts: { mine: number; shared: number; total: number };
    bases: Array<{
      token: string;
      name: string;
      kind: "base" | "app";
      owner_id: string;
      owner: string;
      is_mine: boolean;
      is_external: boolean;
      url: string;
      edit_time: number;
    }>;
  }> {
    const me = await this.api.whoami();
    const myId = String(me.id ?? "");
    const myName = String(me.cn_name || me.name || "");

    const map = new Map<
      string,
      {
        token: string;
        name: string;
        kind: "base" | "app";
        owner_id: string;
        owner: string;
        is_mine: boolean;
        is_external: boolean;
        url: string;
        edit_time: number;
      }
    >();

    // 1. 拉取个人空间全部 type=8 多维表
    if (scope === "mine" || scope === "all") {
      let label = "";
      for (let page = 0; page < 20; page++) {
        const qs = label ? `&last_label=${encodeURIComponent(label)}` : "";
        const res = await this.api.get(
          `/space/api/explorer/v3/my_space/obj/?asc=0&rank=3&thumbnail_mode=0&length=200&obj_type=8${qs}`,
        );
        if (res.code !== 0) {
          throw new CliError(`拉取我的多维表失败: code=${res.code} msg=${res.msg ?? ""}`, {
            errType: "feishu_api",
          });
        }
        const d = (res.data ?? {}) as {
          has_more?: boolean;
          last_label?: string;
          entities?: { nodes?: Record<string, any> };
        };
        for (const n of Object.values(d.entities?.nodes ?? {})) {
          if (Number(n.type) !== 8) continue;
          const tok = String(n.obj_token || n.token || "");
          if (!tok) continue;
          const url = String(n.url || `https://${this.api.host}/base/${tok}`);
          const isApp = url.includes("/app/") || Number(n.extra?.base_biz_type) === 1;
          map.set(tok, {
            token: tok,
            name: String(n.name || "(未命名)"),
            kind: isApp ? "app" : "base",
            owner_id: String(n.owner_id || myId),
            owner: String(n.owner_id || myId) === myId ? myName : "",
            is_mine: true,
            is_external: Boolean(n.extra?.is_external),
            url,
            edit_time: Number(n.edit_time ?? 0),
          });
        }
        if (!d.has_more || !d.last_label) break;
        label = d.last_label;
      }
    }

    // 2. 拉取跨空间/共享可见多维表（refine_search）
    if (scope === "shared" || scope === "all") {
      for (let offset = 0; offset < 300; offset += 50) {
        const res = await this.api.get(
          `/space/api/search/refine_search/?query=&count=50&offset=${offset}&obj_types=8`,
        );
        if (res.code !== 0) break;
        const d = (res.data ?? {}) as {
          has_more?: boolean;
          tokens?: string[];
          entities?: { objs?: Record<string, any>; users?: Record<string, any> };
        };
        const objs = d.entities?.objs ?? {};
        const users = d.entities?.users ?? {};
        for (const tok of d.tokens ?? []) {
          const o = objs[tok];
          if (!o || Number(o.type) !== 8) continue;
          const ownerId = String(o.owner_id ?? "");
          const owner = String(users[ownerId]?.cn_name || users[ownerId]?.name || ownerId);
          const isMine = ownerId === myId || map.has(tok);
          const url = String(o.url || `https://${this.api.host}/base/${tok}`);
          const isApp = url.includes("/app/");
          if (map.has(tok)) {
            const existing = map.get(tok)!;
            if (!existing.owner && owner) existing.owner = owner;
            continue;
          }
          if (scope === "shared" && isMine) continue;
          map.set(tok, {
            token: tok,
            name: String(o.title || "(未命名)"),
            kind: isApp ? "app" : "base",
            owner_id: ownerId,
            owner,
            is_mine: isMine,
            is_external: Boolean(o.is_external),
            url,
            edit_time: Number(o.edit_time ?? 0),
          });
        }
        if (!d.has_more) break;
      }
    }

    const list = [...map.values()].sort((a, b) => b.edit_time - a.edit_time);
    const mineCount = list.filter((x) => x.is_mine).length;
    const sharedCount = list.length - mineCount;
    return {
      scope,
      counts: { mine: mineCount, shared: sharedCount, total: list.length },
      bases: list,
    };
  }

  /** 新建空白多维表（type=8），可选自动重命名。 */
  async createBase(opts: { title?: string; parentToken?: string } = {}): Promise<Record<string, unknown>> {
    const parent = opts.parentToken ? parseBaseUrlRef(opts.parentToken).token : "";
    const res = await this.api.postForm("/space/api/explorer/v2/create/object/", {
      type: "8",
      parent_token: parent,
    });
    if (res.code !== 0) {
      throw new CliError(`新建多维表失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { res },
      });
    }
    const nodes = Object.values(
      ((res.data as { entities?: { nodes?: Record<string, any> } } | undefined)?.entities?.nodes) ?? {},
    );
    const first = nodes[0];
    const token = String(first?.obj_token ?? "");
    if (!token) {
      throw new CliError("新建多维表响应缺少 obj_token", { errType: "feishu_api", details: { res } });
    }
    const out: Record<string, unknown> = {
      created: true,
      node_token: String(first?.token ?? ""),
      obj_token: token,
      url: `https://${this.api.host}/base/${token}`,
    };
    if (opts.title?.trim()) {
      out.rename = await this.renameBase(token, opts.title.trim());
    }
    return out;
  }

  /** 重命名多维表（POST /space/api/bitable/update_meta/）。 */
  async renameBase(urlOrToken: string, title: string): Promise<Record<string, unknown>> {
    const { token } = parseBaseUrlRef(urlOrToken);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new CliError("新名称不能为空", { errType: "usage" });
    }
    const res = await this.api.postForm(
      "/space/api/bitable/update_meta/",
      { token, title: cleanTitle },
      this.referer(token),
    );
    if (res.code !== 0) {
      throw new CliError(`重命名多维表失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { res },
      });
    }
    return { token, title: cleanTitle, code: res.code, msg: res.msg ?? "" };
  }

  /** 删除多维表（移入回收站，obj_type=8）。 */
  async deleteBase(urlOrToken: string): Promise<Record<string, unknown>> {
    const { token } = parseBaseUrlRef(urlOrToken);
    const res = await this.api.postForm("/space/api/explorer/v2/remove/object/", {
      obj_token: token,
      obj_type: "8",
      apply: "1",
    });
    if (res.code !== 0) {
      throw new CliError(`删除多维表失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { res },
      });
    }
    return { removed: true, token, code: res.code, msg: res.msg ?? "" };
  }

  /** 拉取并解码多维表 clientvars（同时支持切换指定 tableId / viewId）。 */
  async fetchClientVars(
    token: string,
    opts: { needBase?: boolean; tableId?: string; viewId?: string } = {},
  ): Promise<{ base: BitableBaseSnapshot | null; table: BitableTableSnapshot | null; raw: Record<string, any> }> {
    const qs = new URLSearchParams();
    if (opts.needBase) qs.set("needBase", "true");
    if (opts.tableId) qs.set("tableId", opts.tableId);
    if (opts.viewId) qs.set("viewId", opts.viewId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.api.get(
      `/space/api/v1/bitable/${encodeURIComponent(token)}/clientvars${suffix}`,
      this.referer(token),
    );
    if (res.code !== 0) {
      throw new CliError(`读取多维表失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { code: res.code, msg: res.msg },
      });
    }
    const rawData = (res.data ?? {}) as Record<string, any>;
    const rawBase = decodeMaybeGzipJson<Record<string, any>>(rawData.base);
    const rawTable = decodeMaybeGzipJson<Record<string, any>>(rawData.table);

    const base: BitableBaseSnapshot | null = rawBase
      ? {
          token: String(rawBase.token || token),
          name: String(rawBase.name || ""),
          rev: Number(rawBase.rev ?? 0),
          blocks: Array.isArray(rawBase.blocks) ? rawBase.blocks.map(String) : [],
          blockInfos: (rawBase.blockInfos ?? {}) as BitableBaseSnapshot["blockInfos"],
          rankStep: Number(rawBase.rankInfo?.rankStep ?? 1_048_576),
        }
      : null;

    const table = rawTable ? BitableClient.parseTableSnapshot(rawTable, base?.rankStep ?? 1_048_576) : null;
    return { base, table, raw: rawData };
  }

  private static parseTableSnapshot(
    rawTable: Record<string, any>,
    defaultRankStep: number,
  ): BitableTableSnapshot {
    const fieldMapObj = (rawTable.fieldMap ?? {}) as Record<string, any>;
    const viewMapObj = (rawTable.viewMap ?? {}) as Record<string, any>;
    const viewIds: string[] = Array.isArray(rawTable.views)
      ? rawTable.views.map(String)
      : Object.keys(viewMapObj);

    const views: BitableViewMeta[] = viewIds
      .filter((vid) => vid in viewMapObj)
      .map((vid) => {
        const v = viewMapObj[vid] ?? {};
        return {
          id: vid,
          name: String(v.name ?? vid),
          type: Number(v.type ?? 1),
          fields: Array.isArray(v.property?.fields) ? v.property.fields.map(String) : [],
          records: Array.isArray(v.property?.records) ? v.property.records.map(String) : [],
        };
      });
    const viewById = new Map(views.map((v) => [v.id, v]));

    // 优先按默认视图的列顺序排序字段，保证导出列序与飞书界面一致
    const orderedFieldIds: string[] = [];
    const seen = new Set<string>();
    for (const fid of views[0]?.fields ?? []) {
      if (fid in fieldMapObj && !seen.has(fid)) {
        orderedFieldIds.push(fid);
        seen.add(fid);
      }
    }
    for (const fid of Object.keys(fieldMapObj)) {
      if (!seen.has(fid)) {
        orderedFieldIds.push(fid);
        seen.add(fid);
      }
    }

    const fields: BitableFieldMeta[] = orderedFieldIds.map((fid) => {
      const f = fieldMapObj[fid] ?? {};
      const ftype = Number(f.type ?? 1);
      const typeInfo = BITABLE_FIELD_TYPE_NAMES[ftype] ?? { name: `type_${ftype}`, uiType: String(f.fieldUIType ?? "Unknown") };
      const options = Array.isArray(f.property?.options)
        ? f.property.options.map((o: any) => ({
            id: String(o.id ?? ""),
            name: String(o.name ?? ""),
            color: typeof o.color === "number" ? o.color : undefined,
          }))
        : undefined;
      return {
        id: fid,
        name: String(f.name ?? fid),
        type: ftype,
        type_name: typeInfo.name,
        ui_type: String(f.fieldUIType || typeInfo.uiType),
        is_primary: Boolean(f.isPrimary || rawTable.primaryKey === fid),
        read_only: Boolean(typeInfo.readOnly),
        ...(options ? { options } : {}),
        ...(f.property ? { property: f.property } : {}),
      };
    });
    const fieldById = new Map(fields.map((f) => [f.id, f]));

    return {
      id: String(rawTable.meta?.id ?? ""),
      rev: Number(rawTable.meta?.rev ?? 0),
      recordsNum: Number(rawTable.meta?.recordsNum ?? Object.keys(rawTable.recordMap ?? {}).length),
      nextRank: String(rawTable.rankInfo?.nextRank ?? "i00000000"),
      rankStep: Number(rawTable.rankInfo?.rankStep ?? defaultRankStep),
      rankMap: (rawTable.rankInfo?.rankMap ?? {}) as Record<string, string>,
      fields,
      fieldById,
      views,
      viewById,
      recordMap: (rawTable.recordMap ?? {}) as BitableTableSnapshot["recordMap"],
      userMap: (rawTable.userMap ?? {}) as Record<string, any>,
      primaryKey: String(rawTable.primaryKey || fields.find((f) => f.is_primary)?.id || fields[0]?.id || ""),
    };
  }

  /** 根据 tableId 或表名解析目标数据表与完整快照。 */
  private async resolveTableContext(
    urlOrToken: string,
    tableRef?: string,
    viewRef?: string,
  ): Promise<{
    token: string;
    base: BitableBaseSnapshot;
    table: BitableTableSnapshot;
    view: BitableViewMeta | null;
    tableName: string;
  }> {
    const parsed = parseBaseUrlRef(urlOrToken);
    const token = parsed.token;
    const requestedTable = (tableRef || parsed.tableId || "").trim();
    const requestedView = (viewRef || parsed.viewId || "").trim();

    // 若明确传了 tbl... ID，可直接一次请求拿 base + 该表
    const initialTid = requestedTable.startsWith("tbl") ? requestedTable : undefined;
    let { base, table } = await this.fetchClientVars(token, {
      needBase: true,
      tableId: initialTid,
    });
    if (!base) {
      throw new CliError(`无法读取多维表元数据: ${token}`, { errType: "feishu_api" });
    }

    const tableIds = base.blocks.filter((id) => id.startsWith("tbl"));
    let targetTid = table?.id || tableIds[0] || "";

    if (requestedTable) {
      if (tableIds.includes(requestedTable)) {
        targetTid = requestedTable;
      } else {
        const matched = tableIds.find((id) => base!.blockInfos[id]?.name === requestedTable);
        if (!matched) {
          const avail = tableIds.map((id) => `${base!.blockInfos[id]?.name ?? id}(${id})`).join(", ");
          throw new CliError(`未找到数据表「${requestedTable}」，可用表: ${avail}`, {
            errType: "usage",
          });
        }
        targetTid = matched;
      }
    }

    if (!table || table.id !== targetTid) {
      const switched = await this.fetchClientVars(token, {
        tableId: targetTid,
        viewId: requestedView.startsWith("vew") ? requestedView : undefined,
      });
      table = switched.table;
    }
    if (!table) {
      throw new CliError(`无法读取数据表 ${targetTid} 内容`, { errType: "feishu_api" });
    }

    let view: BitableViewMeta | null = table.views[0] ?? null;
    if (requestedView) {
      const byId = table.viewById.get(requestedView);
      const byName = table.views.find((v) => v.name === requestedView);
      view = byId ?? byName ?? null;
      if (!view) {
        const avail = table.views.map((v) => `${v.name}(${v.id})`).join(", ");
        throw new CliError(`未找到视图「${requestedView}」，可用视图: ${avail}`, { errType: "usage" });
      }
    }

    return {
      token,
      base,
      table,
      view,
      tableName: String(base.blockInfos[table.id]?.name || table.id),
    };
  }

  /** 列出多维表下所有数据表及仪表盘/工作流等附属块。 */
  async listTables(urlOrToken: string): Promise<{
    token: string;
    name: string;
    rev: number;
    tables: Array<{ table_id: string; name: string; index: number }>;
    other_blocks: Array<{ id: string; name: string; block_type?: number }>;
  }> {
    const { token } = parseBaseUrlRef(urlOrToken);
    const { base } = await this.fetchClientVars(token, { needBase: true });
    if (!base) {
      throw new CliError(`无法读取多维表: ${token}`, { errType: "feishu_api" });
    }
    const tables: Array<{ table_id: string; name: string; index: number }> = [];
    const otherBlocks: Array<{ id: string; name: string; block_type?: number }> = [];
    let tIdx = 0;
    for (const id of base.blocks) {
      const info = base.blockInfos[id] ?? {};
      if (id.startsWith("tbl")) {
        tables.push({ table_id: id, name: String(info.name || id), index: tIdx++ });
      } else {
        otherBlocks.push({
          id,
          name: String(info.name || id),
          ...(info.blockType !== undefined ? { block_type: info.blockType } : {}),
        });
      }
    }
    return { token, name: base.name, rev: base.rev, tables, other_blocks: otherBlocks };
  }

  /** 获取数据表 Schema（字段列表、单选/多选选项与视图列表）。 */
  async getSchema(
    urlOrToken: string,
    tableRef?: string,
  ): Promise<{
    token: string;
    base_name: string;
    table_id: string;
    table_name: string;
    rev: number;
    records_num: number;
    primary_field_id: string;
    fields: Array<{
      field_id: string;
      name: string;
      type: number;
      type_name: string;
      ui_type: string;
      is_primary: boolean;
      read_only: boolean;
      options?: BitableOption[];
    }>;
    views: Array<{ view_id: string; name: string; type: number; field_count: number }>;
  }> {
    const ctx = await this.resolveTableContext(urlOrToken, tableRef);
    return {
      token: ctx.token,
      base_name: ctx.base.name,
      table_id: ctx.table.id,
      table_name: ctx.tableName,
      rev: ctx.table.rev,
      records_num: ctx.table.recordsNum,
      primary_field_id: ctx.table.primaryKey,
      fields: ctx.table.fields.map((f) => ({
        field_id: f.id,
        name: f.name,
        type: f.type,
        type_name: f.type_name,
        ui_type: f.ui_type,
        is_primary: f.is_primary,
        read_only: f.read_only,
        ...(f.options ? { options: f.options } : {}),
      })),
      views: ctx.table.views.map((v) => ({
        view_id: v.id,
        name: v.name,
        type: v.type,
        field_count: v.fields.length,
      })),
    };
  }

  /** 拉取数据表记录（超过 clientvars 初始返回时自动走 /records 分页补全；支持解码与轻量筛选）。 */
  async listRecords(
    urlOrToken: string,
    opts: {
      table?: string;
      view?: string;
      limit?: number;
      offset?: number;
      filter?: string;
      rawValues?: boolean;
    } = {},
  ): Promise<{
    token: string;
    base_name: string;
    table_id: string;
    table_name: string;
    view_id: string;
    total: number;
    returned: number;
    columns: string[];
    records: Array<{ record_id: string; fields: Record<string, unknown> }>;
  }> {
    const ctx = await this.resolveTableContext(urlOrToken, opts.table, opts.view);
    const { token, base, table, view, tableName } = ctx;
    const viewId = view?.id || table.views[0]?.id || "";

    // 合并 clientvars 初始记录；若总记录数大于当前已加载数且未达 limit，则分页拉全
    const mergedRecordMap: Record<string, Record<string, { value: unknown }>> = { ...table.recordMap };
    const needTotal = opts.limit && !opts.filter ? (opts.offset ?? 0) + opts.limit : table.recordsNum;

    if (Object.keys(mergedRecordMap).length < Math.min(table.recordsNum, needTotal) && viewId) {
      const pageSize = 200;
      for (let off = Object.keys(mergedRecordMap).length; off < table.recordsNum; off += pageSize) {
        const res = await this.api.get(
          `/space/api/v1/bitable/${encodeURIComponent(token)}/records` +
            `?tableId=${encodeURIComponent(table.id)}&viewId=${encodeURIComponent(viewId)}` +
            `&offset=${off}&limit=${pageSize}&tableRev=${table.rev}`,
          this.referer(token),
        );
        if (res.code !== 0) break;
        const pagePayload = decodeMaybeGzipJson<Record<string, any>>((res.data as any)?.records);
        const pageRecords = (pagePayload?.recordMap ?? {}) as Record<string, Record<string, { value: unknown }>>;
        const keys = Object.keys(pageRecords);
        if (keys.length === 0) break;
        Object.assign(mergedRecordMap, pageRecords);
        if (Object.keys(mergedRecordMap).length >= needTotal) break;
      }
    }

    // 按视图/表 rankMap 排序记录 ID，保证行序稳定
    const allRecIds = Object.keys(mergedRecordMap).sort((a, b) => {
      const ra = table.rankMap[a] ?? a;
      const rb = table.rankMap[b] ?? b;
      return ra < rb ? -1 : ra > rb ? 1 : 0;
    });

    // 确定视图展示列序（若有视图列则按视图，否则全部字段）
    const viewFields =
      view && view.fields.length > 0
        ? view.fields.map((fid) => table.fieldById.get(fid)).filter((f): f is BitableFieldMeta => Boolean(f))
        : table.fields;
    const columns = viewFields.map((f) => f.name);

    const parsedFilter = opts.filter ? parseRecordFilter(opts.filter) : null;

    let decoded = allRecIds.map((rid) => {
      const rawRec = mergedRecordMap[rid] ?? {};
      const outFields: Record<string, unknown> = {};
      for (const f of viewFields) {
        const cellVal = rawRec[f.id]?.value;
        outFields[f.name] = opts.rawValues
          ? (cellVal ?? null)
          : decodeCellValue(f, cellVal, table.userMap);
      }
      return { record_id: rid, fields: outFields };
    });

    if (parsedFilter) {
      decoded = decoded.filter((row) => {
        // 允许按字段名或字段 ID 筛选
        const byName = row.fields[parsedFilter.field];
        const fieldById = table.fieldById.get(parsedFilter.field);
        const val = byName !== undefined ? byName : fieldById ? row.fields[fieldById.name] : undefined;
        const s = stringifyCellValue(val);
        if (parsedFilter.op === "=") return s === parsedFilter.value;
        if (parsedFilter.op === "!=") return s !== parsedFilter.value;
        return s.toLowerCase().includes(parsedFilter.value.toLowerCase());
      });
    }

    const total = decoded.length;
    const offset = Math.max(0, opts.offset ?? 0);
    const sliced = opts.limit && opts.limit > 0 ? decoded.slice(offset, offset + opts.limit) : decoded.slice(offset);

    return {
      token,
      base_name: base.name,
      table_id: table.id,
      table_name: tableName,
      view_id: viewId,
      total,
      returned: sliced.length,
      columns,
      records: sliced,
    };
  }

  /** 底层纯 HTTP RCE 提交（POST /space/api/rce/messages?member_id=<uid>）。 */
  private async commitRce(
    baseToken: string,
    suiteType: "BITABLE_BASE" | "BITABLE_TABLE",
    syncToken: string,
    localRev: number,
    operations: Array<{ command: string; actions: Array<Record<string, unknown>> }>,
    routeKey?: string,
  ): Promise<{ rev: number; type: string; rankInfo?: unknown; raw: Record<string, unknown> }> {
    const uid = await this.api.memberId();
    const data: Record<string, unknown> = {
      type: "USER_CHANGES",
      token: syncToken,
      lang: "zh",
      suiteLang: "zh",
      localRev,
      content_type: "gzip/base64",
      operations: encodeGzipBase64Json(operations),
      signature: randomUUID(),
    };
    if (routeKey) {
      data.route_key = routeKey;
    }
    const res = await this.api.postJson(
      `/space/api/rce/messages?member_id=${encodeURIComponent(uid)}`,
      { type: suiteType, data },
      this.referer(baseToken),
      { "x-command": "api.bitable.rce.message" },
    );

    if (res.code !== 0) {
      throw new CliError(`多维表写入失败: code=${res.code} msg=${res.msg ?? ""}`, {
        errType: "feishu_api",
        details: { res },
      });
    }
    const ack = (res.data ?? {}) as {
      code?: number;
      msg?: string;
      type?: string;
      rev?: number;
      rankInfo?: unknown;
    };
    if (ack.type !== "ACCEPT_COMMIT" || (ack.code !== undefined && ack.code !== 0)) {
      throw new CliError(
        `多维表变更被服务端拒绝: type=${ack.type ?? "UNKNOWN"} code=${ack.code ?? ""} msg=${ack.msg ?? res.msg ?? ""}`,
        { errType: "feishu_api", details: { ack } },
      );
    }
    return {
      rev: Number(ack.rev ?? localRev + 1),
      type: ack.type,
      rankInfo: ack.rankInfo,
      raw: ack as Record<string, unknown>,
    };
  }

  /** 将用户按字段名或字段 ID 给出的键值对转换为 Bitable cellData。 */
  private buildCellData(
    table: BitableTableSnapshot,
    inputRow: Record<string, unknown>,
  ): Record<string, { type: number; value: unknown }> {
    const cellData: Record<string, { type: number; value: unknown }> = {};
    for (const [key, val] of Object.entries(inputRow)) {
      const cleanKey = key.trim();
      if (!cleanKey || cleanKey === "record_id") continue;
      const field =
        table.fieldById.get(cleanKey) ?? table.fields.find((f) => f.name === cleanKey);
      if (!field) {
        const avail = table.fields.map((f) => `${f.name}(${f.id})`).join(", ");
        throw new CliError(`数据表中不存在字段「${cleanKey}」，可用字段: ${avail}`, {
          errType: "usage",
        });
      }
      // CSV 导入空字符串在非文本列自动跳过，避免无意报错
      if (val === "" && field.type !== 1 && field.read_only) continue;
      if (field.read_only && (val === "" || val === null || val === undefined)) continue;
      cellData[field.id] = encodeCellValue(field, val);
    }
    return cellData;
  }

  /** 新增单条或批量记录（自动分批每批 100 条、自动递增 rank）。 */
  async addRecords(
    urlOrToken: string,
    rows: Array<Record<string, unknown>>,
    opts: { table?: string; view?: string } = {},
  ): Promise<{
    token: string;
    table_id: string;
    table_name: string;
    added: number;
    record_ids: string[];
    rev: number;
  }> {
    if (rows.length === 0) {
      throw new CliError("至少需要提供 1 条记录数据", { errType: "usage" });
    }
    const ctx = await this.resolveTableContext(urlOrToken, opts.table, opts.view);
    const { token, table, view, tableName } = ctx;
    const viewId = view?.id || table.views[0]?.id || "";

    let rev = table.rev;
    let curRank = table.nextRank || "i00000000";
    const step = table.rankStep || 1_048_576;
    const createdIds: string[] = [];

    const batchSize = 100;
    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      const actions = slice.map((row) => {
        const rid = genBitableId("rec");
        createdIds.push(rid);
        const rank = curRank;
        curRank = nextRankString(curRank, step);
        const cellData = this.buildCellData(table, row);
        return {
          action: "data.addRecordV2",
          type: 2,
          tableId: table.id,
          viewId,
          recordId: rid,
          data: {
            tableRank: rank,
            viewRankMap: {},
            ...(Object.keys(cellData).length > 0 ? { cellData } : {}),
          },
        };
      });

      const ack = await this.commitRce(
        token,
        "BITABLE_TABLE",
        table.id,
        rev,
        [{ command: actions.length > 1 ? "AddRecordsV2" : "AddRecordV2", actions }],
        token,
      );
      rev = ack.rev;
    }

    return {
      token,
      table_id: table.id,
      table_name: tableName,
      added: createdIds.length,
      record_ids: createdIds,
      rev,
    };
  }

  /** 更新指定记录的一个或多个字段值。 */
  async updateRecord(
    urlOrToken: string,
    recordId: string,
    fields: Record<string, unknown>,
    opts: { table?: string; view?: string } = {},
  ): Promise<{
    token: string;
    table_id: string;
    record_id: string;
    updated_fields: string[];
    rev: number;
  }> {
    const rid = recordId.trim();
    if (!rid) {
      throw new CliError("缺少 --record <record_id>", { errType: "usage" });
    }
    const ctx = await this.resolveTableContext(urlOrToken, opts.table, opts.view);
    const { token, table, view } = ctx;
    const viewId = view?.id || table.views[0]?.id || "";
    const cellData = this.buildCellData(table, fields);
    if (Object.keys(cellData).length === 0) {
      throw new CliError("没有可更新的字段内容", { errType: "usage" });
    }

    const ack = await this.commitRce(
      token,
      "BITABLE_TABLE",
      table.id,
      table.rev,
      [
        {
          command: "SetRecord",
          actions: [
            {
              action: "data.setRecord",
              type: 2,
              tableId: table.id,
              viewId,
              recordId: rid,
              data: cellData,
            },
          ],
        },
      ],
      token,
    );

    return {
      token,
      table_id: table.id,
      record_id: rid,
      updated_fields: Object.keys(cellData).map((fid) => table.fieldById.get(fid)?.name ?? fid),
      rev: ack.rev,
    };
  }

  /** 删除一条或多条记录。 */
  async deleteRecords(
    urlOrToken: string,
    recordIds: string[],
    opts: { table?: string; view?: string } = {},
  ): Promise<{ token: string; table_id: string; removed: number; record_ids: string[]; rev: number }> {
    const ids = recordIds.map((x) => x.trim()).filter(Boolean);
    if (ids.length === 0) {
      throw new CliError("缺少待删除的 --record <record_id>", { errType: "usage" });
    }
    const ctx = await this.resolveTableContext(urlOrToken, opts.table, opts.view);
    const { token, table, view } = ctx;
    const viewId = view?.id || table.views[0]?.id || "";

    const actions = ids.map((rid) => ({
      action: "data.deleteRecordV2",
      type: 2,
      tableId: table.id,
      viewId,
      recordId: rid,
    }));

    const ack = await this.commitRce(
      token,
      "BITABLE_TABLE",
      table.id,
      table.rev,
      [{ command: ids.length > 1 ? "DeleteRecordsV2" : "DeleteRecordV2", actions }],
      token,
    );
    return { token, table_id: table.id, removed: ids.length, record_ids: ids, rev: ack.rev };
  }

  /** 在多维表中新建一张数据表（AddTableV2 + 完整初始 snapshot）。 */
  async addTable(
    urlOrToken: string,
    name: string,
    opts: { primaryFieldName?: string } = {},
  ): Promise<{
    token: string;
    table_id: string;
    name: string;
    primary_field_id: string;
    view_id: string;
    rev: number;
  }> {
    const cleanName = name.trim();
    if (!cleanName) {
      throw new CliError("数据表名称不能为空", { errType: "usage" });
    }
    const { token } = parseBaseUrlRef(urlOrToken);
    const { base } = await this.fetchClientVars(token, { needBase: true });
    if (!base) {
      throw new CliError(`无法读取多维表: ${token}`, { errType: "feishu_api" });
    }
    const uid = await this.api.memberId();
    const tableId = genBitableId("tbl");
    const primaryFieldId = genBitableId("fld");
    const viewId = genBitableId("vew");
    const primaryName = (opts.primaryFieldName || "名称").trim();
    const existingTablesCount = base.blocks.filter((id) => id.startsWith("tbl")).length;

    const ack = await this.commitRce(token, "BITABLE_BASE", token, base.rev, [
      {
        command: "AddTableV2",
        actions: [
          {
            action: "base.addTableV2",
            type: 1,
            tableId,
            isRecover: false,
            contentCreation: false,
            sourceTableId: null,
            renewRecord: true,
            data: {
              index: existingTablesCount,
              blockIndex: base.blocks.length,
              name: cleanName,
              exInfo: {},
              parentId: null,
              snapshot: {
                recordMap: {},
                fieldMap: {
                  [primaryFieldId]: {
                    id: primaryFieldId,
                    name: primaryName,
                    type: 1,
                    isPrimary: true,
                    fieldUIType: "Text",
                    description: {},
                  },
                },
                primaryKey: primaryFieldId,
                viewMap: {
                  [viewId]: {
                    id: viewId,
                    name: "表格",
                    type: 1,
                    owner: uid,
                    index: 0,
                    property: { fields: [primaryFieldId], records: [] },
                  },
                },
                userMap: {},
                recordMeta: {},
                commentMap: {},
                resourceMap: {},
                milestoneMap: {},
                fieldGroups: {},
                recordsNum: 0,
                rankInfo: {
                  initRank: "i00000000",
                  nextRank: "i00000000",
                  rankStep: base.rankStep || 1_048_576,
                  rankMap: {},
                  viewRankMap: {},
                },
              },
            },
          },
        ],
      },
    ]);

    return {
      token,
      table_id: tableId,
      name: cleanName,
      primary_field_id: primaryFieldId,
      view_id: viewId,
      rev: ack.rev,
    };
  }

  /** 删除指定数据表（支持传 table_id 或表名，禁止删除最后一张数据表）。 */
  async deleteTable(
    urlOrToken: string,
    tableRef: string,
  ): Promise<{ token: string; removed_table_id: string; name: string; rev: number }> {
    const cleanRef = tableRef.trim();
    if (!cleanRef) {
      throw new CliError("缺少目标数据表 --table <table_id_or_name>", { errType: "usage" });
    }
    const { token } = parseBaseUrlRef(urlOrToken);
    const { base } = await this.fetchClientVars(token, { needBase: true });
    if (!base) {
      throw new CliError(`无法读取多维表: ${token}`, { errType: "feishu_api" });
    }
    const tableIds = base.blocks.filter((id) => id.startsWith("tbl"));
    const targetId = tableIds.includes(cleanRef)
      ? cleanRef
      : tableIds.find((id) => base.blockInfos[id]?.name === cleanRef);
    if (!targetId) {
      throw new CliError(`未找到数据表「${cleanRef}」`, { errType: "usage" });
    }
    if (tableIds.length <= 1) {
      throw new CliError("多维表至少需要保留 1 张数据表，无法删除最后一张表", { errType: "usage" });
    }
    const tblIndex = tableIds.indexOf(targetId);
    const blockIndex = base.blocks.indexOf(targetId);
    const tblName = String(base.blockInfos[targetId]?.name || targetId);

    const ack = await this.commitRce(token, "BITABLE_BASE", token, base.rev, [
      {
        command: "DeleteTable",
        actions: [
          {
            action: "base.deleteTable",
            type: 1,
            tableId: targetId,
            name: tblName,
            data: {
              index: tblIndex,
              blockIndex,
              parentId: null,
              total: base.blocks.length,
            },
          },
        ],
      },
    ]);

    return { token, removed_table_id: targetId, name: tblName, rev: ack.rev };
  }

  /** 在数据表中新增字段（支持文本/数字/单选/多选/日期/复选框/人员/电话/超链接/附件）。 */
  async addField(
    urlOrToken: string,
    opts: { table?: string; name: string; type?: string; options?: string[] },
  ): Promise<{
    token: string;
    table_id: string;
    field_id: string;
    name: string;
    type: number;
    type_name: string;
    options?: BitableOption[];
    rev: number;
  }> {
    const cleanName = opts.name.trim();
    if (!cleanName) {
      throw new CliError("字段名称不能为空", { errType: "usage" });
    }
    const ft = resolveBitableFieldType(opts.type || "text");
    const ctx = await this.resolveTableContext(urlOrToken, opts.table);
    const { token, table, view } = ctx;
    const viewId = view?.id || table.views[0]?.id || "";
    const fieldId = genBitableId("fld");

    const indexes: Record<string, number> = {};
    for (const v of table.views) {
      indexes[v.id] = v.fields.length || table.fields.length;
    }
    if (viewId && !(viewId in indexes)) {
      indexes[viewId] = table.fields.length;
    }

    const actions: Array<Record<string, unknown>> = [
      {
        action: "data.addField",
        type: 2,
        tableId: table.id,
        viewId,
        fieldId,
        data: {
          indexes,
          type: ft.type,
          name: cleanName,
          fieldUIType: ft.uiType,
        },
      },
    ];

    let builtOptions: BitableOption[] | undefined;
    let property: Record<string, unknown> | undefined;
    if (ft.type === 2) {
      property = { formatter: "0" };
    } else if (ft.type === 5) {
      property = { dateFormat: "yyyy/MM/dd", timeFormat: "", displayTimeZone: false, autoFill: false };
    } else if (ft.type === 3 || ft.type === 4) {
      const names = (opts.options ?? []).map((x) => x.trim()).filter(Boolean);
      builtOptions = names.map((n, idx) => ({
        id: genBitableId("opt"),
        name: n,
        color: idx % 8,
      }));
      property = { options: builtOptions };
    }

    if (property) {
      actions.push({
        action: "data.setFieldAttr",
        type: 2,
        tableId: table.id,
        viewId,
        fieldId,
        data: {
          id: fieldId,
          type: ft.type,
          name: cleanName,
          fieldUIType: ft.uiType,
          property,
        },
      });
    }

    const ack = await this.commitRce(
      token,
      "BITABLE_TABLE",
      table.id,
      table.rev,
      [{ command: "AddField", actions }],
      token,
    );

    return {
      token,
      table_id: table.id,
      field_id: fieldId,
      name: cleanName,
      type: ft.type,
      type_name: ft.name,
      ...(builtOptions ? { options: builtOptions } : {}),
      rev: ack.rev,
    };
  }

  /** 删除数据表中的指定字段（支持传 field_id 或字段名，拒绝删除主索引列）。 */
  async deleteField(
    urlOrToken: string,
    fieldRef: string,
    opts: { table?: string } = {},
  ): Promise<{ token: string; table_id: string; removed_field_id: string; name: string; rev: number }> {
    const cleanRef = fieldRef.trim();
    if (!cleanRef) {
      throw new CliError("缺少待删除字段 --field <field_id_or_name>", { errType: "usage" });
    }
    const ctx = await this.resolveTableContext(urlOrToken, opts.table);
    const { token, table, view } = ctx;
    const field = table.fieldById.get(cleanRef) ?? table.fields.find((f) => f.name === cleanRef);
    if (!field) {
      const avail = table.fields.map((f) => `${f.name}(${f.id})`).join(", ");
      throw new CliError(`未找到字段「${cleanRef}」，可用字段: ${avail}`, { errType: "usage" });
    }
    if (field.is_primary) {
      throw new CliError(`字段「${field.name}」是主索引列，飞书不允许删除主索引列`, {
        errType: "usage",
      });
    }
    const viewId = view?.id || table.views[0]?.id || "";
    const indexes: Record<string, number> = {};
    for (const v of table.views) {
      const pos = v.fields.indexOf(field.id);
      if (pos !== -1) indexes[v.id] = pos;
    }

    const ack = await this.commitRce(
      token,
      "BITABLE_TABLE",
      table.id,
      table.rev,
      [
        {
          command: "DeleteField",
          actions: [
            {
              action: "data.deleteField",
              type: 2,
              tableId: table.id,
              viewId,
              fieldId: field.id,
              name: field.name,
              data: { indexes },
            },
          ],
        },
      ],
      token,
    );

    return {
      token,
      table_id: table.id,
      removed_field_id: field.id,
      name: field.name,
      rev: ack.rev,
    };
  }
}
