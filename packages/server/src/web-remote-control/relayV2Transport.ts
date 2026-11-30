import WebSocket, { type RawData } from "ws";
import {
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  type WebRemoteControlAppPayload,
} from "@wcode/shared";
import {
  WEB_REMOTE_CONTROL_V2_HEARTBEAT_ACK_TIMEOUT_MS,
  WebRemoteControlV2ConnectionError,
  WebRemoteControlV2Heartbeat,
  WebRemoteControlV2RetryPolicy,
  parseWebRemoteControlRelayV2IncomingMessage,
  type WebRemoteControlRelayV2IncomingMessage,
  type WebRemoteControlRelayV2Meta,
  type WebRemoteControlRelayV2OutgoingMessage,
} from "@wcode/shared/web-remote-relay";
import type { ServerWebRemoteControlLogger, ServerWebRemoteControlWireKey } from "./contract.js";
import {
  WireCompatibleRelayPayloadSerializer,
  decodeWireAppPayload,
  type WebRemoteControlPayloadSendResult,
} from "./wireCompat.js";

export type RelayV2DeviceTransportState =
  | "idle"
  | "connecting"
  | "authenticating"
  | "waiting_terminal"
  | "paired"
  | "kicked"
  | "error";

export interface RelayV2DeviceTransportOptions {
  relayWsUrl: string;
  deviceMid: string;
  meta: WebRemoteControlRelayV2Meta;
  defaultWireKey: ServerWebRemoteControlWireKey;
  resolveDeviceSid: (signal: AbortSignal, forceReregister: boolean) => Promise<string>;
  getToken: (signal: AbortSignal) => Promise<string>;
  createWebSocket?: (url: URL) => WebSocket;
  now?: () => number;
  logger: ServerWebRemoteControlLogger;
  onStateChange: (
    state: RelayV2DeviceTransportState,
    detail?: {
      deviceSid?: string;
      terminalSid?: string;
      reason?: "auth-required" | "relay-unavailable" | "session-conflict";
    },
  ) => void;
  onSendReady?: () => void;
  onAppPayload: (payload: WebRemoteControlAppPayload) => void;
  onRawTransportFault?: (reasonCode: string) => void;
}

function rawBytes(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function rawByteLength(raw: RawData): number {
  if (Array.isArray(raw)) {
    return raw.reduce((sum, part) => sum + part.byteLength, 0);
  }
  return raw.byteLength;
}

/**
 * Relay V2 device 侧 WebSocket 传输状态机。
 * 独占 socket、心跳、退避与 wireKey 兼容翻译；日志绝不输出 JWT 或一次性 token。
 */
export class RelayV2DeviceTransport {
  private socket?: WebSocket;
  private state: RelayV2DeviceTransportState = "idle";
  private controller?: AbortController;
  private generation = 0;
  private deviceSid?: string;
  private authenticated = false;
  private registrationRetried = false;
  private registrationPending = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private activeWireKey: ServerWebRemoteControlWireKey;
  private readonly retry: WebRemoteControlV2RetryPolicy;
  private readonly heartbeat: WebRemoteControlV2Heartbeat;
  private readonly serializer = new WireCompatibleRelayPayloadSerializer();
  private readonly now: () => number;

  constructor(private readonly options: RelayV2DeviceTransportOptions) {
    this.activeWireKey = options.defaultWireKey;
    this.now = options.now ?? (() => Date.now());
    this.retry = new WebRemoteControlV2RetryPolicy();
    this.heartbeat = new WebRemoteControlV2Heartbeat(
      () =>
        this.sendControl({
          type: "pair_status_query",
          client_ts: Math.floor(this.now() / 1000),
        }),
      () => this.scheduleReconnect(),
    );
  }

  getWireKey(): ServerWebRemoteControlWireKey {
    return this.activeWireKey;
  }

  start(): void {
    if (this.controller) return;
    this.controller = new AbortController();
    void this.connect();
  }

  dispose(): void {
    this.generation += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.closeSocket();
    this.controller?.abort();
    this.controller = undefined;
    this.setState("idle");
  }

  measurePayloadBytes(payload: WebRemoteControlAppPayload): number {
    return this.serializer.prepare(payload, this.activeWireKey, Math.floor(this.now() / 1000))
      .bytes;
  }

  sendPayloadResult(payload: WebRemoteControlAppPayload): WebRemoteControlPayloadSendResult {
    const prepared = this.serializer.prepare(
      payload,
      this.activeWireKey,
      Math.floor(this.now() / 1000),
    );
    if (this.serializer.isOversize(prepared)) {
      return {
        kind: "oversize",
        bytes: prepared.bytes,
        maxBytes: WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes,
      };
    }
    if (this.state !== "paired" || this.socket?.readyState !== WebSocket.OPEN) {
      return { kind: "unavailable" };
    }
    this.socket.send(prepared.json);
    return { kind: "sent", bytes: prepared.bytes };
  }

  private setState(
    nextState: RelayV2DeviceTransportState,
    detail?: {
      deviceSid?: string;
      terminalSid?: string;
      reason?: "auth-required" | "relay-unavailable" | "session-conflict";
    },
  ): void {
    this.state = nextState;
    this.options.onStateChange(nextState, {
      ...(this.deviceSid ? { deviceSid: this.deviceSid } : {}),
      ...detail,
    });
  }

  private sendControl(message: WebRemoteControlRelayV2OutgoingMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(message));
  }

  private closeSocket(): void {
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
    this.heartbeat.stop();
    this.authenticated = false;
    const current = this.socket;
    this.socket = undefined;
    if (!current) return;
    current.removeAllListeners();
    try {
      if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
        current.close();
      }
    } catch {
      // 关闭旧连接失败不阻断重连
    }
  }

  private async connect(): Promise<void> {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted) return;
    this.closeSocket();
    const generation = ++this.generation;
    this.setState("connecting");

    try {
      if (!this.deviceSid || this.registrationPending) {
        const sid = await this.options.resolveDeviceSid(signal, this.registrationPending);
        if (signal.aborted || generation !== this.generation) return;
        this.deviceSid = sid;
        this.registrationPending = false;
      }
      const deviceSid = this.deviceSid;
      const token = await this.options.getToken(signal);
      if (signal.aborted || generation !== this.generation) return;

      const wsUrl = new URL(this.options.relayWsUrl);
      wsUrl.searchParams.set("token", token);
      wsUrl.searchParams.set("mid", this.options.deviceMid);

      const socket =
        this.options.createWebSocket?.(wsUrl) ?? new WebSocket(wsUrl, { perMessageDeflate: true });
      this.socket = socket;
      this.handshakeTimer = setTimeout(
        () => this.scheduleReconnect(),
        WEB_REMOTE_CONTROL_V2_HEARTBEAT_ACK_TIMEOUT_MS,
      );

      socket.on("open", () => {
        if (socket !== this.socket || generation !== this.generation) return;
        this.setState("authenticating");
        this.sendControl({
          type: "auth_init",
          device_sid: deviceSid,
          meta: this.options.meta,
          client_ts: Math.floor(this.now() / 1000),
        });
      });

      socket.on("message", (raw, isBinary) => {
        if (socket !== this.socket || generation !== this.generation || isBinary) return;
        if (rawByteLength(raw) > WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes) {
          this.options.onRawTransportFault?.("remote.rpcFrame.envelopeTooLarge");
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBytes(raw).toString("utf8"));
        } catch {
          return;
        }
        const message = parseWebRemoteControlRelayV2IncomingMessage(parsedJson);
        if (message) {
          this.handleMessage(message);
        }
      });

      socket.on("error", () => {
        if (socket === this.socket && generation === this.generation) {
          this.options.logger.warn("[web-remote-control] Relay V2 socket error");
        }
      });

      socket.on("close", () => {
        if (socket !== this.socket || generation !== this.generation) return;
        this.closeSocket();
        if (this.state === "error" || this.state === "kicked" || this.state === "idle") {
          return;
        }
        this.scheduleReconnect();
      });
    } catch (error) {
      if (signal.aborted || generation !== this.generation) return;
      if (error instanceof WebRemoteControlV2ConnectionError) {
        if (error.reason === "auth-required") {
          this.closeSocket();
          this.setState("error", { reason: "auth-required" });
          return;
        }
        if (!error.retryable) {
          this.closeSocket();
          this.setState("error", { reason: "relay-unavailable" });
          return;
        }
      }
      this.scheduleReconnect();
    }
  }

  private handleMessage(message: WebRemoteControlRelayV2IncomingMessage): void {
    switch (message.type) {
      case "auth_ack": {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = undefined;
        this.authenticated = true;
        this.deviceSid = message.device_sid;
        this.retry.acknowledged();
        this.heartbeat.acknowledged();
        const nextState = message.pair_status === "matched" ? "paired" : "waiting_terminal";
        this.setState(nextState, {
          deviceSid: message.device_sid,
          ...(message.terminal_sid ? { terminalSid: message.terminal_sid } : {}),
        });
        if (nextState === "paired") {
          this.options.onSendReady?.();
        }
        return;
      }
      case "pair_status_ack": {
        if (!this.authenticated) return;
        this.heartbeat.acknowledged();
        const nextState = message.pair_status === "matched" ? "paired" : "waiting_terminal";
        if (nextState === "paired") {
          this.retry.acknowledged();
        }
        this.setState(
          nextState,
          message.terminal_sid ? { terminalSid: message.terminal_sid } : undefined,
        );
        if (nextState === "paired") {
          this.options.onSendReady?.();
        }
        return;
      }
      case "data": {
        if (!this.authenticated) return;
        const decoded = decodeWireAppPayload(message.payload);
        if (!decoded) {
          this.options.logger.warn(
            "[web-remote-control] Ignored unrecognized Relay V2 app payload",
          );
          return;
        }
        this.activeWireKey = decoded.wireKey;
        this.options.onAppPayload(decoded.payload);
        return;
      }
      case "error": {
        this.handleRelayError(message.code);
        return;
      }
    }
  }

  private handleRelayError(
    code: "AUTH_FAILED" | "WRONG_PARAM" | "KICKED" | "INTERNAL" | "DEVICE_OFFLINE",
  ): void {
    if (code === "AUTH_FAILED") {
      this.closeSocket();
      if (!this.authenticated && !this.registrationRetried) {
        this.registrationRetried = true;
        this.registrationPending = true;
        this.scheduleReconnect(0);
        return;
      }
      this.setState("error", { reason: "relay-unavailable" });
      return;
    }

    if (code === "WRONG_PARAM") {
      this.closeSocket();
      this.setState("error", { reason: "relay-unavailable" });
      return;
    }

    if (code === "KICKED") {
      this.closeSocket();
      const delayMs = this.retry.kickedDelay(this.now());
      if (delayMs === null) {
        this.setState("kicked", { reason: "session-conflict" });
        return;
      }
      this.scheduleReconnect(delayMs);
      return;
    }

    // INTERNAL / DEVICE_OFFLINE -> 走常规重连打散与退避
    this.closeSocket();
    this.scheduleReconnect();
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted) return;
    if (this.state === "idle" || this.state === "error" || this.state === "kicked") {
      return;
    }
    this.closeSocket();
    clearTimeout(this.reconnectTimer);
    const delayMs = explicitDelayMs ?? this.retry.nextDelay();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delayMs);
  }
}
