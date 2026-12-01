import { describe, expect, it } from "vitest";

import {
  compactWorkflowProgressEvents,
  createSessionEventRetentionPolicy,
  isTransientSessionEvent,
  isWorkflowProgressSessionEvent,
  SessionEventType,
  TRANSIENT_SESSION_EVENT_TYPES,
  WORKFLOW_PROGRESS_RETENTION_LIMIT,
  type SessionEvent,
} from "../src/index.js";

const ev = (type: SessionEventType, turnId?: string) => ({ type, turnId });

describe("session event retention policy", () => {
  it("RET-001 turn-window：turn 结束只 seal，下一 turn 开始才淘汰上一 turn", () => {
    const policy = createSessionEventRetentionPolicy("turn-window");
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t1"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.ModelStreaming, "t1"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.ModelComplete, "t1"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.TurnComplete, "t1"), 0)).toEqual([]);
    // 仍在滞后窗口内：不淘汰。
    expect(policy.onAppend(ev(SessionEventType.SessionTitleUpdated, "t1"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t2"), 0)).toEqual(["t1"]);
    expect(policy.onAppend(ev(SessionEventType.TurnError, "t2"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t3"), 0)).toEqual(["t2"]);
  });

  it("RET-001 rewind 不触发淘汰；无 turnId 的事件不参与", () => {
    const policy = createSessionEventRetentionPolicy("turn-window");
    policy.onAppend(ev(SessionEventType.TurnStarted, "t1"), 0);
    policy.onAppend(ev(SessionEventType.TurnComplete, "t1"), 0);
    policy.onAppend(ev(SessionEventType.TurnStarted, "t2"), 0);
    policy.onAppend(ev(SessionEventType.TurnComplete, "t2"), 0);
    expect(policy.onAppend(ev(SessionEventType.RewindTriggered, "t2"), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted), 0)).toEqual([]);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t3"), 0)).toEqual(["t2"]);
  });

  it("unbounded 永不淘汰", () => {
    const policy = createSessionEventRetentionPolicy("unbounded");
    policy.onAppend(ev(SessionEventType.TurnStarted, "t1"), 0);
    policy.onAppend(ev(SessionEventType.TurnComplete, "t1"), 0);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t2"), 0)).toEqual([]);
  });

  it("瞬态集合是与消息流同频的四类事件，且 reducer 不消费它们", () => {
    expect([...TRANSIENT_SESSION_EVENT_TYPES].sort()).toEqual(
      [
        SessionEventType.ModelStreaming,
        SessionEventType.ToolCallProgress,
        SessionEventType.StreamingToolLedgerUpdated,
        SessionEventType.ModelNetworkStatus,
      ].sort(),
    );
    expect(isTransientSessionEvent({ type: SessionEventType.ModelStreaming })).toBe(true);
    expect(isTransientSessionEvent({ type: SessionEventType.ModelComplete })).toBe(false);
  });
});

describe("session event retention policy · 时间兜底", () => {
  it("RET-008 sealed turn 超过 grace 且没有后继 turn 时由 collectExpired 交出；一次性 subagent 子 session 场景", () => {
    const policy = createSessionEventRetentionPolicy("turn-window");
    policy.onAppend(ev(SessionEventType.TurnStarted, "child"), 0);
    policy.onAppend(ev(SessionEventType.ModelStreaming, "child"), 1_000);
    policy.onAppend(ev(SessionEventType.TurnComplete, "child"), 10_000);
    expect(policy.collectExpired(60_000, 120_000)).toEqual([]);
    expect(policy.collectExpired(130_000, 120_000)).toEqual(["child"]);
    // 交出后不再重复交出。
    expect(policy.collectExpired(200_000, 120_000)).toEqual([]);
  });

  it("RET-008 后继 turn 先到时按 turn 窗口淘汰，时间兜底不再重复", () => {
    const policy = createSessionEventRetentionPolicy("turn-window");
    policy.onAppend(ev(SessionEventType.TurnStarted, "t1"), 0);
    policy.onAppend(ev(SessionEventType.TurnComplete, "t1"), 5_000);
    expect(policy.onAppend(ev(SessionEventType.TurnStarted, "t2"), 6_000)).toEqual(["t1"]);
    expect(policy.collectExpired(500_000, 120_000)).toEqual([]);
  });

  it("unbounded 的时间兜底恒为空", () => {
    const policy = createSessionEventRetentionPolicy("unbounded");
    policy.onAppend(ev(SessionEventType.TurnStarted, "t1"), 0);
    policy.onAppend(ev(SessionEventType.TurnComplete, "t1"), 1);
    expect(policy.collectExpired(1_000_000, 0)).toEqual([]);
  });
});

describe("session event retention · DynamicWorkflowRunProgress 有界压缩", () => {
  function progressEvent(seq: number, runId: string, eventType: string): SessionEvent {
    return {
      id: `evt_${seq}`,
      sessionId: "sess_1",
      type: SessionEventType.DynamicWorkflowRunProgress,
      timestamp: new Date(seq),
      traceId: "trace",
      sequenceNumber: seq,
      payload: { runId, eventType, sequence: seq, payload: {} },
    } as unknown as SessionEvent;
  }

  function nonProgressEvent(seq: number, type = SessionEventType.TurnStarted): SessionEvent {
    return {
      id: `evt_${seq}`,
      sessionId: "sess_1",
      type,
      timestamp: new Date(seq),
      traceId: "trace",
      sequenceNumber: seq,
      payload: {},
    } as unknown as SessionEvent;
  }

  it("优先整 run 淘汰最旧已结算 run，保留活跃 run 与全部非进度事件", () => {
    expect(WORKFLOW_PROGRESS_RETENTION_LIMIT).toBe(512);
    const events: SessionEvent[] = [
      nonProgressEvent(1, SessionEventType.SessionCreated),
      progressEvent(2, "run-settled-1", "run-started"),
      progressEvent(3, "run-settled-1", "node-queued"),
      progressEvent(4, "run-settled-1", "run-settled"),
      progressEvent(5, "run-active", "run-started"),
      progressEvent(6, "run-active", "node-queued"),
      progressEvent(7, "run-active", "node-executing"),
      nonProgressEvent(8, SessionEventType.TurnComplete),
    ];

    const compacted = compactWorkflowProgressEvents(events, 4);
    expect(isWorkflowProgressSessionEvent(events[1]!)).toBe(true);
    expect(isWorkflowProgressSessionEvent(events[0]!)).toBe(false);
    expect(compacted.evicted).toBe(3);
    // 已结算的 run-settled-1 被整 run 清除（不留半截事件干扰 excludeRunIds），活跃 run 与非进度事件全保留。
    expect(compacted.events.map((item) => item.sequenceNumber)).toEqual([1, 5, 6, 7, 8]);
  });

  it("已结算后又 resume 的 run 视为活跃 run，不优先整 run 淘汰", () => {
    const events: SessionEvent[] = [
      progressEvent(1, "run-resumed", "run-started"),
      progressEvent(2, "run-resumed", "run-settled"),
      progressEvent(3, "run-settled-later", "run-started"),
      progressEvent(4, "run-settled-later", "run-settled"),
      progressEvent(5, "run-resumed", "run-started"),
      progressEvent(6, "run-resumed", "node-queued"),
    ];
    const compacted = compactWorkflowProgressEvents(events, 4);
    expect(compacted.evicted).toBe(2);
    expect(compacted.events.map((item) => item.sequenceNumber)).toEqual([1, 2, 5, 6]);
  });

  it("活跃 run 自身超限时按 FIFO 保留最新滑动尾，Infinity 不淘汰", () => {
    const events = Array.from({ length: 10 }, (_, idx) =>
      progressEvent(idx + 1, "run-huge", "node-progress"),
    );
    expect(compactWorkflowProgressEvents(events, Number.POSITIVE_INFINITY).evicted).toBe(0);

    const compacted = compactWorkflowProgressEvents(events, 3);
    expect(compacted.evicted).toBe(7);
    expect(compacted.events.map((item) => item.sequenceNumber)).toEqual([8, 9, 10]);
  });
});
