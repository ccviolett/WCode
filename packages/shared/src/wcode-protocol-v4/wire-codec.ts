// V4 physical wire encoder：按调用方真实 JSON/RPC envelope 计量，logical frame
// 超过物理上限时只在 UTF-8 bytes 层分片，不改变 seq/apply 语义。
import { PROTOCOL_V4_LIMITS, V4_WIRE_PROTOCOL_VERSION } from "./core.js";
import { crc32WireBytes, encodeWireBytesBase64 } from "./wire-binary.js";
import type {
  TopicFrameDeliveryKind,
  TopicWireChecksum,
  TopicWireFrame,
  TopicWireFrameCandidate,
} from "./wire.js";

const CHANNEL_EVENT_RESPONSE_TYPE = 204;
const SOCKET_PROTOCOL_HEADER_BYTES = 13;
const UTF8_ENCODER = new TextEncoder();

interface NodeBufferByteLength {
  byteLength(input: string, encoding: "utf8"): number;
}

const nodeBufferByteLength: NodeBufferByteLength | undefined =
  typeof (globalThis as { Buffer?: unknown }).Buffer === "function"
    ? (globalThis as unknown as { Buffer: NodeBufferByteLength }).Buffer
    : undefined;

function utf8StringByteLength(text: string): number {
  return nodeBufferByteLength
    ? nodeBufferByteLength.byteLength(text, "utf8")
    : UTF8_ENCODER.encode(text).byteLength;
}

function vqlByteLength(value: number): number {
  let bytes = 1;
  for (let remaining = value >>> 7; remaining > 0; remaining >>>= 7) bytes += 1;
  return bytes;
}

// 以下三组 envelope 固定开销与输入帧无关，提升至模块级常量避免每次计量重复序列化。
// `{"method":"v4/conversation/frame","params":` + `}` + `\n` 的固定 UTF-8 字节开销。
const CLI_NDJSON_ENVELOPE_OVERHEAD_BYTES =
  utf8StringByteLength(JSON.stringify({ method: "v4/conversation/frame", params: null })) - 4 + 1;
// @wcode/rpc serialization：Array tag+length+[EventFire,id]，再加 Object tag+length+JSON。
// ChannelClient 的 id 无 31-bit wrap；超过 signed int 后 serialize 会走 Object JSON
// fallback。因此按 Number.MAX_SAFE_INTEGER 的 16-byte JSON 形态计算最坏 header。
const MAX_EVENT_ID_JSON_BYTES = String(Number.MAX_SAFE_INTEGER).length;
const MAX_EVENT_ID_SERIALIZED_BYTES =
  1 + vqlByteLength(MAX_EVENT_ID_JSON_BYTES) + MAX_EVENT_ID_JSON_BYTES;
const CHANNEL_HEADER_BYTES =
  1 +
  vqlByteLength(2) +
  1 +
  vqlByteLength(CHANNEL_EVENT_RESPONSE_TYPE) +
  MAX_EVENT_ID_SERIALIZED_BYTES;
const MOBILE_RELAY_FIXED_BYTES = utf8StringByteLength(
  JSON.stringify({
    type: "data",
    payload: {
      wcode_type: "rpc-frame",
      bridgeSessionId: "x".repeat(PROTOCOL_V4_LIMITS.transportEnvelopeIdMaxChars),
      bridgeGeneration: Number.MAX_SAFE_INTEGER,
      recoveryId: "x".repeat(PROTOCOL_V4_LIMITS.transportEnvelopeIdMaxChars),
      seq: Number.MAX_SAFE_INTEGER,
      dataBase64: "",
    },
    client_ts: Number.MAX_SAFE_INTEGER,
    server_ts: Number.MAX_SAFE_INTEGER,
  }),
);

// 预算推导用的两个极小常量探针（4B 与 304B，差值 300 既是 3 又是 4 的倍数），
// 彻底消除原先 20 步二分查找中反复分配 `"A".repeat(~1MB)` 的大字符串开销。
const PROBE_BASE64_MIN = "AAAA";
const PROBE_DELTA_BASE64_CHARS = 300;
const PROBE_BASE64_SLOPE = "A".repeat(4 + PROBE_DELTA_BASE64_CHARS);

/**
 * 按当前生产三层真实承载计量 topic notification。mobile relay
 * 会把 Channel binary 再 base64，不能只测 CLI 的 logical JSON。
 */
export function measureTopicNotificationEnvelopeBytes(wire: TopicWireFrameCandidate): {
  cliNdjsonBytes: number;
  channelSocketBytes: number;
  mobileRelayBytes: number;
  maxBytes: number;
} {
  const wireJsonBytes = utf8JsonByteLength(wire);
  const cliNdjsonBytes = CLI_NDJSON_ENVELOPE_OVERHEAD_BYTES + wireJsonBytes;
  const channelPayloadBytes =
    CHANNEL_HEADER_BYTES + 1 + vqlByteLength(wireJsonBytes) + wireJsonBytes;
  // SocketProtocol/PersistentProtocol 在 Channel payload 外再加固定 13-byte frame header。
  const channelSocketBytes = channelPayloadBytes + SOCKET_PROTOCOL_HEADER_BYTES;
  // topic encoder 继续用 legacy 单片 outer 作为保守 logical budget；production 已不发送该形态，
  // Channel payload 会再经 acknowledged raw adapter 独立分片并按最终 JSON 精确计量。
  // 两层预算分别约束 topic logical frame 与 relay physical frame，不能互相替代。
  const dataBase64Bytes = 4 * Math.ceil(channelPayloadBytes / 3);
  const mobileRelayBytes = MOBILE_RELAY_FIXED_BYTES + dataBase64Bytes;
  return {
    cliNdjsonBytes,
    channelSocketBytes,
    mobileRelayBytes,
    maxBytes: Math.max(cliNdjsonBytes, channelSocketBytes, mobileRelayBytes),
  };
}

export function utf8JsonByteLength(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : utf8StringByteLength(json);
}

function encodeJson(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(JSON.stringify(value));
}

export class TopicWireFrameEncodingError extends Error {
  constructor(readonly reasonCode: string) {
    super(reasonCode);
    this.name = "TopicWireFrameEncodingError";
  }
}

function hardBound(value: number | undefined, maximum: number, name: string): number {
  const resolved = value ?? maximum;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new TopicWireFrameEncodingError(`proto.invalidLimit.${name}`);
  }
  return Math.min(Math.floor(resolved), maximum);
}

export interface EncodeTopicWireFramesOptions<F> {
  deliveryKind: TopicFrameDeliveryKind;
  topic: string;
  subscriptionId: string;
  logicalFrameId: string;
  logicalFrameOrdinal: number;
  maxPhysicalFrameBytes?: number;
  maxAssemblyBytes?: number;
  measurePhysicalFrameBytes(wire: TopicWireFrame<F>): number;
}

function makeFragment<F>(params: {
  options: EncodeTopicWireFramesOptions<F>;
  fragmentIndex: number;
  fragmentCount: number;
  logicalBytes: number;
  checksum: TopicWireChecksum;
  dataBase64: string;
}): TopicWireFrame<F> {
  return {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: params.options.deliveryKind,
    logicalFrameId: params.options.logicalFrameId,
    logicalFrameOrdinal: params.options.logicalFrameOrdinal,
    topic: params.options.topic,
    subscriptionId: params.options.subscriptionId,
    fragmentIndex: params.fragmentIndex,
    fragmentCount: params.fragmentCount,
    logicalBytes: params.logicalBytes,
    checksum: params.checksum,
    dataBase64: params.dataBase64,
  };
}

/**
 * O(1) 分片字节预算推导（Spec 001 / AC-016）：
 *
 * Bugfix 根因：旧实现通过 20 步二分查找反复构造 `"A".repeat(~1MB)` 并多次 `JSON.stringify`，
 * 每次大帧分片会产生数十 MB 临时字符串分配与严重 CPU 抖动。
 * 修复依据：用 4B 与 304B 两个极小常量探针直接测出调用方真实 envelope 的固定开销与 Base64 增长斜率，
 * O(1) 算出分片字节预算后用实际首片验证（并复用首片 Base64）；仅当跨过 VQL 变长字节边界或遇到非线性
 * 自定义测量器时才按斜率微调回退，保证任意 `measurePhysicalFrameBytes` 均严格满足 `<= maxPhysicalFrameBytes`。
 */
function resolveFragmentByteBudget<F>(params: {
  options: EncodeTopicWireFramesOptions<F>;
  logical: Uint8Array;
  checksum: TopicWireChecksum;
  maxPhysicalFrameBytes: number;
}): { chunkBytes: number; firstFragmentBase64: string } {
  const logicalBytes = params.logical.byteLength;
  const worstCount = logicalBytes;
  const measureProbe = (dataBase64: string): number =>
    params.options.measurePhysicalFrameBytes(
      makeFragment({
        options: params.options,
        fragmentIndex: Math.max(0, worstCount - 1),
        fragmentCount: worstCount,
        logicalBytes,
        checksum: params.checksum,
        dataBase64,
      }),
    );

  const minMeasured = measureProbe(PROBE_BASE64_MIN);
  if (minMeasured > params.maxPhysicalFrameBytes) {
    return { chunkBytes: 0, firstFragmentBase64: "" };
  }
  if (logicalBytes <= 3) {
    return { chunkBytes: logicalBytes, firstFragmentBase64: encodeWireBytesBase64(params.logical) };
  }

  const probeDeltaMeasured = measureProbe(PROBE_BASE64_SLOPE) - minMeasured;
  const remainingBytes = params.maxPhysicalFrameBytes - minMeasured;
  let candidate: number;
  if (probeDeltaMeasured <= 0) {
    candidate = Math.min(logicalBytes, params.maxPhysicalFrameBytes);
  } else {
    const extraBase64Chars = Math.floor(
      (remainingBytes * PROBE_DELTA_BASE64_CHARS) / probeDeltaMeasured,
    );
    const totalBase64Chars = 4 + extraBase64Chars;
    candidate = Math.min(logicalBytes, Math.max(1, Math.floor(totalBase64Chars / 4) * 3));
  }

  const measureActualWorst = (chunkBytes: number, dataBase64: string): number => {
    const fragmentCount = Math.ceil(logicalBytes / chunkBytes);
    return params.options.measurePhysicalFrameBytes(
      makeFragment({
        options: params.options,
        fragmentIndex: Math.max(0, fragmentCount - 1),
        fragmentCount,
        logicalBytes,
        checksum: params.checksum,
        dataBase64,
      }),
    );
  };

  let firstFragmentBase64 = encodeWireBytesBase64(params.logical.subarray(0, candidate));
  let measured = measureActualWorst(candidate, firstFragmentBase64);
  while (measured > params.maxPhysicalFrameBytes && candidate > 1) {
    const excess = measured - params.maxPhysicalFrameBytes;
    const shrinkBase64Chars =
      probeDeltaMeasured > 0
        ? Math.ceil((excess * PROBE_DELTA_BASE64_CHARS) / probeDeltaMeasured)
        : 4;
    const shrinkBytes = Math.max(3, Math.ceil(shrinkBase64Chars / 4) * 3);
    const nextCandidate =
      candidate > shrinkBytes ? candidate - shrinkBytes : Math.floor(candidate / 2);
    candidate = Math.max(1, nextCandidate);
    firstFragmentBase64 = encodeWireBytesBase64(params.logical.subarray(0, candidate));
    measured = measureActualWorst(candidate, firstFragmentBase64);
  }
  if (measured > params.maxPhysicalFrameBytes) {
    return { chunkBytes: 0, firstFragmentBase64: "" };
  }
  return { chunkBytes: candidate, firstFragmentBase64 };
}

export function encodeTopicWireFrames<F>(
  frame: F,
  options: EncodeTopicWireFramesOptions<F>,
): TopicWireFrame<F>[] {
  const maxPhysicalFrameBytes = hardBound(
    options.maxPhysicalFrameBytes,
    PROTOCOL_V4_LIMITS.maxFrameBytes,
    "maxPhysicalFrameBytes",
  );
  const maxAssemblyBytes = hardBound(
    options.maxAssemblyBytes,
    PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes,
    "maxAssemblyBytes",
  );
  const logical = encodeJson(frame);
  if (logical.byteLength > maxAssemblyBytes) {
    throw new TopicWireFrameEncodingError("proto.frameAssemblyTooLarge");
  }

  const complete: TopicWireFrame<F> = {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: options.deliveryKind,
    logicalFrameId: options.logicalFrameId,
    logicalFrameOrdinal: options.logicalFrameOrdinal,
    topic: options.topic,
    subscriptionId: options.subscriptionId,
    frame,
  };
  if (options.measurePhysicalFrameBytes(complete) <= maxPhysicalFrameBytes) {
    return [complete];
  }

  const checksum: TopicWireChecksum = {
    algorithm: "crc32",
    value: crc32WireBytes(logical),
  };
  const { chunkBytes, firstFragmentBase64 } = resolveFragmentByteBudget({
    options,
    logical,
    checksum,
    maxPhysicalFrameBytes,
  });
  if (chunkBytes < 1) {
    throw new TopicWireFrameEncodingError("proto.frameEnvelopeTooLarge");
  }
  const fragmentCount = Math.ceil(logical.byteLength / chunkBytes);
  if (fragmentCount > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxFragments) {
    throw new TopicWireFrameEncodingError("proto.frameFragmentCountExceeded");
  }

  const frames: TopicWireFrame<F>[] = [];
  for (let fragmentIndex = 0; fragmentIndex < fragmentCount; fragmentIndex += 1) {
    const start = fragmentIndex * chunkBytes;
    const end = Math.min(start + chunkBytes, logical.byteLength);
    const wire = makeFragment({
      options,
      fragmentIndex,
      fragmentCount,
      logicalBytes: logical.byteLength,
      checksum,
      dataBase64:
        fragmentIndex === 0
          ? firstFragmentBase64
          : encodeWireBytesBase64(logical.subarray(start, end)),
    });
    if (options.measurePhysicalFrameBytes(wire) > maxPhysicalFrameBytes) {
      // physical 上限包含调用方真实 envelope；任何估算漂移都必须
      // fail closed，不能把超限 frame 交给下游再静默截断。
      throw new TopicWireFrameEncodingError("proto.frameEnvelopeTooLarge");
    }
    frames.push(wire);
  }
  return frames;
}
