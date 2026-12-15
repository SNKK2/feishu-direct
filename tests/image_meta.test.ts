import { describe, expect, test } from "bun:test";
import { parseImageDimensions } from "../src/image_meta.ts";

function makeMinimalPng(width: number, height: number): Uint8Array {
  const base1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
  const buf = new Uint8Array(base1x1);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  return buf;
}

describe("纯 TS 图片像素尺寸解析（image_meta）", () => {
  test("准确识别 PNG / GIF / JPEG / WebP 像素宽高", () => {
    expect(parseImageDimensions(makeMinimalPng(640, 480))).toEqual({
      width: 640,
      height: 480,
      format: "png",
    });

    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(parseImageDimensions(gif)).toEqual({ width: 320, height: 240, format: "gif" });

    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00,
      0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ]);
    expect(parseImageDimensions(jpeg)).toEqual({ width: 800, height: 600, format: "jpeg" });

    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBP"), 8);
    webp.set(new TextEncoder().encode("VP8X"), 12);
    webp[24] = 0xff;
    webp[25] = 0x03;
    webp[27] = 0xff;
    webp[28] = 0x02;
    expect(parseImageDimensions(webp)).toEqual({ width: 1024, height: 768, format: "webp" });
  });
});
