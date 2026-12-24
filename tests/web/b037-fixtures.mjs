// B037 synthetic image fixtures (160x160 drawn rectangles, no real people).
// Valid encodings + animated variants are generated locally with Pillow once
// and embedded in b037-samples-data.mjs so tests stay self-contained.
import { SAMPLE_BASE64 } from "./b037-samples-data.mjs";

export function b64ToBytes(text) {
  return new Uint8Array(Buffer.from(text, "base64"));
}

export const VALID_JPEG = b64ToBytes(SAMPLE_BASE64.JPEG);
export const VALID_PNG = b64ToBytes(SAMPLE_BASE64.PNG);
export const VALID_WEBP = b64ToBytes(SAMPLE_BASE64.WEBP);
export const ANIMATED_WEBP = b64ToBytes(SAMPLE_BASE64.ANIMATED_WEBP);
export const ANIMATED_PNG = b64ToBytes(SAMPLE_BASE64.ANIMATED_PNG);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u32be(value) {
  return [(value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF];
}

function pngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(4 + data.length);
  body.set(typeBytes, 0);
  body.set(data, 4);
  const crc = crc32(body);
  const out = new Uint8Array(8 + data.length + 4);
  out.set(u32be(data.length), 0);
  out.set(typeBytes, 4);
  out.set(data, 8);
  out.set(u32be(crc), 8 + data.length);
  return out;
}

/** Insert a valid tEXt chunk before IEND so the PNG is exactly totalBytes. */
export function makePaddedPng(base = VALID_PNG, totalBytes = 8 * 1024 * 1024) {
  const iendStart = base.length - 12;
  const overhead = 12; // chunk length + type + CRC; dataLen includes "pad\0"
  const dataLen = totalBytes - base.length - overhead;
  if (dataLen < 4) throw new Error("totalBytes too small");
  const data = new Uint8Array(dataLen);
  data.set(new TextEncoder().encode("pad\0"), 0);
  data.fill(0x41, 4);
  const chunk = pngChunk("tEXt", data);
  const out = new Uint8Array(base.length + chunk.length);
  out.set(base.subarray(0, iendStart), 0);
  out.set(chunk, iendStart);
  out.set(base.subarray(iendStart), iendStart + chunk.length);
  if (out.length !== totalBytes) throw new Error("padded size " + out.length + " != " + totalBytes);
  return out;
}

/** Flip bytes inside the IDAT payload: header stays valid, real decoders reject it. */
export function makeCorruptBodyPng(base = VALID_PNG) {
  const out = base.slice();
  let i = 8;
  while (i + 8 <= out.length) {
    const len = ((out[i] << 24) | (out[i + 1] << 16) | (out[i + 2] << 8) | out[i + 3]) >>> 0;
    const type = String.fromCharCode(out[i + 4], out[i + 5], out[i + 6], out[i + 7]);
    if (type === "IDAT") {
      const start = i + 8;
      for (let k = 1; k < Math.min(len, 6); k++) out[start + k] ^= 0xA5;
      return out;
    }
    i += 12 + len;
  }
  throw new Error("no IDAT");
}
