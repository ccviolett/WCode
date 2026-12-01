import type { SessionEventStorePort, SessionEventStoreStats } from "../interfaces/session.port.js";
import type { SessionId } from "../interfaces/shared.js";
import type { SessionEvent } from "./session.events.js";
import {
  compactWorkflowProgressEvents,
  createSessionEventRetentionPolicy,
  isTransientSessionEvent,
  isWorkflowProgressSessionEvent,
  SEALED_TURN_TRANSIENT_GRACE_MS,
  slimRetainedModelRequest,
  WORKFLOW_PROGRESS_RETENTION_LIMIT,
  type SessionEventRetentionMode,
  type SessionEventRetentionPolicy,
} from "./session-event-retention.js";

/** 追加热点内的迟滞余量：每攒满一批超出部分再压实一次，保持 append 为均摊 O(1)。 */
const WORKFLOW_PROGRESS_COMPACT_SLACK = 64;

export interface InMemorySessionEventStoreOptions {
  /** 默认 `turn-window`；`unbounded` 供回滚与对照测试。也可注入自定义策略工厂（按 session 创建）。 */
  retention?: SessionEventRetentionMode | (() => SessionEventRetentionPolicy);
  /**
   * 单会话内存驻留的 `DynamicWorkflowRunProgress` 上界；
   * 默认在 `unbounded` 模式下为 `Infinity`，其余模式为 `WORKFLOW_PROGRESS_RETENTION_LIMIT` (512)。
   */
  maxWorkflowProgressEvents?: number;
  /** 供测试注入的时钟；生产用 Date.now。 */
  now?: () => number;
}

interface SessionEventState {
  events: SessionEvent[];
  latestSequenceNumber: number;
  policy: SessionEventRetentionPolicy;
  evictedEvents: number;
  workflowProgressCount: number;
}

function resolveWorkflowProgressLimit(
  retention: SessionEventRetentionMode | (() => SessionEventRetentionPolicy),
  explicitLimit: number | undefined,
): number {
  if (explicitLimit === undefined) {
    return retention === "unbounded" ? Number.POSITIVE_INFINITY : WORKFLOW_PROGRESS_RETENTION_LIMIT;
  }
  if (explicitLimit === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(explicitLimit) || explicitLimit < 0) {
    throw new RangeError(
      "maxWorkflowProgressEvents must be a non-negative finite number or Infinity",
    );
  }
  return Math.floor(explicitLimit);
}

/**
 * 进程内 session event store。
 *
 * 它是 live / replay / snapshot 序号的唯一来源，因此所有事件都经 `append` 分配 seq；
 * 但瞬态事件只按 turn 窗口驻留，已完成并被下一 turn 取代的桶会从内存淘汰。
 * `DynamicWorkflowRunProgress` 已有 SQLite `dwf_event` 持久化真相源，内存同样按上界压实。
 * append 若每次全量拷贝数组且永不淘汰，长会话内存就会按 token / 并发工作流数线性增长。
 */
export class InMemorySessionEventStore implements SessionEventStorePort {
  private readonly sessions = new Map<SessionId, SessionEventState>();
  private readonly createPolicy: () => SessionEventRetentionPolicy;
  private readonly maxWorkflowProgressEvents: number;
  private readonly now: () => number;

  constructor(options: InMemorySessionEventStoreOptions = {}) {
    const retention = options.retention ?? "turn-window";
    this.createPolicy =
      typeof retention === "function"
        ? retention
        : () => createSessionEventRetentionPolicy(retention);
    this.maxWorkflowProgressEvents = resolveWorkflowProgressLimit(
      retention,
      options.maxWorkflowProgressEvents,
    );
    this.now = options.now ?? (() => Date.now());
  }

  private stateFor(sessionId: SessionId): SessionEventState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        events: [],
        latestSequenceNumber: 0,
        policy: this.createPolicy(),
        evictedEvents: 0,
        workflowProgressCount: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  async append(event: SessionEvent): Promise<SessionEvent> {
    const state = this.stateFor(event.sessionId);
    const sequenceNumber =
      event.sequenceNumber > 0 ? event.sequenceNumber : state.latestSequenceNumber + 1;
    // 计数器只增不减：淘汰不能让后续 getLatestSequenceNumber()+1 生成重复 seq。
    state.latestSequenceNumber = Math.max(state.latestSequenceNumber, sequenceNumber);
    const storedEvent = { ...event, sequenceNumber };
    state.events.push(storedEvent);
    if (isWorkflowProgressSessionEvent(storedEvent)) {
      state.workflowProgressCount += 1;
      if (
        Number.isFinite(this.maxWorkflowProgressEvents) &&
        state.workflowProgressCount >
          this.maxWorkflowProgressEvents + WORKFLOW_PROGRESS_COMPACT_SLACK
      ) {
        this.compactWorkflowProgress(state);
      }
    }
    const evictTurnIds = state.policy.onAppend(storedEvent, this.now());
    if (evictTurnIds.length > 0) {
      this.evictTransientEvents(state, new Set(evictTurnIds));
    }
    return storedEvent;
  }

  /**
   * 时间兜底（由 60s 低频 tick 调用）：淘汰结束超过 grace 且没有后继 turn 的 sealed turn 的瞬态事件，
   * 并顺带压实超出上界的 `DynamicWorkflowRunProgress` 进度事件。
   * 覆盖 subagent 子 session 这类一次性 session。返回本次淘汰条数。
   */
  pruneTransientEvents(
    nowMs: number = this.now(),
    graceMs: number = SEALED_TURN_TRANSIENT_GRACE_MS,
  ): number {
    let evicted = 0;
    for (const state of this.sessions.values()) {
      evicted += this.compactWorkflowProgress(state);
      const expired = state.policy.collectExpired(nowMs, graceMs);
      if (expired.length === 0) {
        continue;
      }
      const before = state.evictedEvents;
      this.evictTransientEvents(state, new Set(expired));
      evicted += state.evictedEvents - before;
    }
    return evicted;
  }

  private compactWorkflowProgress(state: SessionEventState): number {
    if (
      !Number.isFinite(this.maxWorkflowProgressEvents) ||
      state.workflowProgressCount <= this.maxWorkflowProgressEvents
    ) {
      return 0;
    }
    const result = compactWorkflowProgressEvents(state.events, this.maxWorkflowProgressEvents);
    state.events = result.events;
    state.evictedEvents += result.evicted;
    state.workflowProgressCount = Math.max(0, state.workflowProgressCount - result.evicted);
    return result.evicted;
  }

  private evictTransientEvents(state: SessionEventState, turnIds: ReadonlySet<string>): void {
    const retained: SessionEvent[] = [];
    for (const event of state.events) {
      if (isTransientSessionEvent(event) && event.turnId && turnIds.has(event.turnId)) {
        state.evictedEvents += 1;
        continue;
      }
      // 同一淘汰节拍：已 sealed 且已持久化的 turn，其 model_request 只需保留元数据。
      retained.push(
        event.turnId && turnIds.has(event.turnId) ? slimRetainedModelRequest(event) : event,
      );
    }
    state.events = retained;
  }

  async getEvents(sessionId: SessionId): Promise<SessionEvent[]> {
    const state = this.sessions.get(sessionId);
    if (!state) return [];
    this.compactWorkflowProgress(state);
    return [...state.events];
  }

  async getEventsAfter(sessionId: SessionId, sequenceNumber: number): Promise<SessionEvent[]> {
    const state = this.sessions.get(sessionId);
    if (!state) return [];
    this.compactWorkflowProgress(state);
    return state.events.filter((event) => event.sequenceNumber > sequenceNumber);
  }

  async getLatestSequenceNumber(sessionId: SessionId): Promise<number> {
    return this.sessions.get(sessionId)?.latestSequenceNumber ?? 0;
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /** 供内存诊断日志读取驻留规模；若存在未压实的超限工作流进度，先压实再统计。 */
  getStats(): SessionEventStoreStats {
    let events = 0;
    let evictedEvents = 0;
    let retainedTransient = 0;
    for (const state of this.sessions.values()) {
      this.compactWorkflowProgress(state);
      events += state.events.length;
      evictedEvents += state.evictedEvents;
      for (const event of state.events) {
        if (isTransientSessionEvent(event)) {
          retainedTransient += 1;
        }
      }
    }
    return { sessions: this.sessions.size, events, evictedEvents, retainedTransient };
  }
}

export function createInMemorySessionEventStore(
  options?: InMemorySessionEventStoreOptions,
): InMemorySessionEventStore {
  return new InMemorySessionEventStore(options);
}
