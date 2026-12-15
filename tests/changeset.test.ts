import { describe, expect, test } from "bun:test";
import {
  adler32,
  csAppend,
  csHeader,
  csInsert,
  csReplace,
  csRewriteWithAttribs,
  len16,
  n36,
  nlMark,
  normalizeHost,
  parseToken,
} from "../src/changeset.ts";

describe("changeset 与底层算法", () => {
  test("n36 正确编码非负整数并拒绝负数/小数", () => {
    expect(n36(0)).toBe("0");
    expect(n36(10)).toBe("a");
    expect(n36(35)).toBe("z");
    expect(n36(36)).toBe("10");
    expect(() => n36(-1)).toThrow(RangeError);
    expect(() => n36(1.5)).toThrow(RangeError);
  });

  test("len16 按 UTF-16 code unit 计数（emoji 占 2）", () => {
    expect(len16("")).toBe(0);
    expect(len16("abc")).toBe(3);
    expect(len16("中文")).toBe(2);
    expect(len16("🚀")).toBe(2);
    expect(len16("a🚀b")).toBe(4);
  });

  test("nlMark 统计换行数量并转为 base36", () => {
    expect(nlMark("单行文本")).toBe("");
    expect(nlMark("a\nb")).toBe("|1");
    expect(nlMark("1\n2\n3\n")).toBe("|3");
    expect(nlMark("\n".repeat(10))).toBe("|a");
  });

  test("csHeader 正确计算增长、缩短与不变 delta", () => {
    expect(csHeader(10, 17)).toBe("Z:a>7");
    expect(csHeader(17, 8)).toBe("Z:h<9");
    expect(csHeader(11, 11)).toBe("Z:b>0");
  });

  test("csAppend / csInsert / csReplace 边界无多余 =0 / -0 / +0", () => {
    // 常规追加 / 替换 / 插入（对齐 docs/api-notes.md 样例）
    expect(csAppend(10, "+APPEND")).toBe("Z:a>7=a*0+7$+APPEND");
    expect(csReplace(17, "REPLACED")).toBe("Z:h<9-h*0+8$REPLACED");
    expect(csInsert(17, 5, "<<<")).toBe("Z:h>3=5*0+3=c$<<<");

    // 关键边界回归：空旧文本不生成 =0 / -0，空新文本不生成 +0
    expect(csAppend(0, "abc")).toBe("Z:0>3*0+3$abc");
    expect(csReplace(0, "abc")).toBe("Z:0>3*0+3$abc");
    expect(csReplace(5, "")).toBe("Z:5<5-5$");
    expect(csReplace("", "")).toBe("Z:0>0$");
    expect(csInsert("hello", 2, "")).toBe("Z:5>0$");

    // 越界位置抛出 RangeError
    expect(() => csInsert("abc", 4, "x")).toThrow(RangeError);
    expect(() => csInsert("abc", -1, "x")).toThrow(RangeError);
  });

  test("多行文本在插入与替换时携带 |N 换行标记", () => {
    expect(csInsert("a\nb", 2, "x\ny")).toBe("Z:3>3|1=2*0|1+3=1$x\ny");
    expect(csReplace("line1\nline2", "n1\nn2\nn3")).toBe("Z:b<3|1-b*0|2+8$n1\nn2\nn3");
  });

  test("csRewriteWithAttribs delta 严格为 0 且完整支持多行与 emoji", () => {
    expect(csRewriteWithAttribs("", ["*0", "*1"])).toBe("Z:0>0$");
    expect(csRewriteWithAttribs("hello", ["*0", "*1"])).toBe("Z:5>0-5*0*1+5$hello");
    expect(csRewriteWithAttribs("hello\nworld", ["*0", "*1"])).toBe(
      "Z:b>0|1-b*0*1|1+b$hello\nworld",
    );
    expect(csRewriteWithAttribs("🚀OK", ["*0", "*1"])).toBe("Z:4>0-4*0*1+4$🚀OK");
  });

  test("adler32 与标准 RFC 1950 测试向量一致（含 >5552 字节大块）", () => {
    expect(adler32(new Uint8Array(0))).toBe(1);
    // "Wikipedia" 的标准 Adler-32 值是 0x11e60398 = 300286872
    expect(adler32(new TextEncoder().encode("Wikipedia"))).toBe(0x11e60398);
    // 验证大缓冲区分块取模不溢出且与逐字节定义一致
    const big = new Uint8Array(12_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
    let a = 1;
    let b = 0;
    for (const byte of big) {
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
    expect(adler32(big)).toBe((((b << 16) | a) >>> 0));
  });

  test("parseToken 覆盖全部飞书 URL 路径与裸 token", () => {
    expect(parseToken("https://demo.feishu.cn/docx/DocTok123?from=web#sec")).toBe("DocTok123");
    expect(parseToken("https://demo.feishu.cn/wiki/WikiTok456/")).toBe("WikiTok456");
    expect(parseToken("https://demo.feishu.cn/drive/folder/FldTok789?from=copy")).toBe("FldTok789");
    expect(parseToken("https://demo.feishu.cn/file/FileTok000")).toBe("FileTok000");
    expect(parseToken("https://demo.feishu.cn/sheets/SheetTok111")).toBe("SheetTok111");
    expect(parseToken("https://demo.feishu.cn/base/BaseTok222")).toBe("BaseTok222");
    expect(parseToken("  BareToken999  ")).toBe("BareToken999");
  });

  test("normalizeHost 规范化域名", () => {
    expect(normalizeHost("https://tenant.feishu.cn/drive/me/")).toBe("tenant.feishu.cn");
    expect(normalizeHost("  tenant.feishu.cn/  ")).toBe("tenant.feishu.cn");
  });
});
