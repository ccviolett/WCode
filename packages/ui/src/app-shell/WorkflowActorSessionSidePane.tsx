import { memo, useEffect, useMemo, useState } from "react";
import { HourglassIcon } from "lucide-react";
import { WORKFLOW_RUN_EVENTS_PAGE_LIMITS } from "@wcode/shared/wcode-protocol-v4";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useWCodeIntl } from "@/i18n/IntlProvider.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { WorkflowActorSessionSidePaneTab } from "@/lib/workspaceSidePane.js";
import {
  createWorkflowActorSessionJournalScanner,
  workflowActorStartState,
} from "@/app-shell/workflowRunPanel.js";
import { logger } from "@/logger.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionPane } from "@/v4/SessionPane.js";
import {
  useConversationProjectionSelector,
  useWorkflowRunByRunId,
} from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

/** journal 回查上限：最多翻 20 页（10,000 条事件），防止异常超大 run 无限翻页。 */
const MAX_JOURNAL_RECOVERY_PAGES = 20;

interface WorkflowActorSessionSidePaneProps {
  /** 当前标签是否处于可见激活态；隐藏或非当前标签时卸下只读 SessionPane 与订阅，保留轻量 sessionId 记忆（STF08）。 */
  active?: boolean;
  /** 侧栏 200ms 展开过渡中，先预热子会话租约并延后挂载重型 SessionPane，避免抢占动画首帧（STF08）。 */
  deferHeavyContent?: boolean;
  tab: WorkflowActorSessionSidePaneTab;
  focused: boolean;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
}

/**
 * 未启动 / 排队等待槽位占位。从卡上一枚还没启动或尚在 `queued` 的药丸点开的 tab 落地就是它。
 *
 * 措辞只说实话并交代它会自己出现（门读实时投影 + 淘汰后 journal 兜底），也避免用户去点
 * 一个并不存在的重试。状态不靠颜色单独表达：图标 + 标题 + 正文都在说同一件事。
 */
function WorkflowActorNotStarted({ queued = false }: { queued?: boolean }) {
  const { intl } = useWCodeIntl();
  const titleId = queued
    ? "chat.toolCall.workflow.run.actor.queued.title"
    : "chat.toolCall.workflow.run.actor.notStarted.title";
  const bodyId = queued
    ? "chat.toolCall.workflow.run.actor.queued.body"
    : "chat.toolCall.workflow.run.actor.notStarted.body";
  return (
    <div
      className="flex h-full flex-col items-center justify-center px-6 text-center"
      data-testid="workflow-actor-not-started"
      data-workflow-actor-waiting={queued ? "queued" : undefined}
    >
      <HourglassIcon className="size-8 text-foreground-subtlest" />
      <p className="mt-3 text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: titleId })}
      </p>
      <p className="mt-1 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: bodyId })}
      </p>
    </div>
  );
}

/**
 * 门 + 嵌套只读 SessionPane。
 *
 * 门的输入是**父会话**的 `workflowRuns` 投影（照 `WorkflowRunSidePane`：运行态是父会话的
 * 权威投影，不是这个面板的本地缓存）。租约是引用计数的，父会话通常已经被主面板订阅着，
 * 所以这一份读取不额外建连。
 *
 * `notStarted` 时**整棵 SessionPane 不挂载**——不是渲染一个隐藏的它。订阅发生在
 * SessionPane 内部的 `layer.acquire(actorSessionId)` 上，只有不挂载才真的没有失败订阅，
 * 也就没有那个停在 error 只等手动 retry 的投影 store。
 */
const WorkflowActorSessionContent = memo(function WorkflowActorSessionContent({
  active = true,
  deferHeavyContent = false,
  tab,
  focused,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: WorkflowActorSessionSidePaneProps) {
  const { layer, workflowRunEvents } = useV4Conversation();

  // 父会话租约走**渲染期同步建连**（`useMemo`，同 `ReadyV4PaneConversationProvider`），
  // 不是 `WorkflowRunSidePane` 的 `useEffect` + `setLease`。区别是要紧的：effect 版的**首帧**
  // 没有投影，门只能判 unknown，SessionPane 于是挂上一帧、对着还不存在的会话订阅一次并失败。
  // 而失败的 store 会带着 status:"error" 在 SessionDataLayer 的 keep-warm 里活满 30 秒，
  // 门后来放行时的 acquire 直接复用它（refCount++，不再 connect）——那正是本要修掉的死面板。
  // 详情页可以承受晚一帧（它只是先画个空态），这道门不行。
  // 非激活标签不持有父会话租约，避免后台空转（STF08）。
  const lease = useMemo(
    () => (active ? layer.acquire(tab.parentSessionId) : null),
    [active, layer, tab.parentSessionId],
  );
  useEffect(() => () => lease?.release(), [lease]);
  const parentStore = lease?.store ?? null;

  // 按 runId 精确订阅（AC-006）：其他 99 条 run 更新不会触发当前 actor 面板重渲染。
  const hasSnapshot = useConversationProjectionSelector(
    parentStore,
    (state) => state.snapshot !== null,
  );
  const run = useWorkflowRunByRunId(parentStore, tab.runId);

  const slotKey = `${tab.parentSessionId}\0${tab.runId}\0${tab.siteId}\0${tab.ordinal}`;
  // 记住实时投影或 journal 恢复出的 sessionId（AC-003）：
  // 即使该 tab 在 queued 期打开、且 run 稍后完结被移出实时投影，已发现的 sessionId 也不会丢失而退回「尚未启动」。
  const [resolvedSession, setResolvedSession] = useState<{
    key: string;
    sessionId: string;
  } | null>(null);
  const rememberedSessionId =
    resolvedSession?.key === slotKey ? resolvedSession.sessionId : undefined;

  const gate = useMemo(() => {
    const effectiveActorSessionId = tab.actorSessionId ?? rememberedSessionId;
    return workflowActorStartState(run ? [run] : undefined, {
      runId: tab.runId,
      siteId: tab.siteId,
      ordinal: tab.ordinal,
      ...(effectiveActorSessionId === undefined ? {} : { actorSessionId: effectiveActorSessionId }),
    });
  }, [rememberedSessionId, run, tab.actorSessionId, tab.ordinal, tab.runId, tab.siteId]);

  // 实时投影一旦放行（started）即把最新 actor.sessionId 钉入本地记忆。
  useEffect(() => {
    if (gate.state === "started" && gate.sessionId !== undefined) {
      setResolvedSession((previous) =>
        previous?.key === slotKey && previous.sessionId === gate.sessionId
          ? previous
          : { key: slotKey, sessionId: gate.sessionId! },
      );
    }
  }, [gate.sessionId, gate.state, slotKey]);

  // AC-003 journal 兜底恢复：
  // 当 tab 打开时未带 actorSessionId（queued 期打开），且当前投影无法证明其启动态
  // （run 已离场、或 run.nodes 被裁剪、或 run 已终态裁剪节点）时，查询 dwf_event journal 核实
  // 是否已有 node-dispatched / cached node-settled，避免永久卡在「尚未启动」。
  const isRunTerminal =
    run !== undefined &&
    (run.status === "completed" || run.status === "errored" || run.status === "stopped");
  const shouldProbeJournal =
    active &&
    hasSnapshot &&
    rememberedSessionId === undefined &&
    (gate.state === "notStarted" || gate.sessionId === undefined) &&
    (run === undefined || run.truncated === true || isRunTerminal);

  const runProbeReason =
    run === undefined ? "absent" : run.truncated === true ? "truncated" : run.status;

  useEffect(() => {
    if (!shouldProbeJournal) return;
    let alive = true;
    const scanner = createWorkflowActorSessionJournalScanner({
      runId: tab.runId,
      siteId: tab.siteId,
      ordinal: tab.ordinal,
    });

    void (async () => {
      try {
        let afterSequence: number | undefined;
        for (let page = 0; page < MAX_JOURNAL_RECOVERY_PAGES; page += 1) {
          const result = await workflowRunEvents({
            sessionId: tab.parentSessionId,
            runId: tab.runId,
            limit: WORKFLOW_RUN_EVENTS_PAGE_LIMITS.maxEvents,
            ...(afterSequence === undefined ? {} : { afterSequence }),
          });
          if (!alive) return;
          scanner.consume(result.events);
          if (scanner.settledOnMinted() || !result.hasMore || result.events.length === 0) {
            break;
          }
          const lastSequence = result.events[result.events.length - 1]?.sequence;
          if (lastSequence === undefined || lastSequence === afterSequence) {
            break;
          }
          afterSequence = lastSequence;
        }
        if (!alive) return;
        const recovered = scanner.sessionId();
        if (recovered !== undefined) {
          setResolvedSession({ key: slotKey, sessionId: recovered });
        }
      } catch (error) {
        if (!alive) return;
        logger.warn("[workflow-actor] 回查 journal 恢复 actor 会话失败", {
          error: error instanceof Error ? error.message : String(error),
          ordinal: tab.ordinal,
          parentSessionId: tab.parentSessionId,
          reason: runProbeReason,
          runId: tab.runId,
          siteId: tab.siteId,
        });
      }
    })();

    return () => {
      alive = false;
    };
  }, [
    runProbeReason,
    shouldProbeJournal,
    slotKey,
    tab.ordinal,
    tab.parentSessionId,
    tab.runId,
    tab.siteId,
    workflowRunEvents,
  ]);

  // 200ms 展开动画期间先预热子会话连接（进 SessionDataLayer 30s keep-warm），
  // 过渡收敛后挂载 SessionPane 即可零延迟命中已到达快照，同时不抢占展开前几帧（STF08）。
  const prewarmSessionId =
    active && deferHeavyContent && gate.state !== "notStarted" ? gate.sessionId : undefined;
  useEffect(() => {
    if (prewarmSessionId === undefined) return;
    const childLease = layer.acquire(prewarmSessionId);
    return () => childLease.release();
  }, [layer, prewarmSessionId]);

  if (!active) {
    return null;
  }

  // `unknown` 与 `started` 都照旧订阅：前者是 run 被淘汰 / 冷恢复后的常态，直接订阅是
  // transcript 唯一的路，真失败时既有的 error + 手动 retry 面板原样保留。没有会话 id 的
  // 槽位（未启动的药丸开的 tab）只能占位——门读实时投影并在离场/裁剪时由 journal 自愈。
  if (gate.state === "notStarted" || gate.sessionId === undefined) {
    return <WorkflowActorNotStarted queued={gate.queued === true} />;
  }

  if (deferHeavyContent) {
    return (
      <div
        aria-hidden="true"
        className="flex h-full flex-col gap-3 bg-background px-5 py-5"
        data-testid="workflow-actor-transition-placeholder"
      >
        <div className="h-5 w-1/3 rounded-md bg-surface" />
        <div className="h-16 w-full rounded-lg bg-surface" />
        <div className="h-24 w-5/6 rounded-lg bg-surface" />
      </div>
    );
  }

  return (
    <SessionPane
      paneId={tab.id}
      sessionId={gate.sessionId}
      readOnly
      allowWorkspaceFileRewind
      focused={focused}
      telemetryVisible={focused}
      workspacePath={tab.workspacePath}
      workspaceIdentity={tab.workspaceIdentity}
      remoteSessionId={tab.remoteSessionId}
      onOpenBrowserUrl={onOpenBrowserUrl}
      onOpenCodeViewer={onOpenCodeViewer}
      onOpenFileLink={onOpenFileLink}
    />
  );
});

/**
 * 一个 dwf actor 实例的 transcript。
 *
 * 组合方式照 `SubagentSessionSidePane`：pane scope + 嵌套**只读** `SessionPane`。除了未启动
 * 门之外这里没有任何自己的取数逻辑，而这正是把 actor 会话落成真实持久会话换来的东西——
 * 实时流、冷恢复、run 结束之后的回看，全部由既有 SessionPane 链路负责。
 *
 * 与 subagent 面板的两处**刻意**不同：
 *
 * - 不传 `onOpenSubagentSession`：actor 的工具面里 subagent 是关掉的（引擎 spec 的
 *   「Actor tool surface」），没有嵌套下钻可点，也就不该摆一个入口。
 * - 不传 `rootSessionId`：actor 会话不在任何 subagent 树里。编一个根会让这个只读面板去
 *   订阅一条与它无关的会话。
 */
export const WorkflowActorSessionSidePane = memo(function WorkflowActorSessionSidePane({
  active = true,
  deferHeavyContent = false,
  tab,
  focused,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: WorkflowActorSessionSidePaneProps) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  return (
    <V4PaneConversationProvider scope={scope}>
      <WorkflowActorSessionContent
        active={active}
        deferHeavyContent={deferHeavyContent}
        tab={tab}
        focused={focused}
        onOpenBrowserUrl={onOpenBrowserUrl}
        onOpenCodeViewer={onOpenCodeViewer}
        onOpenFileLink={onOpenFileLink}
      />
    </V4PaneConversationProvider>
  );
});
