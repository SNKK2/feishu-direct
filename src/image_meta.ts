/** 纯 TypeScript 读取常见图片格式（PNG / JPEG / GIF / WebP）的像素尺寸，零原生依赖。 */

export interface ImageDimensions {
  width: number;
  height: number;
  format: "png" | "jpeg" | "gif" | "webp" | "unknown";
}

function readU16BE(buf: Uint8Array, off: number): number {
  return (buf[off]! << 8) | buf[off + 1]!;
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function readU32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! << 24) |
      (buf[off + 1]! << 16) |
      (buf[off + 2]! << 8) |
      buf[off + 3]!) >>>
    0
  );
}

function readAscii(buf: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(buf[off + i]!);
  }
  return out;
}

/** 解析二进制图片字节头返回真实宽高；无法识别时返回 null。 */
export function parseImageDimensions(data: Uint8Array): ImageDimensions | null {
  // PNG: 8 字节签名 + IHDR(width@16, height@20, big-endian uint32)
  if (
    data.length >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return {
      width: readU32BE(data, 16),
      height: readU32BE(data, 20),
      format: "png",
    };
  }

  // GIF: GIF87a / GIF89a, width@6, height@8, little-endian uint16
  if (
    data.length >= 10 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46
  ) {
    return {
      width: readU16LE(data, 6),
      height: readU16LE(data, 8),
      format: "gif",
    };
  }

  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (
    data.length >= 30 &&
    readAscii(data, 0, 4) === "RIFF" &&
    readAscii(data, 8, 4) === "WEBP"
  ) {
    const chunk = readAscii(data, 12, 4);
    if (chunk === "VP8X") {
      const w = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
      const h = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8 " && data.length >= 30) {
      const w = readU16LE(data, 26) & 0x3fff;
      const h = readU16LE(data, 28) & 0x3fff;
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8L" && data.length >= 25) {
      const bits =
        data[21]! | (data[22]! << 8) | (data[23]! << 16) | (data[24]! << 24);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h, format: "webp" };
    }
  }

  // JPEG: 扫描 SOF0..SOF15 帧标记（跳过 DHT/DAC/JPG 标记 0xC4/0xC8/0xCC）
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < data.length && data[offset] === 0xff) {
        offset++;
      }
      if (offset >= data.length) break;
      const marker = data[offset++]!;
      // 无长度字段的独立标记
      if (marker === 0xd9 || marker === 0xda) break;
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > data.length) break;
      const segLen = readU16BE(data, offset);
      if (segLen < 2 || offset + segLen > data.length) break;

      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && segLen >= 7) {
        const height = readU16BE(data, offset + 3);
        const width = readU16BE(data, offset + 5);
        return { width, height, format: "jpeg" };
      }
      offset += segLen;
    }
  }

  return null;
}

/** 读取本地图片宽高，解析失败时回退到给定默认值。 */
export async function getImageDimensions(
  filePath: string,
  fallback = { width: 100, height: 100 },
): Promise<{ width: number; height: number }> {
  try {
    const bytes = new Uint8Array(await Bun.file(filePath).arrayBuffer());
    const dims = parseImageDimensions(bytes);
    if (dims && dims.width > 0 && dims.height > 0) {
      return { width: dims.width, height: dims.height };
    }
  } catch {
    // 忽略解析异常，回落默认尺寸
  }
  return fallback;
}
