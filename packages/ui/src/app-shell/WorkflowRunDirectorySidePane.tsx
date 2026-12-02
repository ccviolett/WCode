import { stationLampClass } from "@/components/workflow-timeline/WorkflowTimelineLedge.js";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { WorkflowRunState } from "@wcode/shared/wcode-protocol-v4";
import { WorkflowAgentFace } from "@/components/workflow-timeline/WorkflowAgentFace.js";
import { cn } from "@/components/lib/utils.js";
import {
  RUN_STATUS_TEXT,
  readWorkflowRunStopReason,
  workflowRunStopReasonMessageId,
} from "@/components/workflow-graph/run-status-presentation.js";
import {
  workflowRunWaitingReason,
  workflowWaitingReasonMessageId,
} from "@/components/workflow-graph/run-status.js";
import { useWorkflowRunJournalSummaries } from "@/hooks/useWorkflowRunJournalSummaries.js";
import { useWCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  OpenScopedWorkflowRunSideTabRequest,
  WorkflowRunDirectorySidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useWorkflowRuns } from "@/v4/useConversationProjection.js";
import { getWorkflowRunsIndex } from "@/v4/workflowRunCardJoin.js";
import {
  WORKFLOW_RUN_DIRECTORY_LIMIT,
  buildWorkflowRunDirectory,
  workflowRunDirectoryRefreshKey,
  type WorkflowRunDirectoryRow,
} from "@/v4/workflowRunDirectoryModel.js";

/** 单行目录最多渲染 6 张子代理头像，超出部分折叠为 `+N`（Spec 001 AC-010）。 */
const MAX_DIRECTORY_ROW_ACTOR_FACES = 6;
/** 超过该行数时对目录分区启用虚拟列表，避免百并发下一次性挂载上百条目录行。 */
const DIRECTORY_VIRTUALIZE_THRESHOLD = 16;
const DIRECTORY_ROW_ESTIMATE_PX = 64;

/**
 * 一条对话的 workflow run 目录。三步形状与 subagent 目录逐字同构：任务列表页脚行 → 这一页 → `workflow-run`
 * 详情页。
 *
 * **行只渲染 journal 摘要**：发现查询本来就返回 `pending`/
 * `running`，所以两段都齐；活 run 的步数与时长在任务列表上（就在你点的那行上方）和详情页里，
 * 这一页不重复那份实时状态。
 *
 * 它订阅的投影同时提供头像状态与目录新鲜度触发器。第一版按
 * 「不租会话、不订投影」实现，于是页面一个信号都没有：hook 首答即收口，跑完的 run 永远留在
 * 「运行中」。租约 + 投影这套接线与 `SubagentDirectorySidePane` 逐字相同，那边靠的是
 * `subagents.revision`；这里的键要更挑（见 `workflowRunDirectoryRefreshKey`），因为 dwf 的
 * `revision` 每来一个节点事件就抬一次。
 */
function buildWorkflowRunDirectoryOpenRequest(
  tab: WorkflowRunDirectorySidePaneTab,
  row: WorkflowRunDirectoryRow,
): OpenScopedWorkflowRunSideTabRequest {
  return {
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    parentSessionId: tab.parentSessionId,
    runId: row.runId,
    toolCallId: row.toolCallId,
    // 展示名冻进 tab 只作投影缺席时的标题兜底（见 WorkflowRunSidePaneTab 的注释）。
    ...(row.label ? { workflowName: row.label } : {}),
  };
}

const DirectoryRow = memo(function DirectoryRow({
  liveRun,
  onOpen,
  row,
}: {
  liveRun?: WorkflowRunState;
  onOpen: (row: WorkflowRunDirectoryRow) => void;
  row: WorkflowRunDirectoryRow;
}) {
  const { intl } = useWCodeIntl();
  // 未命名的 run 用与工具卡/任务列表同一个兜底名，绝不把 runId 端到台面上。
  const name = row.label ?? intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });
  const statusLabel = intl.formatMessage({
    id: `chat.toolCall.workflow.run.status.${row.status}`,
  });
  const stopReason = readWorkflowRunStopReason(row);
  const waitingReason = workflowRunWaitingReason(liveRun);
  const actors = liveRun?.actors;
  const visibleActors =
    actors && actors.length > MAX_DIRECTORY_ROW_ACTOR_FACES
      ? actors.slice(0, MAX_DIRECTORY_ROW_ACTOR_FACES)
      : actors;
  const overflowActorsCount =
    actors && actors.length > MAX_DIRECTORY_ROW_ACTOR_FACES
      ? actors.length - MAX_DIRECTORY_ROW_ACTOR_FACES
      : 0;

  return (
    <button
      type="button"
      data-run-id={row.runId}
      data-run-status={row.status}
      aria-label={intl.formatMessage({ id: "chat.toolCall.workflow.openRunDetails" })}
      onClick={() => onOpen(row)}
      className="flex w-full min-w-0 items-start gap-3 rounded-lg px-3 py-2 text-left text-ui-base transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
    >
      <span className="flex h-[1lh] w-5 shrink-0 items-center justify-center">
        <span
          aria-hidden
          className={stationLampClass(
            row.status === "completed"
              ? "done"
              : row.status === "errored"
                ? "failed"
                : row.status === "stopped"
                  ? "pending"
                  : row.status,
          )}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-foreground">{name}</span>
          {row.status !== "completed" ? (
            <span className={cn("shrink-0 text-ui-sm", RUN_STATUS_TEXT[row.status])}>
              {statusLabel}
            </span>
          ) : null}
          {waitingReason ? (
            <span
              className="shrink-0 text-ui-sm text-foreground-subtlest"
              data-workflow-waiting-reason={waitingReason}
            >
              · {intl.formatMessage({ id: workflowWaitingReasonMessageId(waitingReason) })}
            </span>
          ) : null}
        </span>
        {(row.status === "running" || row.status === "completed") && visibleActors?.length ? (
          <span className="mt-1 flex flex-wrap items-center gap-2">
            {visibleActors.map((actor) => (
              <span key={`${actor.siteId}:${actor.ordinal}`} title={actor.name || actor.siteId}>
                <WorkflowAgentFace
                  avatarIndex={undefined}
                  name={actor.name || actor.siteId}
                  status={
                    actor.status === "completed"
                      ? "done"
                      : actor.status === "running"
                        ? "running"
                        : undefined
                  }
                  showCompletionMark={actor.status === "completed"}
                  className="size-4 min-h-4! min-w-4!"
                />
              </span>
            ))}
            {overflowActorsCount > 0 ? (
              <span
                className="font-mono text-ui-xs tabular-nums text-foreground-subtlest"
                data-testid="workflow-directory-actors-overflow"
              >
                +{overflowActorsCount}
              </span>
            ) : null}
          </span>
        ) : null}
        {stopReason ? (
          <span className="mt-0.5 block truncate text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: workflowRunStopReasonMessageId(stopReason) })}
          </span>
        ) : (row.status === "errored" || row.status === "stopped") && row.failureCode ? (
          <span className="mt-0.5 block truncate text-ui-sm text-foreground-subtle">
            {row.failureCode}
          </span>
        ) : null}
      </span>
      {row.updatedAt === undefined ? null : (
        <span className="shrink-0 text-ui-sm text-foreground-subtle">
          {formatTaskRelativeTime(row.updatedAt, intl)}
        </span>
      )}
    </button>
  );
});

const VirtualizedDirectoryRows = memo(function VirtualizedDirectoryRows({
  liveRunsById,
  onOpen,
  rows,
  scrollElement,
}: {
  liveRunsById: ReadonlyMap<string, WorkflowRunState>;
  onOpen: (row: WorkflowRunDirectoryRow) => void;
  rows: readonly WorkflowRunDirectoryRow[];
  scrollElement: HTMLDivElement;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measureMargin = () => {
      const margin = Math.max(
        0,
        list.getBoundingClientRect().top -
          scrollElement.getBoundingClientRect().top +
          scrollElement.scrollTop,
      );
      setScrollMargin((previous) => (Math.abs(previous - margin) < 1 ? previous : margin));
    };
    measureMargin();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureMargin);
    observer.observe(scrollElement);
    if (list.parentElement) observer.observe(list.parentElement);
    return () => observer.disconnect();
  }, [scrollElement]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => DIRECTORY_ROW_ESTIMATE_PX,
    overscan: 6,
    scrollMargin,
  });

  const virtualItems = virtualizer.getVirtualItems();
  if (virtualItems.length === 0) {
    // 兼容零高度容器（如 jsdom 单测）：退回首批可见行，保证目录内容仍可访问。
    return (
      <div ref={listRef}>
        {rows.slice(0, DIRECTORY_VIRTUALIZE_THRESHOLD).map((row) => (
          <DirectoryRow
            key={row.runId}
            row={row}
            liveRun={liveRunsById.get(row.runId)}
            onOpen={onOpen}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      ref={listRef}
      style={{
        height: virtualizer.getTotalSize(),
        position: "relative",
        width: "100%",
      }}
    >
      {virtualItems.map((virtualItem) => {
        const row = rows[virtualItem.index]!;
        return (
          <div
            key={row.runId}
            ref={virtualizer.measureElement}
            data-index={virtualItem.index}
            style={{
              left: 0,
              position: "absolute",
              top: 0,
              transform: `translateY(${virtualItem.start - virtualizer.options.scrollMargin}px)`,
              width: "100%",
            }}
          >
            <DirectoryRow row={row} liveRun={liveRunsById.get(row.runId)} onOpen={onOpen} />
          </div>
        );
      })}
    </div>
  );
});

function DirectorySection({
  liveRunsById,
  countTestId,
  emptyLabel,
  emptyTestId,
  onOpen,
  rows,
  scrollElement,
  section,
  title,
}: {
  liveRunsById: ReadonlyMap<string, WorkflowRunState>;
  countTestId: string;
  emptyLabel: string;
  emptyTestId: string;
  onOpen: (row: WorkflowRunDirectoryRow) => void;
  rows: readonly WorkflowRunDirectoryRow[];
  scrollElement: HTMLDivElement | null;
  section: "running" | "ended";
  title: string;
}) {
  return (
    <section data-workflow-directory-section={section} className="[&+section]:mt-3">
      <h3 className="px-3 pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
        {title} · <span data-testid={countTestId}>{rows.length}</span>
      </h3>
      {rows.length > 0 ? (
        rows.length > DIRECTORY_VIRTUALIZE_THRESHOLD && scrollElement !== null ? (
          <VirtualizedDirectoryRows
            liveRunsById={liveRunsById}
            onOpen={onOpen}
            rows={rows}
            scrollElement={scrollElement}
          />
        ) : (
          rows.map((row) => (
            <DirectoryRow
              key={row.runId}
              row={row}
              liveRun={liveRunsById.get(row.runId)}
              onOpen={onOpen}
            />
          ))
        )
      ) : (
        <p data-testid={emptyTestId} className="px-3 py-3 text-ui-base text-foreground-subtlest">
          {emptyLabel}
        </p>
      )}
    </section>
  );
}

const WorkflowRunDirectoryContents = memo(function WorkflowRunDirectoryContents({
  onOpenWorkflowRun,
  tab,
}: {
  onOpenWorkflowRun: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  tab: WorkflowRunDirectorySidePaneTab;
}) {
  const { intl } = useWCodeIntl();
  const { layer } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const nextLease = layer.acquire(tab.parentSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.parentSessionId]);
  // 仅订阅 workflowRuns（AC-006 / AC-010），避免主对话文本流式输出触发目录侧栏整页重渲染。
  const liveRuns = useWorkflowRuns(lease?.store ?? null);
  const liveRunsById = useMemo(() => getWorkflowRunsIndex(liveRuns).byRunId, [liveRuns]);
  const refreshKey = useMemo(() => workflowRunDirectoryRefreshKey(liveRuns), [liveRuns]);

  // pane 是从一条活着的对话里点开的，所以 `live: true` 是实话；`limit` 与任务列表计数共用
  // 同一个常量，两处深度一旦不同就等于两套口径。
  //
  // `refreshKey` 是这一页会不会自己更新的**全部**依据（实测 bug：跑完的 run 不会挪到
  // 「已结束」，因为这里当初一个信号都没接）。投影在这里只是触发器，不是信源：行仍然只渲染
  // journal 摘要，活 run 的步数与时长仍然只在任务列表和详情页。键的形状（run 数 + 已结算数）
  // 让「多一个 run / 跑完一个 run」重取一次，而节点级进度不重取——见模型里那段注释。
  const summaries = useWorkflowRunJournalSummaries({
    sessionId: tab.parentSessionId,
    live: true,
    limit: WORKFLOW_RUN_DIRECTORY_LIMIT,
    refreshKey,
  });
  const directory = useMemo(() => buildWorkflowRunDirectory(summaries ?? null), [summaries]);
  const handleOpen = useCallback(
    (row: WorkflowRunDirectoryRow) => {
      onOpenWorkflowRun(buildWorkflowRunDirectoryOpenRequest(tab, row));
    },
    [onOpenWorkflowRun, tab],
  );
  // 三种「屏幕上没有行」必须可分辨：列不出来（摘要缺席）／一条都没有／只是某一段空。
  const isUnavailable = summaries === null;
  const isEmpty = !isUnavailable && directory.running.length + directory.ended.length === 0;

  return (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <div ref={setScrollElement} className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {summaries === undefined ? (
          <p
            data-testid="workflow-run-directory-loading"
            role="status"
            className="px-3 py-3 text-ui-base text-foreground-subtlest"
          >
            {intl.formatMessage({ id: "common.loading" })}
          </p>
        ) : isUnavailable ? (
          // 不是报错语气：拿不到名单最常见的原因是这条对话所在的运行时不提供枚举面。
          <p
            data-testid="workflow-run-directory-unavailable"
            className="px-3 py-3 text-ui-base text-foreground-subtlest"
          >
            {intl.formatMessage({ id: "workflowDirectory.unavailable" })}
          </p>
        ) : isEmpty ? (
          <p
            data-testid="workflow-run-directory-empty"
            className="px-3 py-3 text-ui-base text-foreground-subtlest"
          >
            {intl.formatMessage({ id: "workflowDirectory.empty" })}
          </p>
        ) : (
          <>
            {directory.running.length > 0 ? (
              <DirectorySection
                liveRunsById={liveRunsById}
                scrollElement={scrollElement}
                section="running"
                title={intl.formatMessage({ id: "workflowDirectory.running" })}
                rows={directory.running}
                countTestId="workflow-run-directory-running-count"
                emptyTestId="workflow-run-directory-running-empty"
                emptyLabel={intl.formatMessage({ id: "workflowDirectory.runningEmpty" })}
                onOpen={handleOpen}
              />
            ) : null}
            <DirectorySection
              liveRunsById={liveRunsById}
              scrollElement={scrollElement}
              section="ended"
              title={intl.formatMessage({ id: "workflowDirectory.ended" })}
              rows={directory.ended}
              countTestId="workflow-run-directory-ended-count"
              emptyTestId="workflow-run-directory-ended-empty"
              emptyLabel={intl.formatMessage({ id: "workflowDirectory.endedEmpty" })}
              onOpen={handleOpen}
            />
            {/* 截断必须明写：一页正好取满时「就这些」是假话，而查询没有游标可翻。 */}
            {directory.truncated ? (
              <p
                data-testid="workflow-run-directory-truncated"
                className="px-3 pt-4 text-ui-sm text-foreground-subtlest"
              >
                {intl.formatMessage(
                  { id: "workflowDirectory.truncated" },
                  { count: String(WORKFLOW_RUN_DIRECTORY_LIMIT) },
                )}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
});

export const WorkflowRunDirectorySidePane = memo(function WorkflowRunDirectorySidePane({
  active = true,
  onOpenWorkflowRun,
  tab,
}: {
  /** 当前标签是否处于可见激活态；隐藏或非当前标签时卸下订阅与 DOM（STF08）。 */
  active?: boolean;
  onOpenWorkflowRun: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  tab: WorkflowRunDirectorySidePaneTab;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  if (!active) return null;
  return (
    <V4PaneConversationProvider scope={scope}>
      <WorkflowRunDirectoryContents tab={tab} onOpenWorkflowRun={onOpenWorkflowRun} />
    </V4PaneConversationProvider>
  );
});
