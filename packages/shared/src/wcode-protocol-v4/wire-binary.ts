// V4 wire 的跨 Node/browser 二进制纯函数。独立成小模块，避免 codec 主文件
// 同时承载 schema、分片状态机和编码细节。
import { z } from "zod";

const TOPIC_WIRE_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export const topicWireBase64Schema = z.string().min(4).regex(TOPIC_WIRE_BASE64_REGEX);

// Bugfix(Spec 001 / AC-016)：预计算 256 项 IEEE 802.3 CRC32 查表，替代逐位 8 次内层循环，
// 显著降低 100 并发大帧分片与重组校验时的主线程 CPU 耗时。
const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let entry = index;
  for (let bit = 0; bit < 8; bit += 1) {
    entry = (entry >>> 1) ^ (entry & 1 ? 0xedb88320 : 0);
  }
  CRC32_TABLE[index] = entry >>> 0;
}

export function crc32WireBytes(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.byteLength; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

interface NodeBufferLike {
  from(
    input: ArrayBufferLike,
    byteOffset: number,
    length: number,
  ): { toString(encoding: "base64"): string };
  from(input: string, encoding: "base64"): Uint8Array;
}

// 通过 globalThis 探测 Node Buffer，避免引入 node:buffer 破坏浏览器打包，同时在 Node 侧走原生 C++ 编解码。
const nodeBufferCtor: NodeBufferLike | undefined =
  typeof (globalThis as { Buffer?: unknown }).Buffer === "function"
    ? (globalThis as unknown as { Buffer: NodeBufferLike }).Buffer
    : undefined;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_DECODE_TABLE = new Int8Array(128).fill(-1);
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
  BASE64_DECODE_TABLE[BASE64_ALPHABET.charCodeAt(index)] = index;
}

/** 浏览器侧分块构造 binary string 的块大小，避开引擎参数栈上限（Safari/JSC 约 65536）。 */
const BTOA_BINARY_CHUNK_BYTES = 0x4000;

export function encodeWireBytesBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  // Bugfix(Spec 001 / AC-016)：Node 侧按 (buffer, byteOffset, byteLength) 零拷贝视图走原生 Buffer Base64，
  // 浏览器侧走分块 btoa，消除高频分片时的逐字符字符串拼接与临时数组分配。
  if (nodeBufferCtor) {
    return nodeBufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  if (typeof globalThis.btoa === "function") {
    let binary = "";
    for (let offset = 0; offset < bytes.byteLength; offset += BTOA_BINARY_CHUNK_BYTES) {
      const chunk = bytes.subarray(
        offset,
        Math.min(offset + BTOA_BINARY_CHUNK_BYTES, bytes.byteLength),
      );
      binary += String.fromCharCode(...chunk);
    }
    return globalThis.btoa(binary);
  }
  let result = "";
  let block: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 3) {
    const a = bytes[offset] ?? 0;
    const hasB = offset + 1 < bytes.byteLength;
    const hasC = offset + 2 < bytes.byteLength;
    const b = hasB ? (bytes[offset + 1] ?? 0) : 0;
    const c = hasC ? (bytes[offset + 2] ?? 0) : 0;
    block.push(
      BASE64_ALPHABET[a >>> 2]!,
      BASE64_ALPHABET[((a & 0x03) << 4) | (b >>> 4)]!,
      hasB ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >>> 6)]! : "=",
      hasC ? BASE64_ALPHABET[c & 0x3f]! : "=",
    );
    if (block.length >= 16_384) {
      result += block.join("");
      block = [];
    }
  }
  return result + block.join("");
}

export function decodeWireBase64(value: string): Uint8Array | null {
  // 保持与 topicWireBase64Schema 完全一致的严格校验（最小长度 4、4 字节对齐、标准字符集与尾部 padding）。
  if (value.length < 4 || value.length % 4 !== 0 || !TOPIC_WIRE_BASE64_REGEX.test(value)) {
    return null;
  }
  // Bugfix(Spec 001 / AC-016)：替代原先每字符 BASE64_ALPHABET.indexOf 的 O(N*64) 线性查找。
  if (nodeBufferCtor) {
    const decoded = nodeBufferCtor.from(value, "base64");
    // 包装为纯 Uint8Array 视图（非 Buffer 子类），零拷贝且与浏览器返回类型完全一致。
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  }
  if (typeof globalThis.atob === "function") {
    const binary = globalThis.atob(value);
    const output = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      output[index] = binary.charCodeAt(index);
    }
    return output;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const output = new Uint8Array((value.length / 4) * 3 - padding);
  let writeOffset = 0;
  for (let offset = 0; offset < value.length; offset += 4) {
    const a = BASE64_DECODE_TABLE[value.charCodeAt(offset)] ?? -1;
    const b = BASE64_DECODE_TABLE[value.charCodeAt(offset + 1)] ?? -1;
    const c =
      value[offset + 2] === "=" ? 0 : (BASE64_DECODE_TABLE[value.charCodeAt(offset + 2)] ?? -1);
    const d =
      value[offset + 3] === "=" ? 0 : (BASE64_DECODE_TABLE[value.charCodeAt(offset + 3)] ?? -1);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const combined = (a << 18) | (b << 12) | (c << 6) | d;
    if (writeOffset < output.length) output[writeOffset++] = combined >>> 16;
    if (writeOffset < output.length) output[writeOffset++] = (combined >>> 8) & 0xff;
    if (writeOffset < output.length) output[writeOffset++] = combined & 0xff;
  }
  return output;
}
