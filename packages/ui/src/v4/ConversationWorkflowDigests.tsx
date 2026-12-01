import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { TimelinePill } from "@/components/workflow-timeline/timeline-model.js";
import { WorkflowRunDigest } from "@/components/workflow-timeline/WorkflowRunDigest.js";
import type { WorkflowRunSettingsHost } from "@/components/workflow-timeline/WorkflowRunSettingsPopover.js";
import { WorkflowSettingsChangeRow } from "@/components/workflow-timeline/WorkflowSettingsChangeRow.js";
import { isWorkflowRunConfigurable } from "@/components/workflow-timeline/workflowRunSettings.js";
import { useWorkflowSubagentModelProviderName } from "@/hooks/useWorkflowSubagentModelProviderName.js";
import { useWCodeIntl } from "@/i18n/IntlProvider.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import {
  useWorkflowPendingQuestionsByRunId,
  useWorkflowRunSummaryByRunId,
} from "@/v4/useConversationProjection.js";
import type { WorkflowTurnDigest } from "@/v4/workflowTurnDigests.js";
import { resolveWorkflowRunOpenToolCallId } from "@/v4/workflowRunCardJoin.js";

/** 单回合超过 12 张工作流卡时启用外层时间线同步虚拟化（Spec 001 AC-010），避免百并发 DOM 过载。 */
const WORKFLOW_DIGEST_VIRTUALIZE_THRESHOLD = 12;
const WORKFLOW_DIGEST_ESTIMATED_HEIGHT_PX = 172;
const WORKFLOW_DIGEST_GAP_PX = 12;

interface WorkflowDigestEntryProps {
  context: ConversationRowRenderContext;
  digest: WorkflowTurnDigest;
  fallbackName: string;
  subagentModelProviderName: ((providerId: string) => string | undefined) | undefined;
  turnKey: string;
}

const WorkflowRunDigestItem = memo(function WorkflowRunDigestItem({
  context,
  digest,
  fallbackName,
  subagentModelProviderName,
  turnKey,
}: WorkflowDigestEntryProps) {
  const { runId, toolCallId: digestToolCallId } = digest;
  const name = digest.name ?? fallbackName;
  const sessionId = context.sessionId;
  const projectionStore = context.projectionStore ?? null;

  // Spec 001 AC-006：每张运行卡按自身 runId 精确订阅，只在本 run 变更时重渲染，不牵连其余卡片。
  const liveSummary = useWorkflowRunSummaryByRunId(projectionStore, runId);
  const summary = liveSummary ?? digest.summary;
  const livePendingQids = useWorkflowPendingQuestionsByRunId(projectionStore, runId);
  const pendingQuestions =
    (livePendingQids ?? context.workflowRunPendingQuestionsByRunId?.get(runId))?.size ?? 0;

  // 稳定回调经 ref 读取最新 summary，避免每次进度更新重建全部回调与 settingsHost 破坏下层 memo。
  const summaryRef = useRef(summary);
  summaryRef.current = summary;

  const contextOnOpenWorkflowRun = context.onOpenWorkflowRun;
  const contextOnResumeWorkflowRun = context.onResumeWorkflowRun;
  const contextOnCancelBackgroundWork = context.onCancelBackgroundWork;
  const contextOnOpenWorkflowActor = context.onOpenWorkflowActor;
  const contextOnOpenWorkflowWorkspace = context.onOpenWorkflowWorkspace;
  const contextOnOpenWorkflowArtifact = context.onOpenWorkflowArtifact;
  const contextOnAmendWorkflowRunSettings = context.onAmendWorkflowRunSettings;

  const handleOpenRun = useCallback(
    (landing?: { phaseId: string }) => {
      if (!contextOnOpenWorkflowRun || !sessionId) return;
      contextOnOpenWorkflowRun({
        parentSessionId: sessionId,
        toolCallId: resolveWorkflowRunOpenToolCallId(digestToolCallId, summaryRef.current),
        runId,
        workflowName: name,
        ...(landing === undefined ? {} : { phaseId: landing.phaseId }),
      });
    },
    [contextOnOpenWorkflowRun, digestToolCallId, name, runId, sessionId],
  );

  const handleResume = useCallback(() => {
    contextOnResumeWorkflowRun?.(runId, name);
  }, [contextOnResumeWorkflowRun, name, runId]);

  const handleCancel = useCallback(() => {
    contextOnCancelBackgroundWork?.(runId);
  }, [contextOnCancelBackgroundWork, runId]);

  const handleOpenPill = useCallback(
    (pill: TimelinePill) => {
      if (!contextOnOpenWorkflowActor || !sessionId) return;
      // 槽位身份：会话 id 有则随行，没有就开占位 tab。
      const slot = pill.slot;
      if (slot === undefined) return;
      const actorSessionId = pill.instance?.sessionId;
      const actorName = pill.runtimeName ?? pill.lane.name;
      contextOnOpenWorkflowActor({
        parentSessionId: sessionId,
        ordinal: slot.ordinal,
        runId,
        siteId: slot.siteId,
        ...(actorSessionId === undefined ? {} : { actorSessionId }),
        ...(actorName === undefined ? {} : { actorName }),
      });
    },
    [contextOnOpenWorkflowActor, runId, sessionId],
  );

  const handleOpenWorkspace = useCallback(
    (pill: TimelinePill) => {
      if (!contextOnOpenWorkflowWorkspace || !sessionId) return;
      const phaseId = pill.workspace?.phaseId;
      if (phaseId === undefined) return;
      contextOnOpenWorkflowWorkspace({
        parentSessionId: sessionId,
        toolCallId: resolveWorkflowRunOpenToolCallId(digestToolCallId, summaryRef.current),
        runId,
        workflowName: name,
        phaseId,
      });
    },
    [contextOnOpenWorkflowWorkspace, digestToolCallId, name, runId, sessionId],
  );

  const handleOpenArtifact = useCallback(
    (artifactId: string) => {
      if (!contextOnOpenWorkflowArtifact || !sessionId) return;
      // 活投影的产物摘要带最新版的 `contentType`，宿主据它把 html 产物直接开成浏览器
      // tab；`sourcePath` 那份摘要刻意不带（高频状态键），缺席时宿主自己查 journal。
      const artifact = summaryRef.current?.run?.artifacts?.find(
        (candidate) => candidate.id === artifactId,
      );
      contextOnOpenWorkflowArtifact({
        parentSessionId: sessionId,
        runId,
        artifactId,
        ...(artifact?.title === undefined ? {} : { title: artifact.title }),
        ...(artifact?.contentType === undefined ? {} : { contentType: artifact.contentType }),
      });
    },
    [contextOnOpenWorkflowArtifact, runId, sessionId],
  );

  const handleApplySettings = useCallback<WorkflowRunSettingsHost["apply"]>(
    (change) => {
      if (!contextOnAmendWorkflowRunSettings) {
        return Promise.reject(new Error("amendWorkflowRunSettings unavailable"));
      }
      return contextOnAmendWorkflowRunSettings(runId, change);
    },
    [contextOnAmendWorkflowRunSettings, runId],
  );

  const hasLiveRun = summary?.run !== undefined;
  const configurable = isWorkflowRunConfigurable(summary?.run);
  const { workspacePath, workspaceIdentity, workspaceRemoteSessionId, workflowSessionModel } =
    context;

  // 「配置」：宿主回调在场（只读 / 灰度两道门已在宿主裁过）且这条 run 能配置时才有。
  const settingsHost = useMemo<WorkflowRunSettingsHost | undefined>(
    () =>
      contextOnAmendWorkflowRunSettings !== undefined && configurable
        ? {
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
            ...(workflowSessionModel === undefined ? {} : { sessionModel: workflowSessionModel }),
            apply: handleApplySettings,
          }
        : undefined,
    [
      configurable,
      contextOnAmendWorkflowRunSettings,
      handleApplySettings,
      workflowSessionModel,
      workspaceIdentity,
      workspacePath,
      workspaceRemoteSessionId,
    ],
  );

  // 「还有 n 个」那一行带落点（追记「五枚药丸与一扇门」）；⤢ 与问题芯片不带。
  const onOpenRun = contextOnOpenWorkflowRun && sessionId ? handleOpenRun : undefined;
  const onResume = contextOnResumeWorkflowRun && summary?.resumable ? handleResume : undefined;
  // 取消只有一条路径：详情页也走的 cancelBackgroundWork {workId ≡ runId}。
  const onCancel =
    contextOnCancelBackgroundWork && summary?.status === "running" ? handleCancel : undefined;
  const onOpenPill =
    contextOnOpenWorkflowActor && sessionId && hasLiveRun ? handleOpenPill : undefined;
  // 脚本药丸：与工具卡同一条路，开同一个 tab。
  const onOpenWorkspace =
    contextOnOpenWorkflowWorkspace && sessionId && hasLiveRun ? handleOpenWorkspace : undefined;
  const onOpenArtifact =
    contextOnOpenWorkflowArtifact && sessionId ? handleOpenArtifact : undefined;

  const card = (
    <WorkflowRunDigest
      graph={digest.graph}
      {...(digest.holeLabels === undefined ? {} : { holeLabels: digest.holeLabels })}
      name={name}
      pendingQuestions={pendingQuestions}
      runId={runId}
      summary={summary}
      testIdKey={`${turnKey}-${digestToolCallId}`}
      {...(subagentModelProviderName === undefined ? {} : { subagentModelProviderName })}
      {...(onOpenRun === undefined ? {} : { onOpenRun })}
      {...(onResume === undefined ? {} : { onResume })}
      {...(onCancel === undefined ? {} : { onCancel })}
      {...(onOpenPill === undefined ? {} : { onOpenPill })}
      {...(onOpenWorkspace === undefined ? {} : { onOpenWorkspace })}
      {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
      {...(settingsHost === undefined ? {} : { settingsHost })}
    />
  );

  // 设置轮：卡上方一行说改了什么。
  if (digest.settings === undefined) return card;
  return (
    <div className="flex flex-col gap-1.5">
      <WorkflowSettingsChangeRow
        amend={digest.settings.amend}
        {...(digest.settings.at === undefined ? {} : { at: digest.settings.at })}
        {...(subagentModelProviderName === undefined
          ? {}
          : { providerName: subagentModelProviderName })}
      />
      {card}
    </div>
  );
});

const WorkflowDigestEntry = memo(function WorkflowDigestEntry(props: WorkflowDigestEntryProps) {
  const { digest, subagentModelProviderName } = props;
  // 就地生效的设置轮（docs/dynamic-workflow/presentation.md「The settings turn」）：那一行就是
  // 全部呈现。提前返回，不挂载运行卡也不订阅 projectionStore。
  if (digest.rowOnly && digest.settings !== undefined) {
    return (
      <WorkflowSettingsChangeRow
        amend={digest.settings.amend}
        {...(digest.settings.at === undefined ? {} : { at: digest.settings.at })}
        {...(subagentModelProviderName === undefined
          ? {}
          : { providerName: subagentModelProviderName })}
      />
    );
  }
  return <WorkflowRunDigestItem {...props} />;
});

/**
 * 与外层 `ConversationTimeline` 共享滚动容器的窗口化卡片列表（Spec 001 AC-010）：
 * 使用 `@tanstack/react-virtual` + `scrollMargin`，不引入嵌套滚动条，避免滚轮被内层截留。
 */
const VirtualizedWorkflowDigestList = memo(function VirtualizedWorkflowDigestList({
  context,
  digests,
  fallbackName,
  subagentModelProviderName,
  turnKey,
}: {
  context: ConversationRowRenderContext;
  digests: readonly WorkflowTurnDigest[];
  fallbackName: string;
  subagentModelProviderName: ((providerId: string) => string | undefined) | undefined;
  turnKey: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const digestsRef = useRef(digests);
  digestsRef.current = digests;
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const scroller =
      containerRef.current?.closest<HTMLElement>('[data-v4-timeline-scroll="true"]') ?? null;
    setScrollElement((previous) => (previous === scroller ? previous : scroller));
  }, []);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !scrollElement) return;
    const updateScrollMargin = () => {
      const containerRect = container.getBoundingClientRect();
      const scrollerRect = scrollElement.getBoundingClientRect();
      const nextMargin = Math.max(
        0,
        Math.round(containerRect.top - scrollerRect.top + scrollElement.scrollTop),
      );
      setScrollMargin((previous) => (Math.abs(previous - nextMargin) <= 1 ? previous : nextMargin));
    };
    updateScrollMargin();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollMargin);
    observer.observe(scrollElement);
    if (scrollElement.firstElementChild instanceof Element) {
      observer.observe(scrollElement.firstElementChild);
    }
    if (container.parentElement instanceof Element) {
      observer.observe(container.parentElement);
    }
    return () => observer.disconnect();
  }, [digests.length, scrollElement]);

  const getScrollElement = useCallback(() => scrollElement, [scrollElement]);
  const estimateSize = useCallback(() => WORKFLOW_DIGEST_ESTIMATED_HEIGHT_PX, []);
  const getItemKey = useCallback((index: number) => digestsRef.current[index]?.key ?? index, []);

  const virtualizer = useVirtualizer({
    count: digests.length,
    getScrollElement,
    estimateSize,
    gap: WORKFLOW_DIGEST_GAP_PX,
    overscan: 4,
    scrollMargin,
    getItemKey,
  });
  const virtualItems = virtualizer.getVirtualItems();

  // 无外层滚动容器（首帧 / jsdom）时回退渲染前 12 张，避免空白。
  if (!scrollElement || virtualItems.length === 0) {
    return (
      <div
        ref={containerRef}
        className="flex flex-col gap-3"
        data-testid={`workflow-run-digests-${turnKey}`}
        data-virtualized="true"
      >
        {digests.slice(0, WORKFLOW_DIGEST_VIRTUALIZE_THRESHOLD).map((digest) => (
          <WorkflowDigestEntry
            context={context}
            digest={digest}
            fallbackName={fallbackName}
            key={digest.key}
            subagentModelProviderName={subagentModelProviderName}
            turnKey={turnKey}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative w-full"
      data-testid={`workflow-run-digests-${turnKey}`}
      data-virtualized="true"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualItems.map((virtualItem) => {
        const digest = digests[virtualItem.index];
        if (!digest) return null;
        return (
          <div
            key={virtualItem.key}
            ref={virtualizer.measureElement}
            data-index={virtualItem.index}
            className="absolute left-0 top-0 w-full"
            style={{
              transform: `translateY(${virtualItem.start - virtualizer.options.scrollMargin}px)`,
            }}
          >
            <WorkflowDigestEntry
              context={context}
              digest={digest}
              fallbackName={fallbackName}
              subagentModelProviderName={subagentModelProviderName}
              turnKey={turnKey}
            />
          </div>
        );
      })}
    </div>
  );
});

/**
 * 轮尾摘要的落位：把解析出的摘要接上
 * 宿主回调。回调的存在即门控（不变式 7）：打开详情要 `onOpenWorkflowRun` + sessionId；Resume 要
 * `onResumeWorkflowRun` + 联接摘要说可恢复；药丸要 `onOpenWorkflowActor` + 活投影。与
 * `ToolCallRowView` 给工具卡接线的路径一字不差——同一个 run 从两处打开的是同一个 tab。
 */
export const ConversationWorkflowDigests = memo(function ConversationWorkflowDigests({
  context,
  digests,
  turnKey,
}: {
  digests: readonly WorkflowTurnDigest[];
  context: ConversationRowRenderContext;
  turnKey: string;
}) {
  const { intl } = useWCodeIntl();
  // 子代理模型名里的 provider 名从会话的模型清单来（卡本身不碰 store，宿主把查找函数递进去）。
  const subagentModelProviderName = useWorkflowSubagentModelProviderName(
    context.workspacePath,
    context.workspaceIdentity,
  );
  if (digests.length === 0) return null;
  const fallbackName = intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });

  if (digests.length > WORKFLOW_DIGEST_VIRTUALIZE_THRESHOLD) {
    return (
      <VirtualizedWorkflowDigestList
        context={context}
        digests={digests}
        fallbackName={fallbackName}
        subagentModelProviderName={subagentModelProviderName}
        turnKey={turnKey}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid={`workflow-run-digests-${turnKey}`}>
      {digests.map((digest) => (
        <WorkflowDigestEntry
          context={context}
          digest={digest}
          fallbackName={fallbackName}
          key={digest.key}
          subagentModelProviderName={subagentModelProviderName}
          turnKey={turnKey}
        />
      ))}
    </div>
  );
});
