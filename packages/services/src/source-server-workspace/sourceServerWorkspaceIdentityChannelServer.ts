import {
  Event,
  type CancellationToken,
  type IChannelServer,
  type IServerChannel,
} from "@wcode/rpc";
import { ServiceChannels } from "@wcode/shared";
import {
  conversationTopicFrameSchema,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  TopicWireFrameAssembler,
  V4_WIRE_PROTOCOL_VERSION,
  type TopicWireAssemblyFault,
  type TopicWireFrameCandidate,
  workspaceConfigTopic,
  workspaceConfigTopicFrameSchema,
} from "@wcode/shared/wcode-protocol-v4";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("source-server-workspace-identity");

export interface SourceServerWorkspaceIdentityMapping {
  stableIdentity: string;
  canonicalIdentity: string;
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function mapIdentityString(value: string, mappings: ReadonlyMap<string, string>): string {
  const exact = mappings.get(value);
  if (exact) return exact;

  // Bug 原因：V4 workspace topic 把 identity 编码进复合字符串，旧的整串查表无法命中，
  // 导致 stable 订阅收到 canonical topic 后在 ACK barrier 被静默丢弃。这里只解析已登记的
  // 协议 grammar，禁止通用 substring replace 误改用户文本、路径或日志。
  const sessionsWorkspaceIdentity = parseSessionsIndexTopic(value);
  if (sessionsWorkspaceIdentity) {
    const mapped = mappings.get(sessionsWorkspaceIdentity);
    if (mapped) return sessionsIndexTopic(mapped);
  }
  const configWorkspaceIdentity = parseWorkspaceConfigTopic(value);
  if (configWorkspaceIdentity) {
    const mapped = mappings.get(configWorkspaceIdentity);
    if (mapped) return workspaceConfigTopic(mapped);
  }
  return value;
}

function mapValue(value: unknown, mappings: ReadonlyMap<string, string>): unknown {
  if (mappings.size === 0) return value;
  if (typeof value === "string") return mapIdentityString(value, mappings);
  if (Array.isArray(value)) {
    let mapped: unknown[] | null = null;
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const nextItem = mapValue(item, mappings);
      if (nextItem !== item && mapped === null) {
        mapped = value.slice(0, index);
      }
      if (mapped !== null) {
        mapped.push(nextItem);
      }
    }
    return mapped ?? value;
  }
  if (!value || typeof value !== "object") return value;
  // Bug 原因：Host 旧 mapper 对任意 object 执行 Object.entries，顶层 Uint8Array 会退化成
  // 数字键对象，普通 Date/ArrayBuffer 也会丢失运行时语义。Core seam 只遍历 plain record。
  if (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Date ||
    !isPlainRecord(value)
  ) {
    return value;
  }
  const entries = Object.entries(value);
  let mappedEntries: [string, unknown][] | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const [key, item] = entries[index]!;
    const nextItem = mapValue(item, mappings);
    if (nextItem !== item && mappedEntries === null) {
      mappedEntries = entries.slice(0, index);
    }
    if (mappedEntries !== null) {
      mappedEntries.push([key, nextItem]);
    }
  }
  return mappedEntries ? Object.fromEntries(mappedEntries) : value;
}

function isTopicWireCandidate(value: unknown): value is TopicWireFrameCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.kind === "complete" || candidate.kind === "fragment") &&
    typeof candidate.topic === "string" &&
    typeof candidate.subscriptionId === "string" &&
    typeof candidate.logicalFrameId === "string" &&
    typeof candidate.logicalFrameOrdinal === "number"
  );
}

/**
 * Source Server 内部 CLI wire 使用 canonical storage identity；对外 wire 使用 stable identity。
 * logical frame 一旦已分片，必须先有界重组、映射 logical value，再按对外 envelope 重新分片。
 */
function mapTopicWireEvent(
  event: Event<unknown>,
  mapper: SourceServerWorkspaceIdentityMapper,
  createAssembler: () => TopicWireFrameAssembler<unknown>,
): Event<unknown> {
  return (listener) => {
    // 仅在存在实质改写映射时懒创建 assembler，避免本地同值场景白建重组状态机。
    let assembler: TopicWireFrameAssembler<unknown> | null = null;
    const getAssembler = (): TopicWireFrameAssembler<unknown> => {
      if (!assembler) assembler = createAssembler();
      return assembler;
    };
    const emitFault = (fault: TopicWireAssemblyFault): void => {
      // Bug 原因：旧实现把 fault 对应的原始 fragment 直接透传，base64 内仍包含 canonical
      // identity；跨 route expire 还会把同批已完成帧一起丢掉。candidate boundary 允许缺失
      // inner frame，由控制端 owned assembler 产生 typed fault 并启动既有 resync。
      listener(
        mapper.mapOutgoing({
          wireVersion: V4_WIRE_PROTOCOL_VERSION,
          kind: "complete",
          ...(fault.deliveryKind ? { deliveryKind: fault.deliveryKind } : {}),
          logicalFrameId: fault.logicalFrameId,
          logicalFrameOrdinal: fault.logicalFrameOrdinal,
          topic: fault.topic,
          subscriptionId: fault.subscriptionId,
        }),
      );
    };
    return event((value) => {
      // Bugfix(Spec 001 / AC-016)：无实质身份改写映射（所有已登记条目均 canonical === stable）时，
      // 跳过分片重组、Zod 复检、全树深拷贝与重新分片编码，直接零拷贝透传 TopicWireFrame。
      if (!mapper.hasActiveRemap()) {
        listener(value);
        return;
      }
      if (!isTopicWireCandidate(value)) {
        listener(mapper.mapOutgoing(value));
        return;
      }
      const assembled = getAssembler().accept(value);
      for (const item of assembled) {
        if (item.kind === "fault") {
          emitFault(item.fault);
          continue;
        }
        if (item.kind !== "complete") continue;
        const frame = mapper.mapOutgoing(item.frame) as {
          topic: string;
          subscriptionId: string;
        };
        try {
          const wires = encodeTopicWireFrames(frame, {
            deliveryKind: item.deliveryKind,
            topic: frame.topic,
            subscriptionId: frame.subscriptionId,
            logicalFrameId: value.logicalFrameId,
            logicalFrameOrdinal: value.logicalFrameOrdinal,
            measurePhysicalFrameBytes: (wire) =>
              measureTopicNotificationEnvelopeBytes(wire).maxBytes,
          });
          for (const wire of wires) listener(wire);
        } catch (error) {
          // Bug 原因：encode 异常从 Emitter listener 冒泡后会被 stdio transport 当成
          // protocol_parse_error，连带撕掉整个 CLI runtime。映射 seam 只让当前 topic resync。
          log.warn("failed to encode mapped topic frame", {
            topicLength: frame.topic.length,
            subscriptionId: frame.subscriptionId,
            error: error instanceof Error ? error.message : String(error),
          });
          emitFault({
            deliveryKind: item.deliveryKind,
            reasonCode: "proto.frameMappingEncodingFailed",
            logicalFrameId: value.logicalFrameId,
            logicalFrameOrdinal: value.logicalFrameOrdinal,
            topic: frame.topic,
            subscriptionId: frame.subscriptionId,
          });
        }
      }
    });
  };
}

export class SourceServerWorkspaceIdentityMapper {
  private readonly stableToCanonical = new Map<string, string>();
  private readonly canonicalToStable = new Map<string, string>();
  private activeRemap = false;

  public register(mapping: SourceServerWorkspaceIdentityMapping): void {
    const previousCanonical = this.stableToCanonical.get(mapping.stableIdentity);
    if (previousCanonical !== undefined && previousCanonical !== mapping.canonicalIdentity) {
      this.canonicalToStable.delete(previousCanonical);
    }
    const previousStable = this.canonicalToStable.get(mapping.canonicalIdentity);
    if (previousStable !== undefined && previousStable !== mapping.stableIdentity) {
      this.stableToCanonical.delete(previousStable);
    }
    // Bugfix(Spec 001 / AC-016)：node.ts 会为每个已解析的本地工作区调用 onResolved 注册
    // stable === canonical 的同值条目。若直接以 map.size > 0 判定，快路径将永不生效。
    // 同值映射语义恒等，不落入改写表；仅当存在 canonical !== stable 的真实别名时置位 activeRemap。
    if (mapping.stableIdentity === mapping.canonicalIdentity) {
      this.stableToCanonical.delete(mapping.stableIdentity);
      this.canonicalToStable.delete(mapping.canonicalIdentity);
    } else {
      this.stableToCanonical.set(mapping.stableIdentity, mapping.canonicalIdentity);
      this.canonicalToStable.set(mapping.canonicalIdentity, mapping.stableIdentity);
    }
    this.activeRemap = this.stableToCanonical.size > 0 || this.canonicalToStable.size > 0;
  }

  /** 是否存在至少一条 canonical !== stable 的实质身份重映射。 */
  public hasActiveRemap(): boolean {
    return this.activeRemap;
  }

  public mapIncoming<T>(value: T): T {
    if (!this.activeRemap) return value;
    return mapValue(value, this.stableToCanonical) as T;
  }

  public mapOutgoing<T>(value: T): T {
    if (!this.activeRemap) return value;
    return mapValue(value, this.canonicalToStable) as T;
  }
}

class SourceServerWorkspaceIdentityServerChannel<TContext> implements IServerChannel<TContext> {
  public constructor(
    private readonly inner: IServerChannel<TContext>,
    private readonly mapper: SourceServerWorkspaceIdentityMapper,
  ) {}

  public async call<T>(
    context: TContext,
    command: string,
    args?: unknown,
    cancellationToken?: CancellationToken,
  ): Promise<T> {
    const mappedArgs = this.mapper.hasActiveRemap() ? this.mapper.mapIncoming(args) : args;
    const result = await this.inner.call<T>(context, command, mappedArgs, cancellationToken);
    return this.mapper.hasActiveRemap() ? this.mapper.mapOutgoing(result) : result;
  }

  public listen<T>(context: TContext, event: string, arg?: unknown): Event<T> {
    const mappedArg = this.mapper.hasActiveRemap() ? this.mapper.mapIncoming(arg) : arg;
    const innerEvent = this.inner.listen<unknown>(context, event, mappedArg);
    if (event === "onDynamicConversationFrame") {
      return mapTopicWireEvent(
        innerEvent,
        this.mapper,
        () => new TopicWireFrameAssembler(conversationTopicFrameSchema),
      ) as Event<T>;
    }
    if (event === "onDynamicSessionsIndexFrame") {
      return mapTopicWireEvent(
        innerEvent,
        this.mapper,
        () => new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema),
      ) as Event<T>;
    }
    if (event === "onDynamicWorkspaceConfigFrame") {
      return mapTopicWireEvent(
        innerEvent,
        this.mapper,
        () => new TopicWireFrameAssembler(workspaceConfigTopicFrameSchema),
      ) as Event<T>;
    }
    return Event.map(innerEvent, (value) =>
      this.mapper.hasActiveRemap() ? this.mapper.mapOutgoing(value) : value,
    ) as Event<T>;
  }
}

/**
 * 远端 Core 唯一 workspace identity 映射 seam。
 *
 * source-server-workspace channel 返回真实 canonical key 供迁移诊断；其它业务 channel
 * 只观察控制端 stable identity，远端实现只观察 canonical storage key。
 */
export class SourceServerWorkspaceIdentityChannelServer<
  TContext = string,
> implements IChannelServer<TContext> {
  public constructor(
    private readonly inner: IChannelServer<TContext>,
    private readonly mapper: SourceServerWorkspaceIdentityMapper,
  ) {}

  public registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    this.inner.registerChannel(
      channelName,
      channelName === ServiceChannels.SourceServerWorkspace
        ? channel
        : new SourceServerWorkspaceIdentityServerChannel(channel, this.mapper),
    );
  }

  public ready(): void {
    this.inner.ready?.();
  }
}
