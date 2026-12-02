import { useCallback, useRef, useSyncExternalStore } from "react";
import type { ConversationRow, WorkflowRunState } from "@wcode/shared/wcode-protocol-v4";
import type { WorkflowRunCardSummary } from "@/ToolCallBlocks/shared.js";
import {
  getConversationRowsPartition,
  type ConversationProjectionStore,
  type ConversationStoreState,
} from "@/v4/conversationProjectionStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import {
  getWorkflowRunsIndex,
  selectWorkflowJoinRowsInPartition,
  workflowRunPendingQuestionIds,
  workflowRunToCardSummary,
} from "@/v4/workflowRunCardJoin.js";
import { workflowRunDirectoryRefreshKey } from "@/v4/workflowRunDirectoryModel.js";

const CLOSED_STATE: ConversationStoreState = {
  status: "closed",
  snapshot: null,
  subscriptionId: null,
  lastError: null,
  optimisticCommands: [],
  editPresentation: null,
  loadingOlder: false,
  sessionPlans: [],
  planDirectoryRevision: 0,
  plansLoading: false,
  turnNavigatorDirectoryRevision: 0,
};

const NOOP_UNSUBSCRIBE = () => {};

function identityStoreState(state: ConversationStoreState): ConversationStoreState {
  return state;
}

/**
 * 比较两份 store 状态是否在「排除高频 workflowRuns 与单调 seq」后完全等价（Spec 001 AC-006）。
 *
 * 根因：纯 `workflowRun.updated` 帧只推进 `snapshot.seq` 与 `snapshot.workflowRuns`，
 * 其余所有字段（rows/control/queue/plan/goal/subagents/config 等）保持引用不变。
 * `SessionPane` 使用此比较函数订阅后，单个 DWF 的进度增量不再触发 `SessionPane` 与 `ConversationTimeline` 重渲染。
 */
function isStoreStateEqualIgnoringWorkflowRuns(
  previous: ConversationStoreState,
  next: ConversationStoreState,
): boolean {
  if (Object.is(previous, next)) return true;
  if (
    previous.status !== next.status ||
    previous.lifecycle !== next.lifecycle ||
    previous.projectionReady !== next.projectionReady ||
    previous.subscriptionId !== next.subscriptionId ||
    previous.lastError !== next.lastError ||
    previous.openTiming !== next.openTiming ||
    previous.rendererTiming !== next.rendererTiming ||
    previous.optimisticCommands !== next.optimisticCommands ||
    previous.editPresentation !== next.editPresentation ||
    previous.loadingOlder !== next.loadingOlder ||
    previous.sessionPlans !== next.sessionPlans ||
    previous.planDirectoryRevision !== next.planDirectoryRevision ||
    previous.plansLoading !== next.plansLoading ||
    previous.turnNavigatorDirectoryRevision !== next.turnNavigatorDirectoryRevision
  ) {
    return false;
  }
  if (Object.is(previous.snapshot, next.snapshot)) return true;
  if (!previous.snapshot || !next.snapshot) return false;
  const prevSnap = previous.snapshot as unknown as Record<string, unknown>;
  const nextSnap = next.snapshot as unknown as Record<string, unknown>;
  const prevKeys = Object.keys(prevSnap);
  const nextKeys = Object.keys(nextSnap);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (key === "seq" || key === "workflowRuns") continue;
    if (!Object.is(prevSnap[key], nextSnap[key])) return false;
  }
  for (const key of nextKeys) {
    if (key === "seq" || key === "workflowRuns") continue;
    if (!(key in prevSnap)) return false;
  }
  return true;
}

/** 订阅 per-session projection store（useSyncExternalStore，row 级 selector 在组件内再做）。 */
export function useConversationProjection(lease: SessionLease | null): ConversationStoreState {
  const store = lease?.store ?? null;
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? NOOP_UNSUBSCRIBE,
    [store],
  );
  const getSnapshot = useCallback(() => store?.getState() ?? CLOSED_STATE, [store]);
  return useSyncExternalStore(subscribe, getSnapshot, () => CLOSED_STATE);
}

/**
 * 带精确 selector 与相等性判定的 store 订阅 hook（Spec 001 AC-006）。
 *
 * `store === null` 时不注册任何 listener，保证无关行与非工作流工具卡零订阅开销。
 */
export function useConversationProjectionSelector<T>(
  store: ConversationProjectionStore | null,
  selector: (state: ConversationStoreState) => T,
  isEqual: (previous: T, next: T) => boolean = Object.is,
): T {
  const selectionRef = useRef<{
    state: ConversationStoreState;
    selector: (state: ConversationStoreState) => T;
    value: T;
  } | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? NOOP_UNSUBSCRIBE,
    [store],
  );

  const getSnapshot = useCallback(() => {
    const nextState = store?.getState() ?? CLOSED_STATE;
    const cached = selectionRef.current;
    if (
      cached !== null &&
      Object.is(cached.state, nextState) &&
      Object.is(cached.selector, selector)
    ) {
      return cached.value;
    }
    const nextValue = selector(nextState);
    if (cached !== null && isEqual(cached.value, nextValue)) {
      selectionRef.current = { state: nextState, selector, value: cached.value };
      return cached.value;
    }
    selectionRef.current = { state: nextState, selector, value: nextValue };
    return nextValue;
  }, [isEqual, selector, store]);

  const getServerSnapshot = useCallback(() => selector(CLOSED_STATE), [selector]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * 供 `SessionPane` 使用的会话投影订阅：忽略纯 `workflowRuns` 进度更新，
 * 避免单个 DWF 进度事件触发整页 `SessionPane` 与 `ConversationTimeline` 重渲染。
 */
export function useConversationProjectionWithoutWorkflowRuns(
  lease: SessionLease | null,
): ConversationStoreState {
  return useConversationProjectionSelector(
    lease?.store ?? null,
    identityStoreState,
    isStoreStateEqualIgnoringWorkflowRuns,
  );
}

const selectWorkflowRuns = (
  state: ConversationStoreState,
): readonly WorkflowRunState[] | undefined => state.snapshot?.workflowRuns?.runs;

const EMPTY_WORKFLOW_JOIN_ROWS: readonly ConversationRow[] = [];

function isSameRowArray(
  left: readonly ConversationRow[],
  right: readonly ConversationRow[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const selectWorkflowJoinRowsFromState = (
  state: ConversationStoreState,
): readonly ConversationRow[] => {
  const rowsWindow = state.snapshot?.rows.window;
  if (!rowsWindow || rowsWindow.length === 0) return EMPTY_WORKFLOW_JOIN_ROWS;
  const selected = selectWorkflowJoinRowsInPartition(getConversationRowsPartition(rowsWindow));
  return selected.length === 0 ? EMPTY_WORKFLOW_JOIN_ROWS : selected;
};

/**
 * 订阅与动态工作流图/补全/保存/中枢启动相关的行子集（STF08）：
 * 普通正文流式帧与其他并发 run 的进度更新均不改变返回值引用，避免详情/脚本侧板整表重扫。
 */
export function useWorkflowJoinRows(
  store: ConversationProjectionStore | null,
): readonly ConversationRow[] {
  return useConversationProjectionSelector(store, selectWorkflowJoinRowsFromState, isSameRowArray);
}

/** 订阅当前会话的 `workflowRuns.runs` 数组（用于状态面板 / 目录页）。 */
export function useWorkflowRuns(
  store: ConversationProjectionStore | null,
): readonly WorkflowRunState[] | undefined {
  return useConversationProjectionSelector(store, selectWorkflowRuns);
}

const selectWorkflowRunDirectoryRefreshKey = (state: ConversationStoreState): string =>
  workflowRunDirectoryRefreshKey(state.snapshot?.workflowRuns?.runs);

/** 仅在 run 数量或终态数量变化时更新，避免节点进度事件触发目录组件重渲染。 */
export function useWorkflowRunDirectoryRefreshKey(
  store: ConversationProjectionStore | null,
): string {
  return useConversationProjectionSelector(store, selectWorkflowRunDirectoryRefreshKey);
}

/** 按 `runId` 精确订阅单条 `WorkflowRunState`（Object.is 引用比较，不跨卡波及）。 */
export function useWorkflowRunByRunId(
  store: ConversationProjectionStore | null,
  runId: string | undefined,
): WorkflowRunState | undefined {
  const selector = useCallback(
    (state: ConversationStoreState): WorkflowRunState | undefined =>
      runId === undefined
        ? undefined
        : getWorkflowRunsIndex(state.snapshot?.workflowRuns?.runs).byRunId.get(runId),
    [runId],
  );
  return useConversationProjectionSelector(runId === undefined ? null : store, selector);
}

/** 按 `toolCallId` 精确订阅单条 `WorkflowRunState`（Object.is 引用比较）。 */
export function useWorkflowRunByToolCallId(
  store: ConversationProjectionStore | null,
  toolCallId: string | undefined,
): WorkflowRunState | undefined {
  const selector = useCallback(
    (state: ConversationStoreState): WorkflowRunState | undefined =>
      toolCallId === undefined
        ? undefined
        : getWorkflowRunsIndex(state.snapshot?.workflowRuns?.runs).byToolCallId.get(toolCallId),
    [toolCallId],
  );
  return useConversationProjectionSelector(toolCallId === undefined ? null : store, selector);
}

/** 按 `runId` 精确订阅单条 `WorkflowRunCardSummary`（WeakMap 缓存稳定引用）。 */
export function useWorkflowRunSummaryByRunId(
  store: ConversationProjectionStore | null,
  runId: string | undefined,
): WorkflowRunCardSummary | undefined {
  const run = useWorkflowRunByRunId(store, runId);
  return run === undefined ? undefined : workflowRunToCardSummary(run);
}

/** 按 `toolCallId` 精确订阅单条 `WorkflowRunCardSummary`（WeakMap 缓存稳定引用）。 */
export function useWorkflowRunSummaryByToolCallId(
  store: ConversationProjectionStore | null,
  toolCallId: string | undefined,
): WorkflowRunCardSummary | undefined {
  const run = useWorkflowRunByToolCallId(store, toolCallId);
  return run === undefined ? undefined : workflowRunToCardSummary(run);
}

/**
 * 按 `runId` 精确订阅停驻中的待答升级问题 qid 集合：
 * run 不在活投影里返回 `undefined`；在场时按 `run.pendingQuestions` 引用缓存 `ReadonlySet<string>`。
 */
export function useWorkflowPendingQuestionsByRunId(
  store: ConversationProjectionStore | null,
  runId: string | undefined,
): ReadonlySet<string> | undefined {
  const selector = useCallback(
    (state: ConversationStoreState): ReadonlySet<string> | undefined => {
      if (runId === undefined) return undefined;
      const run = getWorkflowRunsIndex(state.snapshot?.workflowRuns?.runs).byRunId.get(runId);
      return run === undefined ? undefined : workflowRunPendingQuestionIds(run);
    },
    [runId],
  );
  return useConversationProjectionSelector(runId === undefined ? null : store, selector);
}

export interface WorkflowTurnRunBindings {
  /** 本轮内 CreateWorkflow / AmendWorkflow 的 toolCallId → 已关联的 runId。 */
  readonly runIdByToolCallId: ReadonlyMap<string, string>;
  /** 本轮内 ResumeWorkflowRun 的 runId → 原始发起行的 toolCallId（用于查静态图）。 */
  readonly originToolCallIdByRunId: ReadonlyMap<string, string>;
}

const EMPTY_TURN_RUN_BINDINGS: WorkflowTurnRunBindings = {
  runIdByToolCallId: new Map(),
  originToolCallIdByRunId: new Map(),
};

function stringMapsEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

function turnRunBindingsEqual(
  left: WorkflowTurnRunBindings,
  right: WorkflowTurnRunBindings,
): boolean {
  return (
    stringMapsEqual(left.runIdByToolCallId, right.runIdByToolCallId) &&
    stringMapsEqual(left.originToolCallIdByRunId, right.originToolCallIdByRunId)
  );
}

/**
 * 为单轮 `ConversationTurnGroup` 订阅「本轮关心的 toolCallId → runId」结构化绑定（Spec 001 AC-006）。
 *
 * 仅在某条工具调用首次关联到 run 或被淘汰时变化；run 运行期间成千上万次节点/用量进度事件
 * 均不改变此绑定，因此不会触发 `ConversationTurnGroup` 与其余 99 张卡片重渲染。
 */
export function useWorkflowTurnRunBindings(
  store: ConversationProjectionStore | null,
  toolCallIds: readonly string[],
  resumeRunIds: readonly string[],
): WorkflowTurnRunBindings {
  const active = store !== null && (toolCallIds.length > 0 || resumeRunIds.length > 0);
  const selector = useCallback(
    (state: ConversationStoreState): WorkflowTurnRunBindings => {
      if (toolCallIds.length === 0 && resumeRunIds.length === 0) return EMPTY_TURN_RUN_BINDINGS;
      const runs = state.snapshot?.workflowRuns?.runs;
      if (!runs || runs.length === 0) return EMPTY_TURN_RUN_BINDINGS;
      const index = getWorkflowRunsIndex(runs);
      const runIdByToolCallId = new Map<string, string>();
      for (const toolCallId of toolCallIds) {
        const run = index.byToolCallId.get(toolCallId);
        if (run !== undefined) runIdByToolCallId.set(toolCallId, run.runId);
      }
      const originToolCallIdByRunId = new Map<string, string>();
      for (const runId of resumeRunIds) {
        const run = index.byRunId.get(runId);
        if (run?.toolCallId !== undefined) originToolCallIdByRunId.set(runId, run.toolCallId);
      }
      if (runIdByToolCallId.size === 0 && originToolCallIdByRunId.size === 0) {
        return EMPTY_TURN_RUN_BINDINGS;
      }
      return { runIdByToolCallId, originToolCallIdByRunId };
    },
    [resumeRunIds, toolCallIds],
  );
  return useConversationProjectionSelector(active ? store : null, selector, turnRunBindingsEqual);
}
