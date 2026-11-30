import {
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  parseWebRemoteControlAppPayload,
  type WebRemoteControlAppPayload,
} from "@wcode/shared";
import type { WebRemoteControlPayloadSendResult } from "@wcode/client";
import type { ServerWebRemoteControlWireKey } from "./contract.js";

export interface DecodedWireAppPayload {
  payload: WebRemoteControlAppPayload;
  wireKey: ServerWebRemoteControlWireKey;
}

export interface PreparedWireRelayFrame {
  readonly json: string;
  readonly bytes: number;
}

const textEncoder = new TextEncoder();

/**
 * 将外部 Relay V2 `data.payload` 归一化为 WCode 内部 `wcode_type` 结构。
 * 官方 `https://zcode.z.ai/remote/v4` 发送 `zcode_type`，自建 WCode 客户端发送 `wcode_type`；
 * 仅在传输边界转换单层判别键，不污染 WCode 内部共享 schema。
 */
export function decodeWireAppPayload(raw: unknown): DecodedWireAppPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record["zcode_type"] === "string" && record["wcode_type"] === undefined) {
    const { zcode_type: wireType, ...rest } = record;
    const parsed = parseWebRemoteControlAppPayload({
      ...rest,
      wcode_type: wireType,
    });
    return parsed ? { payload: parsed, wireKey: "zcode_type" } : null;
  }
  if (typeof record["wcode_type"] === "string") {
    const parsed = parseWebRemoteControlAppPayload(record);
    return parsed ? { payload: parsed, wireKey: "wcode_type" } : null;
  }
  return null;
}

/**
 * 将 WCode 内部 `WebRemoteControlAppPayload` 编码为对端期望的线协议判别键。
 */
export function encodeWireAppPayload(
  payload: WebRemoteControlAppPayload,
  wireKey: ServerWebRemoteControlWireKey,
): Record<string, unknown> {
  if (wireKey === "wcode_type") {
    return payload as unknown as Record<string, unknown>;
  }
  const record = payload as unknown as Record<string, unknown>;
  const { wcode_type: internalType, ...rest } = record;
  return {
    ...rest,
    zcode_type: internalType,
  };
}

/**
 * 按 `(payload, wireKey)` 固定唯一最终 Relay JSON 与字节长度，确保 meter 与实际发送一致。
 * 使用 WeakMap 绑定 payload 生命周期，累积 ACK 释放后自动回收，不形成第二份重放缓存。
 */
export class WireCompatibleRelayPayloadSerializer {
  private readonly caches: Record<
    ServerWebRemoteControlWireKey,
    WeakMap<object, PreparedWireRelayFrame>
  > = {
    zcode_type: new WeakMap(),
    wcode_type: new WeakMap(),
  };

  prepare(
    payload: WebRemoteControlAppPayload,
    wireKey: ServerWebRemoteControlWireKey,
    clientTimestamp = Math.floor(Date.now() / 1000),
  ): PreparedWireRelayFrame {
    const cache = this.caches[wireKey];
    const cached = cache.get(payload);
    if (cached) return cached;

    const json = JSON.stringify({
      type: "data",
      payload: encodeWireAppPayload(payload, wireKey),
      client_ts: clientTimestamp,
    });
    const prepared: PreparedWireRelayFrame = Object.freeze({
      json,
      bytes: textEncoder.encode(json).byteLength,
    });
    cache.set(payload, prepared);
    return prepared;
  }

  isOversize(prepared: PreparedWireRelayFrame): boolean {
    return prepared.bytes > WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes;
  }
}

export type { WebRemoteControlPayloadSendResult };
