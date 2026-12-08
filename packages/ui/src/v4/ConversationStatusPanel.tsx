import { getPathLeaf } from "@/lib/path.js";
import type { GitRepositorySummary } from "@wcode/shared";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  WorkspaceGitDirectoryGroup,
  getDirectoryWorktreeId,
  WorkspaceGitActionDialog,
  useWorkspaceGitDirectories,
} from "@/WorkspaceHeaderSections/WorkspaceContextPath.js";
import { ConversationFileSummaryPanel } from "@/v4/ConversationFileSummaryPanel.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { stationLampClass } from "@/components/workflow-timeline/WorkflowTimelineLedge.js";
import {
  WorkflowAgentFace,
  AgentResultBadge,
  SubagentCollectionIcon,
} from "@/components/workflow-timeline/WorkflowAgentFace.js";
import { SUBAGENT_WORKFLOW_COLOR } from "@/lib/subagentColors.js";
import { useToolPresentationCapabilities } from "@/ToolCallBlocks/presentationCapabilities.js";
/* oxlint-disable eslint(max-lines) -- 状态胶囊复用各类详情与已有操作，保持摘要和详情使用同一数据源。 */
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import {
  createContext,
  useContext,
  useRef,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  createLucideIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  ChevronLeftIcon,
  CircleCheckBigIcon,
  CircleIcon,
  CircleAlertIcon,
  FileDiffIcon,
  FolderIcon,
  FolderGit2,
  GoalIcon,
  ListChecksIcon,
  PauseIcon,
  PlayIcon,
  CircleStopIcon,
  SquareTerminalIcon,
  WorkflowIcon,
} from "lucide-react";
import {
  TID_V4_BACKGROUND_WORK_CANCEL,
  TID_V4_BACKGROUND_WORK_ITEM,
  testId,
} from "@wcode/shared/test-ids";
import type { WCodeSessionRunningSubagent } from "@wcode/shared";
import type {
  BackgroundWorkSummary,
  ConversationSnapshot,
  SubagentProjectionState,
  GoalState,
  PlanState,
  WorkflowRunState,
} from "@wcode/shared/wcode-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Button } from "@/components/ui/button.js";
import { useNowTicker } from "@/components/workflow-graph/use-now-ticker.js";
import {
  workflowRunWaitingReason,
  workflowWaitingReasonMessageId,
} from "@/components/workflow-graph/run-status.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { formatBackgroundTaskElapsedLabel } from "@/BackgroundTaskElapsedLabel.js";
import { useWCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  OpenSubagentDirectorySideTabRequest,
  OpenSubagentSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
} from "@/lib/workspaceSidePane.js";
import {
  buildConversationStatusPanelModel,
  selectTopActivityAvatars,
  type ActivityAvatarCandidate,
  type ConversationStatusPanelRunningSubagent,
  type ConversationStatusPanelModel,
  type ConversationStatusPanelWorkflowRun,
} from "@/v4/conversationStatusPanelModel.js";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import { workflowRunOpenTarget } from "@/v4/conversationStatusPanelModel.js";
import { getWorkflowRunsIndex } from "@/v4/workflowRunCardJoin.js";
import {
  buildConversationGoalIterationSummaries,
  getConversationGoalElapsedSeconds,
} from "@/v4/conversationGoalSummaryModel.js";

/** 状态浮层单行最多展示 6 张子代理头像，超出部分折叠为 `+N`（Spec 001 AC-010）。 */
const MAX_STATUS_ROW_ACTOR_FACES = 6;
/** 活动浮层超过该条目数时启用虚拟滚动，避免百并发下一次性挂载上百条行节点。 */
const ACTIVITY_LIST_VIRTUALIZE_THRESHOLD = 16;
const ACTIVITY_ROW_ESTIMATE_PX = 68;

// 当前图标库没有 MonitorActivity；用单个 SVG 描边，避免叠加图标的背景遮住显示器轮廓。
const MonitorActivityIcon = createLucideIcon("MonitorActivity", [
  ["rect", { x: "2", y: "3", width: "20", height: "14", rx: "2", key: "screen" }],
  ["path", { d: "M8 21h8M12 17v4M5 10h3l2-4 3 8 2-4h4", key: "activity" }],
]);

// 胶囊只共享展开身份，不复制会话状态；同一输入框一次只打开一个详情。
const StatusCapsuleContext = createContext<{
  hiddenLabels: readonly string[];
  open: string | null;
  setOpen: React.Dispatch<React.SetStateAction<string | null>>;
} | null>(null);

export function ComposerStatusRow({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const [hiddenLabels, setHiddenLabels] = useState<string[]>([]);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    // 按完整文案计算所需宽度，不用折叠后的宽度判断恢复，避免显隐反复跳动。
    const measure = () => {
      const buttons = [...element.querySelectorAll<HTMLElement>("[data-status-capsule]")];
      const sizes = buttons.map((button) => {
        const css = getComputedStyle(button);
        const title = button.querySelector("[data-activity-summary-text], [data-capsule-label]");
        const range = document.createRange();
        if (title)
          range.selectNodeContents(
            title.hasAttribute("data-activity-summary-text")
              ? title
              : (title.firstElementChild ?? title),
          );
        const textWidth = title ? range.getBoundingClientRect().width : 0;
        const icon = button.firstElementChild?.getBoundingClientRect().width ?? 0;
        const secondary = button.querySelector(":scope > [data-status-capsule-secondary]");
        const fixed =
          icon +
          (secondary?.getBoundingClientRect().width ?? 0) +
          parseFloat(css.paddingLeft) +
          parseFloat(css.paddingRight) +
          parseFloat(css.borderLeftWidth) +
          parseFloat(css.borderRightWidth) +
          parseFloat(css.columnGap) * (secondary ? 2 : 1);
        return {
          id: button.dataset.statusCapsule!,
          full: fixed + textWidth,
          max: parseFloat(css.maxWidth),
        };
      });
      const total =
        sizes.reduce((sum, item) => sum + Math.min(item.full, item.max), 0) +
        Math.max(0, sizes.length - 1) * parseFloat(getComputedStyle(element).columnGap);
      const next = sizes
        .filter(
          (item) =>
            ["todo", "git", "activity"].includes(item.id) &&
            (total > element.clientWidth + 0.5 || item.full > item.max + 0.5),
        )
        .map((item) => item.id);
      setHiddenLabels((previous) => (previous.join() === next.join() ? previous : next));
      buttons.forEach((button) => resize.observe(button));
    };
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    const mutation = new MutationObserver(measure);
    mutation.observe(element, { childList: true, characterData: true, subtree: true });
    measure();
    return () => {
      resize.disconnect();
      mutation.disconnect();
    };
  }, []);
  const value = useMemo(() => ({ open, setOpen, hiddenLabels }), [open, hiddenLabels]);
  return (
    <StatusCapsuleContext.Provider value={value}>
      <div className="@container min-w-0 max-w-full px-3">
        <div
          ref={row}
          data-testid="composer-status-row"
          // 与输入框底部 pb-4、滚动按钮 mb-4 对齐；不叠加顶部 padding。
          className="flex min-w-0 max-w-full items-center justify-center gap-2 pb-4 empty:hidden @max-[640px]:gap-1 has-[[data-capsule-keep-label=true]]:flex-wrap"
        >
          {children}
        </div>
      </div>
    </StatusCapsuleContext.Provider>
  );
}

function StatusCapsuleTitle({ title }: { title: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Goal 标题保留溢出淡出；其他胶囊由状态栏统一决定折叠。
    const measure = () => setOverflow(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [title]);
  return (
    <span
      ref={ref}
      className={cn(
        "block min-w-0 overflow-hidden whitespace-nowrap",
        overflow && "[mask-image:linear-gradient(to_right,black_calc(100%_-_1rem),transparent)]",
      )}
    >
      {title}
    </span>
  );
}

export function StatusCapsule({
  id,
  label,
  secondary,
  icon,
  children,
  tone,
  attention = false,
  dataAttributes,
  keepLabel = false,
  hint,
}: {
  id: string;
  label: ReactNode;
  secondary?: ReactNode;
  icon: ReactNode;
  children: ReactNode;
  tone?: "warning" | "destructive";
  attention?: boolean;
  dataAttributes?: Record<`data-${string}`, string | number | undefined>;
  keepLabel?: boolean;
  hint?: string;
}) {
  const shared = useContext(StatusCapsuleContext);
  const hideLabel = !keepLabel && (shared?.hiddenLabels.includes(id) ?? false);
  const [localOpen, setLocalOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const setSharedOpen = shared?.setOpen;
  useEffect(
    () => () => {
      // 状态消失时清除展开身份，避免同类状态再次出现时自动展开。
      setSharedOpen?.((current) => (current === id ? null : current));
    },
    [id, setSharedOpen],
  );
  const open = shared ? shared.open === id : localOpen;
  useEffect(() => {
    if (attention) trigger.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [attention]);
  const capsuleTrigger = (
    <PopoverTrigger asChild>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        size="sm"
        data-status-capsule={id}
        data-capsule-keep-label={keepLabel || undefined}
        {...dataAttributes}
        // Tooltip 与 Popover 共用触发器时会覆盖 data-state，导致已打开详情被误判为关闭。
        // 此按钮的公开状态只属于详情浮层；提示使用自己的内容节点状态。
        data-state={open ? "open" : "closed"}
        aria-label={hint ?? (hideLabel && typeof label === "string" ? label : undefined)}
        // 基础 Button 的 bg-clip-padding 会让边框下方缺少背景；胶囊局部覆盖以保持边缘连续。
        className={cn(
          "relative grid h-8 min-w-min max-w-64 shrink gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border backdrop-blur-md pl-2 pr-2.5 text-ui-base shadow-(--shadow-composer-soft) @max-[640px]:gap-1",
          // flex 的 min-w-0 会把外框缩得比固定图标与数字更窄；Grid 最小列宽保护这些槽位。
          hideLabel
            ? "grid-cols-[auto_auto] shrink-0"
            : secondary != null && id !== "activity"
              ? "grid-cols-[auto_minmax(0,1fr)_auto]"
              : "grid-cols-[auto_minmax(0,1fr)]",
          tone === "warning" && "text-warning",
          tone === "destructive" && "text-destructive",
          keepLabel && "h-auto min-h-8 min-w-0 max-w-full shrink-0 py-1",
        )}
      >
        <span
          className={cn(
            "flex h-4 shrink-0 items-center justify-center",
            id === "activity" ? "min-w-4" : "w-4",
          )}
        >
          {icon}
        </span>
        {id === "activity" ? (
          // 摘要使用内联文本；空格保持主字号，数字沿用其他胶囊的次要层级。
          <span
            data-activity-summary-text
            className="whitespace-nowrap text-ui-base text-foreground tabular-nums"
          >
            <span data-capsule-label>{label}</span>
            {secondary != null ? (
              <>
                {" "}
                <span data-status-capsule-secondary className="text-ui-sm text-foreground-subtle">
                  {secondary}
                </span>
              </>
            ) : null}
          </span>
        ) : (
          <>
            <span
              data-capsule-label
              className={cn(
                "min-w-0 text-ui-base",
                hideLabel
                  ? "pointer-events-none invisible absolute w-max whitespace-nowrap"
                  : "overflow-hidden",
              )}
            >
              {typeof label === "string" ? <StatusCapsuleTitle title={label} /> : label}
            </span>
            {secondary != null ? (
              <span
                data-status-capsule-secondary
                className="flex shrink-0 items-center gap-1 text-ui-sm text-foreground-subtle tabular-nums"
              >
                {secondary}
              </span>
            ) : null}
          </>
        )}
      </Button>
    </PopoverTrigger>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => (shared ? shared.setOpen(next ? id : null) : setLocalOpen(next))}
    >
      {hint ? (
        <ControlHintTooltip title={hint} collisionPadding={12} triggerClassName="shrink">
          {capsuleTrigger}
        </ControlHintTooltip>
      ) : (
        capsuleTrigger
      )}
      {open ? (
        <PopoverContent
          side="top"
          align="center"
          collisionPadding={12}
          data-status-capsule-content={id}
          className={cn(
            "composer-status-popover w-80 max-w-[calc(100vw-1.5rem)] max-h-[min(60dvh,var(--radix-popover-content-available-height))] overflow-y-auto rounded-xl p-2",
            // 操作区分隔线已提供间距，避免叠加共享浮层的 gap-4。
            (id === "git" || id === "activity") && "gap-0",
          )}
        >
          {children}
        </PopoverContent>
      ) : null}
    </Popover>
  );
}

export interface ConversationStatusPanelProps {
  latestFileChanges?: ConversationSnapshot["latestFileChanges"];
  fileChangesContext?: ConversationRowRenderContext;
  worktreeRoot?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  goal?: GoalState | null;
  plan?: PlanState | null;
  backgroundWorks?: readonly BackgroundWorkSummary[];
  runningSubagents?: readonly ConversationStatusPanelRunningSubagent[];
  endedSubagents?: SubagentProjectionState["ended"];
  activitySummaryDismissed?: ConversationSnapshot["activitySummaryDismissed"];
  activityAvatarDismissed?: ConversationSnapshot["activityAvatarDismissed"];
  pendingSubagentStops?: ReadonlySet<string>;
  /**
   * runtime 不在线时为 true：终端、工作流、智能体三个分区的运行项都在 runtime 里执行，此时都没有
   * 执行者，计时停在断开前（停止 / 取消入口由宿主不下发回调来隐藏）。
   */
  timersPaused?: boolean;
  /** 本会话 `snapshot.workflowRuns.runs`；与 backgroundWorks 在模型层按 workId ≡ runId 联接。 */
  workflowRuns?: readonly WorkflowRunState[];
  /**
   * 已结束的 workflow run 条数（journal 口径，`countEndedWorkflowRuns`）。
   * 面板不自己算：它手上的投影是 memory-only 的活状态，重启后为空，而这条计数恰恰要在重启后
   * 仍然正确。
   */
  endedWorkflowRunCount?: number;
  /** CLI 当前批次完整成功数，不含 Bash；缺席时兼容旧 CLI 的预览计数。 */
  completedActivityCount?: number | null;
  endedSubagentCount?: number;
  rootSessionId?: string;
  parentSessionId?: string;
  onPauseGoal?: () => void;
  onResumeGoal?: () => void;
  onOpenBackgroundBash?: (work: BackgroundWorkSummary) => void;
  onCancelBackgroundWork?: (workId: string) => void;
  onStopSubagent?: (control: { taskId: string; executionId: string }) => void;
  onOpenSubagentSession?: (request: OpenSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenSubagentDirectorySideTabRequest) => void;
  onOpenWorkflowRun?: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  onOpenWorkflowRunDirectory?: (request: OpenWorkflowRunDirectorySideTabRequest) => void;
}
const EMPTY_RUNNING_SUBAGENTS: readonly ConversationStatusPanelRunningSubagent[] = [];
const EMPTY_WORKFLOW_RUNS: readonly WorkflowRunState[] = [];

function formatDurationUnits(
  totalSeconds: number,
  formatMessage: ReturnType<typeof useWCodeIntl>["intl"]["formatMessage"],
) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const restSeconds = seconds % 60;
  const hourUnit = formatMessage({ id: "chat.summaryPanel.duration.hours" });
  const minuteUnit = formatMessage({ id: "chat.summaryPanel.duration.minutes" });
  const secondUnit = formatMessage({ id: "chat.summaryPanel.duration.seconds" });
  const parts: string[] = [];

  if (hours > 0) {
    parts.push(`${hours}${hourUnit}`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}${minuteUnit}`);
  }
  if (restSeconds > 0 || parts.length === 0) {
    parts.push(`${restSeconds}${secondUnit}`);
  }
  return parts.join(" ");
}

function getBackgroundWorkElapsedMs(work: BackgroundWorkSummary, now: number) {
  return Math.max(0, now - work.startedAt);
}

function GoalStatusSection({
  model,
  onPauseGoal,
  onResumeGoal,
}: {
  model: ConversationStatusPanelModel;
  onPauseGoal?: () => void;
  onResumeGoal?: () => void;
}) {
  const { intl } = useWCodeIntl();
  const goal = model.goal;
  const isPausable =
    goal?.status === "active" || goal?.status === "verifying" || goal?.status === "notSatisfied";
  const isPaused = goal?.status === "paused";
  const isFailed = goal?.status === "failed";
  const isDone = goal?.status === "verified";
  const iterationRows = useMemo(
    () => (goal ? buildConversationGoalIterationSummaries(goal) : []),
    [goal],
  );
  // 用时秒针只看「有没有在跑」这一个布尔。effect 不能以整个 goal 对象为依赖：
  // 每个 goal 事件都同步 setNow 并重建 interval——落在投影帧的同步提交里，给 React 的嵌套更新计数
  // 记一笔（与工作流卡 React #185 崩溃同形）。
  const now = useNowTicker(isPausable && goal?.activeRunStartedAtMs != null);

  if (!goal) return null;

  const elapsed = formatDurationUnits(
    getConversationGoalElapsedSeconds(goal, now),
    intl.formatMessage,
  );
  const pauseButton = (
    <ControlHintTooltip title={intl.formatMessage({ id: "chat.target.pause" })}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="shrink-0"
        data-goal-action="pause"
        disabled={!onPauseGoal}
        aria-label={intl.formatMessage({ id: "chat.target.pause" })}
        onClick={onPauseGoal}
      >
        <PauseIcon className="size-3.5" />
        {intl.formatMessage({ id: "chat.target.pause" })}
      </Button>
    </ControlHintTooltip>
  );
  const resumeButton = (
    <ControlHintTooltip title={intl.formatMessage({ id: "chat.target.resume" })}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="shrink-0"
        data-goal-action="resume"
        disabled={!onResumeGoal}
        aria-label={intl.formatMessage({ id: "chat.target.resume" })}
        onClick={onResumeGoal}
      >
        <PlayIcon className="size-3.5" />
        {intl.formatMessage({ id: "chat.target.resume" })}
      </Button>
    </ControlHintTooltip>
  );
  // Bug 原因：校验进入 failed_closed 后底层 target 仍为 active，原先 UI 既不展示继续也不展示暂停，
  // 导致用户陷入无法操作的死状态。failed 态同时提供继续（重试续跑）与暂停（收口目标）按钮。
  const control = isPausable ? (
    pauseButton
  ) : isPaused ? (
    resumeButton
  ) : isFailed ? (
    <div className="flex shrink-0 items-center gap-1">
      {resumeButton}
      {pauseButton}
    </div>
  ) : isDone ? (
    <CircleCheckBigIcon
      aria-label={intl.formatMessage({ id: "chat.goalVerification.complete" })}
      className="size-4 shrink-0 text-success"
    />
  ) : null;

  return (
    <section data-status-section="goal" className="min-w-0">
      <div className="px-2 pt-2 text-ui-base break-words">{goal.objective}</div>
      <div className="flex min-h-8 items-center justify-between gap-2 px-2 py-2 text-ui-sm text-foreground-subtle">
        <span
          className="tabular-nums"
          data-goal-elapsed-seconds={getConversationGoalElapsedSeconds(goal, now)}
        >
          {intl.formatMessage({ id: "chat.target.elapsed" }, { duration: elapsed })}
        </span>
        {control}
      </div>
      <div className="space-y-0">
        {/* 首轮摘要是模型自动生成的占位；没有轮次数据时不重复展示目标短标题。 */}
        {iterationRows
          .filter(
            (row) =>
              row.iteration > 1 ||
              row.totalCount > 0 ||
              row.verificationOutcome != null ||
              goal.iterations?.some((entry) => entry.iteration === row.iteration),
          )
          .map((row) => {
            const title =
              row.title ??
              intl.formatMessage(
                { id: "chat.summaryPanel.goalIterationValue" },
                { count: String(row.iteration) },
              );
            return (
              <div
                key={row.iteration}
                data-goal-iteration={row.iteration}
                data-goal-iteration-completed={row.completed}
                data-goal-verification-outcome={row.verificationOutcome ?? undefined}
                className="flex min-w-0 cursor-default items-start gap-2 rounded-lg px-2 py-2 hover:bg-hover"
                title={title}
              >
                {row.completed ? (
                  <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-success text-ui-xs tabular-nums text-success">
                    {row.iteration}
                  </span>
                ) : (
                  <GoalIcon className="size-4 shrink-0 text-foreground-subtle" />
                )}
                <p className="line-clamp-3 min-w-0 flex-1 text-ui-base leading-4 text-foreground">
                  {title}
                </p>
                {row.totalCount > 0 ? (
                  <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">
                    {row.completedCount}/{row.totalCount}
                  </span>
                ) : null}
              </div>
            );
          })}
      </div>
    </section>
  );
}

function PlanStatusIcon({ status }: { status: PlanState["items"][number]["status"] }) {
  if (status === "completed") {
    return <CheckCircle2Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />;
  }
  if (status === "inProgress") {
    return <ArrowRightIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-foreground" />;
  }
  return <CircleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" />;
}

function PlanStatusItemRows({ items }: { items: PlanState["items"] }) {
  return items.map((item) => (
    <li
      key={item.id}
      data-plan-status={item.status}
      className="flex min-h-8 items-start gap-2 rounded-lg px-2 py-1.5 text-ui-base hover:bg-hover"
    >
      <PlanStatusIcon status={item.status} />
      <span
        title={item.content}
        className={cn(
          "min-w-0 flex-1 break-words leading-5",
          item.status === "completed" ? "text-foreground-subtlest line-through" : "text-foreground",
        )}
      >
        {item.content}
      </span>
    </li>
  ));
}

function PlanStatusSection({ model }: { model: ConversationStatusPanelModel }) {
  const focusCurrent = useCallback((node: HTMLUListElement | null) => {
    node?.querySelector('[data-plan-status="inProgress"]')?.scrollIntoView({ block: "nearest" });
  }, []);
  const plan = model.plan;
  if (!plan) return null;

  return (
    <section data-status-section="plan" className="min-w-0">
      <ul ref={focusCurrent}>
        <PlanStatusItemRows items={plan.items} />
      </ul>
    </section>
  );
}

function RunningWorkCancelButton({
  workId,
  onCancel,
}: {
  workId: string;
  onCancel?: (workId: string) => void;
}) {
  const { intl } = useWCodeIntl();
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      onCancel?.(workId);
    },
    [onCancel, workId],
  );

  if (!onCancel) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid={testId(TID_V4_BACKGROUND_WORK_CANCEL, workId)}
      aria-label={intl.formatMessage({
        id: "chat.summaryPanel.stopRunningBackgroundTask",
      })}
      onClick={handleClick}
      className="pointer-events-auto relative z-[2] ml-auto h-6 shrink-0 px-1.5 text-ui-base text-foreground"
    >
      <CircleStopIcon aria-hidden className="size-3" />
      {intl.formatMessage({ id: "chat.statusPanel.runningStop" })}
    </Button>
  );
}

export function buildRunningSubagentOpenRequest({
  parentSessionId,
  rootSessionId,
  subagent,
}: {
  parentSessionId?: string;
  rootSessionId?: string;
  subagent: WCodeSessionRunningSubagent;
}): OpenSubagentSideTabRequest | null {
  if (!parentSessionId) return null;
  return {
    rootSessionId: rootSessionId ?? parentSessionId,
    parentSessionId,
    childSessionId: subagent.childSessionId,
    subagentType: subagent.subagentType,
    title: subagent.title,
  };
}

function RunningStatusItem({
  now,
  onOpenBackgroundBash,
  onCancelBackgroundWork,
  work,
}: {
  now: number;
  onOpenBackgroundBash?: (work: BackgroundWorkSummary) => void;
  onCancelBackgroundWork?: (workId: string) => void;
  work: BackgroundWorkSummary;
}) {
  const { intl } = useWCodeIntl();

  return (
    <li
      data-testid={testId(TID_V4_BACKGROUND_WORK_ITEM, work.workId)}
      data-background-task-kind={work.kind}
      data-work-id={work.workId}
      data-work-status={work.status}
      className="group relative flex min-w-0 items-start gap-2 rounded-lg px-2 py-2 hover:bg-hover"
    >
      {onOpenBackgroundBash ? (
        <button
          type="button"
          className="absolute inset-0 rounded-lg focus-visible:outline-ring"
          aria-label={intl.formatMessage({ id: "bashOutput.open" }, { title: work.title })}
          data-testid="background-bash-open"
          onClick={() => onOpenBackgroundBash(work)}
        />
      ) : null}
      <SquareTerminalIcon className="pointer-events-none relative z-[1] mt-0.5 size-4 shrink-0 text-foreground-subtle" />
      <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="line-clamp-2 text-ui-base leading-5 text-foreground">{work.title}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui-base">
          <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">
            {formatBackgroundTaskElapsedLabel(
              getBackgroundWorkElapsedMs(work, now),
              intl.formatMessage,
            )}
          </span>
          {work.cancellable !== false ? (
            <RunningWorkCancelButton workId={work.workId} onCancel={onCancelBackgroundWork} />
          ) : null}
        </div>
      </div>
    </li>
  );
}

/** 未命名的判定：`title ≡ runId`（见 `ConversationStatusPanelWorkflowRun.title`）。 */
function workflowRunDisplayName(run: ConversationStatusPanelWorkflowRun): string | null {
  return run.title && run.title !== run.runId ? run.title : null;
}

/** 单盏状态灯（pending 空心、running 脉冲），与卡片、侧栏同一套 `STATUS_DOT`。 */
function WorkflowRunLamp({ status }: { status: "pending" | "running" }) {
  return (
    <span aria-hidden="true" data-workflow-run-lamp={status} className={stationLampClass(status)} />
  );
}

// 活动行按标题、头像、耗时与操作分层，避免悬停时用停止按钮遮住耗时。
const WorkflowRunRow = memo(function WorkflowRunRow({
  now,
  onCancelBackgroundWork,
  onOpenWorkflowRun,
  run,
  liveRun,
}: {
  now: number;
  onCancelBackgroundWork?: (workId: string) => void;
  onOpenWorkflowRun?: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  run: ConversationStatusPanelWorkflowRun;
  liveRun?: WorkflowRunState;
}) {
  const { intl } = useWCodeIntl();
  const openTarget = onOpenWorkflowRun ? workflowRunOpenTarget(run) : null;
  const displayName =
    workflowRunDisplayName(run) ??
    intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });
  const canStop = Boolean(run.workId && run.cancellable !== false && onCancelBackgroundWork);
  const actors = liveRun?.actors;
  const visibleActors =
    actors && actors.length > MAX_STATUS_ROW_ACTOR_FACES
      ? actors.slice(0, MAX_STATUS_ROW_ACTOR_FACES)
      : actors;
  const overflowActorsCount =
    actors && actors.length > MAX_STATUS_ROW_ACTOR_FACES
      ? actors.length - MAX_STATUS_ROW_ACTOR_FACES
      : 0;
  const waitingReason = workflowRunWaitingReason(liveRun);
  return (
    <li
      data-testid={run.workId ? testId(TID_V4_BACKGROUND_WORK_ITEM, run.workId) : undefined}
      data-background-task-kind="workflow"
      data-workflow-run-id={run.runId}
      data-work-id={run.workId}
      data-work-status={run.status}
      className="group relative flex min-w-0 items-start gap-2 rounded-lg p-2 hover:bg-hover"
    >
      {openTarget ? (
        <button
          type="button"
          data-workflow-run-details-trigger="true"
          data-workflow-run-id={run.runId}
          aria-label={intl.formatMessage({ id: "chat.toolCall.workflow.openRunDetails" })}
          onClick={() => onOpenWorkflowRun?.(openTarget)}
          className="absolute inset-0 z-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused"
        />
      ) : null}
      <span className="pointer-events-none relative z-[1] flex h-5 w-4 shrink-0 items-center justify-center">
        {run.status ? <WorkflowRunLamp status={run.status} /> : null}
      </span>
      <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="line-clamp-2 text-ui-base leading-5 text-foreground">{displayName}</span>
        {visibleActors?.length ? (
          <span className="flex flex-wrap items-center gap-2">
            {visibleActors.map((actor) => (
              <WorkflowAgentFace
                key={`${actor.siteId}:${actor.ordinal}`}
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
            ))}
            {overflowActorsCount > 0 ? (
              <span
                className="font-mono text-ui-xs tabular-nums text-foreground-subtlest"
                data-testid="workflow-row-actors-overflow"
              >
                +{overflowActorsCount}
              </span>
            ) : null}
          </span>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {run.startedAt !== undefined && run.status !== "pending" ? (
            <span className="text-ui-sm tabular-nums text-foreground-subtle">
              {formatBackgroundTaskElapsedLabel(
                Math.max(0, now - run.startedAt),
                intl.formatMessage,
              )}
            </span>
          ) : null}
          {waitingReason ? (
            <span
              className="text-ui-sm text-foreground-subtlest"
              data-workflow-waiting-reason={waitingReason}
            >
              {intl.formatMessage({ id: workflowWaitingReasonMessageId(waitingReason) })}
            </span>
          ) : null}
          {canStop && run.workId ? (
            <RunningWorkCancelButton workId={run.workId} onCancel={onCancelBackgroundWork} />
          ) : null}
        </div>
      </div>
    </li>
  );
});

function SubagentStatusSection({
  timersPaused = false,
  onStopSubagent,
  pendingSubagentStops,
  onOpenSubagentSession,
  parentSessionId,
  rootSessionId,
  subagents,
}: {
  timersPaused?: boolean;
  onStopSubagent?: (control: { taskId: string; executionId: string }) => void;
  pendingSubagentStops?: ReadonlySet<string>;
  onOpenSubagentSession?: (request: OpenSubagentSideTabRequest) => void;
  parentSessionId?: string;
  rootSessionId?: string;
  subagents: readonly ConversationStatusPanelRunningSubagent[];
}) {
  const { intl } = useWCodeIntl();
  const [now, setNow] = useState(() => Date.now());
  const presentation = useToolPresentationCapabilities();
  const ordered = useMemo(
    () => [...subagents].sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0)),
    [subagents],
  );
  useEffect(() => {
    if (subagents.length === 0 || timersPaused) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [subagents.length, timersPaused]);
  if (subagents.length === 0) return null;
  const rows = (
    <ul className="space-y-0">
      {ordered.map((subagent) => {
        const configuredColor = presentation.agentColor?.(subagent.subagentType);
        const request = buildRunningSubagentOpenRequest({
          parentSessionId,
          rootSessionId,
          subagent,
        });
        const canOpenSubagentSession = Boolean(request && onOpenSubagentSession);
        const stopControl = subagent.stopControl;
        const pendingStopKey = stopControl
          ? JSON.stringify([stopControl.taskId, stopControl.executionId])
          : null;
        const stopPending = Boolean(pendingStopKey && pendingSubagentStops?.has(pendingStopKey));
        const canStopSubagent = Boolean(stopControl && onStopSubagent);
        // parked：后台子代理这一轮已结束，在等它自己的后台工作；仍在运行、可停止，用等待表情和状态文字区分。
        const parked = subagent.parked === true;
        return (
          <li
            key={subagent.childSessionId}
            data-testid="v4-running-subagent-item"
            data-background-task-kind="agent"
            data-child-session-id={subagent.childSessionId}
            data-subagent-task-id={stopControl?.taskId}
            data-subagent-execution-id={stopControl?.executionId}
            data-subagent-status={parked ? "parked" : subagent.status}
            data-work-status="running"
            className={cn(
              "group relative flex min-w-0 items-start gap-2 rounded-lg px-2 py-2 hover:bg-hover",
              canOpenSubagentSession && "cursor-pointer",
            )}
          >
            {canOpenSubagentSession ? (
              // Agent 行同时包含“打开详情”和 Stop，不能用整行 button 包住
              // Stop 形成嵌套按钮。透明同级按钮承接详情，Stop 保持独立交互层且阻止冒泡。
              <button
                type="button"
                data-running-subagent-session-trigger="true"
                data-child-session-id={subagent.childSessionId}
                aria-label={intl.formatMessage({
                  id: "chat.summaryPanel.openRunningSubagentSession",
                })}
                onClick={() => request && onOpenSubagentSession?.(request)}
                className="absolute inset-0 z-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused"
              />
            ) : null}
            {/* 活动项统一使用 16px 图标列；覆盖头像最小尺寸，并按标题首行居中。 */}
            <span className="pointer-events-none relative z-[1] flex h-5 w-4 shrink-0 items-center justify-center">
              <WorkflowAgentFace
                avatarIndex={undefined}
                name={subagent.subagentType}
                status={parked ? undefined : "running"}
                color={configuredColor ? SUBAGENT_WORKFLOW_COLOR[configuredColor] : undefined}
                className="size-4 min-h-4! min-w-4!"
              />
            </span>
            <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="line-clamp-2 text-ui-base leading-5 text-foreground">
                {subagent.title}
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui-base">
                <span className="text-ui-sm tabular-nums text-foreground-subtle">
                  {formatBackgroundTaskElapsedLabel(
                    Math.max(0, now - (subagent.startedAt ?? now)),
                    intl.formatMessage,
                  )}
                </span>
                {parked ? (
                  <span
                    data-testid="v4-running-subagent-parked"
                    className="text-ui-sm text-foreground-subtle"
                  >
                    {intl.formatMessage({ id: "subagentDirectory.status.parked" })}
                  </span>
                ) : null}
                {canStopSubagent && stopControl ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="v4-running-subagent-stop"
                    data-subagent-task-id={stopControl.taskId}
                    data-subagent-execution-id={stopControl.executionId}
                    aria-label={intl.formatMessage({
                      id: "chat.summaryPanel.stopRunningSubagent",
                    })}
                    aria-busy={stopPending}
                    disabled={stopPending}
                    onClick={(event) => {
                      event.stopPropagation();
                      onStopSubagent?.(stopControl);
                    }}
                    className="pointer-events-auto relative z-[2] ml-auto h-6 shrink-0 px-1.5 text-ui-base text-foreground"
                  >
                    <CircleStopIcon aria-hidden className="size-3" />
                    {intl.formatMessage({ id: "chat.statusPanel.runningStop" })}
                  </Button>
                ) : null}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
  return <li>{rows}</li>;
}

/**
 * 「已结束的 X · N ›」页脚行：分区里那条通往目录页的入口。
 *
 * Agents 与 Workflows **共用这一个** affordance（图标/文案/计数/回调由调用方给）。抽出来的
 * 理由不是省行数，而是不出现第二套画法：两个分区的页脚行若各写一遍，两者会随时间长出不同的
 * 间距、不同的 hover、不同的计数位置，而它们在读者眼里本来是同一个动作。
 *
 * `count <= 0` 或缺回调即整行缺席：一个点了没反应的入口比没有入口更糟。
 */
function EndedDirectoryRow({
  count,
  icon,
  label,
  onOpen,
  separated,
  testId,
}: {
  count: number;
  icon: ReactNode;
  label: string;
  onOpen?: () => void;
  separated: boolean;
  testId?: string;
}) {
  if (count <= 0 || !onOpen) return null;
  return (
    <div className={cn(separated && "mt-1 border-t-[0.5px] border-border/50 pt-1")}>
      <button
        type="button"
        data-testid={testId}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-ui-base text-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-input-border-focused"
        onClick={onOpen}
      >
        {icon}
        <span>{label}</span>
        <span className="ml-auto text-ui-sm tabular-nums text-foreground-subtle">{count}</span>
        <ChevronRightIcon className="size-4 text-foreground-subtle" />
      </button>
    </div>
  );
}

type ActivityResult = "completed" | "stopped" | "failed";

function EndedActivityItem({
  title,
  summary,
  result,
  icon,
  actors,
  startedAt,
  endedAt,
  onOpen,
}: {
  title: string;
  summary?: string;
  result: ActivityResult;
  icon: ReactNode;
  actors?: WorkflowRunState["actors"];
  startedAt?: number;
  endedAt?: number;
  onOpen?: () => void;
}) {
  const { intl } = useWCodeIntl();
  const visibleActors =
    actors && actors.length > MAX_STATUS_ROW_ACTOR_FACES
      ? actors.slice(0, MAX_STATUS_ROW_ACTOR_FACES)
      : actors;
  const overflowActorsCount =
    actors && actors.length > MAX_STATUS_ROW_ACTOR_FACES
      ? actors.length - MAX_STATUS_ROW_ACTOR_FACES
      : 0;
  return (
    <li
      data-activity-result={result}
      className="relative flex items-start gap-2 rounded-lg p-2 hover:bg-hover"
    >
      {onOpen ? (
        <button
          type="button"
          className="absolute inset-0 rounded-lg"
          aria-label={title}
          onClick={onOpen}
        />
      ) : null}
      <span className="pointer-events-none relative mt-0.5 size-4 shrink-0">{icon}</span>
      <div className="pointer-events-none relative flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="line-clamp-2 text-ui-base leading-5">{title}</span>
        {visibleActors?.length ? (
          <span className="flex flex-wrap items-center gap-2">
            {visibleActors.map((actor) => (
              <WorkflowAgentFace
                key={`${actor.siteId}:${actor.ordinal}`}
                avatarIndex={undefined}
                name={actor.name || actor.siteId}
                status={actor.status === "completed" ? "done" : undefined}
                showCompletionMark={actor.status === "completed"}
                className="size-4 min-h-4! min-w-4!"
              />
            ))}
            {overflowActorsCount > 0 ? (
              <span
                className="font-mono text-ui-xs tabular-nums text-foreground-subtlest"
                data-testid="workflow-row-actors-overflow"
              >
                +{overflowActorsCount}
              </span>
            ) : null}
          </span>
        ) : null}
        {/* 结束摘要可能沿用启动描述，和标题相同时不重复展示；保留不同摘要的原文。 */}
        {summary?.trim() && summary.trim() !== title.trim() ? (
          <span className="line-clamp-2 text-ui-sm text-foreground-subtle">{summary}</span>
        ) : null}
        <span className="flex gap-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: `chat.capsule.activity.${result}` })}
          {startedAt !== undefined && endedAt !== undefined ? (
            <span className="tabular-nums">
              {formatDurationUnits(
                Math.max(0, Math.floor((endedAt - startedAt) / 1000)),
                intl.formatMessage,
              )}
            </span>
          ) : null}
        </span>
      </div>
    </li>
  );
}

type ActivityPopoverEntry =
  | { kind: "running-bash"; id: string; startedAt?: number; work: BackgroundWorkSummary }
  | {
      kind: "running-workflow";
      id: string;
      startedAt?: number;
      run: ConversationStatusPanelWorkflowRun;
    }
  | {
      kind: "running-agent";
      id: string;
      startedAt?: number;
      agent: ConversationStatusPanelRunningSubagent;
    }
  | { kind: "ended-bash"; id: string; work: BackgroundWorkSummary }
  | { kind: "ended-workflow"; id: string; run: WorkflowRunState }
  | {
      kind: "ended-agent";
      id: string;
      agent: NonNullable<SubagentProjectionState["ended"]>[number];
    };

const VirtualizedActivityList = memo(function VirtualizedActivityList({
  entries,
  renderEntry,
  scrollElement,
}: {
  entries: readonly ActivityPopoverEntry[];
  renderEntry: (entry: ActivityPopoverEntry) => ReactNode;
  scrollElement: HTMLDivElement;
}) {
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => ACTIVITY_ROW_ESTIMATE_PX,
    overscan: 6,
  });

  const virtualItems = virtualizer.getVirtualItems();
  if (virtualItems.length === 0) {
    // 兼容零高度容器（如 jsdom 单测）：退回首批条目渲染。
    return (
      <>
        {entries.slice(0, ACTIVITY_LIST_VIRTUALIZE_THRESHOLD).map((entry) => (
          <ul key={entry.id} data-activity-id={entry.id}>
            {renderEntry(entry)}
          </ul>
        ))}
      </>
    );
  }

  return (
    <div
      style={{
        height: virtualizer.getTotalSize(),
        position: "relative",
        width: "100%",
      }}
    >
      {virtualItems.map((virtualItem) => {
        const entry = entries[virtualItem.index]!;
        return (
          <div
            key={entry.id}
            ref={virtualizer.measureElement}
            data-index={virtualItem.index}
            style={{
              left: 0,
              position: "absolute",
              top: 0,
              transform: `translateY(${virtualItem.start}px)`,
              width: "100%",
            }}
          >
            <ul data-activity-id={entry.id}>{renderEntry(entry)}</ul>
          </div>
        );
      })}
    </div>
  );
});

/**
 * 活动胶囊展开后的明细列表（Spec 001 AC-010）：
 * 仅在胶囊打开时挂载，折叠态零排序、零 JSX 构建、零 1Hz 计时重绘；
 * 展开后以 O(1) Map 查找关联对象，并在长列表（> 16 条）时启用虚拟滚动。
 */
const ActivityPopoverList = memo(function ActivityPopoverList({
  backgroundWorksById,
  endedAgents,
  endedRuns,
  endedWorks,
  onCancelBackgroundWork,
  onOpenBackgroundBash,
  onOpenSubagentSession,
  onOpenWorkflowRun,
  onStopSubagent,
  parentSessionId,
  pendingSubagentStops,
  rootSessionId,
  runningBashWorks,
  runningSubagentWorks,
  runningWorkflowRuns,
  timersPaused,
  workflowRunsById,
}: {
  backgroundWorksById: ReadonlyMap<string, BackgroundWorkSummary>;
  endedAgents: readonly NonNullable<SubagentProjectionState["ended"]>[number][];
  endedRuns: readonly WorkflowRunState[];
  endedWorks: readonly BackgroundWorkSummary[];
  onCancelBackgroundWork?: (workId: string) => void;
  onOpenBackgroundBash?: (work: BackgroundWorkSummary) => void;
  onOpenSubagentSession?: (request: OpenSubagentSideTabRequest) => void;
  onOpenWorkflowRun?: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  onStopSubagent?: (control: { taskId: string; executionId: string }) => void;
  parentSessionId?: string;
  pendingSubagentStops?: ReadonlySet<string>;
  rootSessionId?: string;
  runningBashWorks: readonly BackgroundWorkSummary[];
  runningSubagentWorks: readonly ConversationStatusPanelRunningSubagent[];
  runningWorkflowRuns: readonly ConversationStatusPanelWorkflowRun[];
  timersPaused?: boolean;
  workflowRunsById: ReadonlyMap<string, WorkflowRunState>;
}) {
  const { intl } = useWCodeIntl();
  const presentation = useToolPresentationCapabilities();
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const now = useNowTicker(
    !timersPaused && runningBashWorks.length + runningWorkflowRuns.length > 0,
  );

  const entries = useMemo<ActivityPopoverEntry[]>(() => {
    const activeEntries: Extract<
      ActivityPopoverEntry,
      { kind: "running-bash" | "running-workflow" | "running-agent" }
    >[] = [
      ...runningBashWorks.map((work) => ({
        kind: "running-bash" as const,
        id: `bash:${work.workId}`,
        startedAt: work.startedAt,
        work,
      })),
      ...runningWorkflowRuns.map((run) => ({
        kind: "running-workflow" as const,
        id: `workflow:${run.runId}`,
        startedAt: run.startedAt,
        run,
      })),
      ...runningSubagentWorks.map((agent) => ({
        kind: "running-agent" as const,
        id: `agent:${agent.childSessionId}`,
        startedAt: agent.startedAt,
        agent,
      })),
    ];
    activeEntries.sort(
      (a, b) =>
        (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    );
    return [
      ...activeEntries,
      ...endedWorks.map((work) => ({
        kind: "ended-bash" as const,
        id: `bash:${work.workId}`,
        work,
      })),
      ...endedRuns.map((run) => ({
        kind: "ended-workflow" as const,
        id: `workflow:${run.runId}`,
        run,
      })),
      ...endedAgents.map((agent) => ({
        kind: "ended-agent" as const,
        id: `agent:${agent.childSessionId}`,
        agent,
      })),
    ];
  }, [
    endedAgents,
    endedRuns,
    endedWorks,
    runningBashWorks,
    runningSubagentWorks,
    runningWorkflowRuns,
  ]);

  const renderEntry = useCallback(
    (entry: ActivityPopoverEntry): ReactNode => {
      switch (entry.kind) {
        case "running-bash":
          return (
            <RunningStatusItem
              work={entry.work}
              now={now}
              onOpenBackgroundBash={onOpenBackgroundBash}
              onCancelBackgroundWork={onCancelBackgroundWork}
            />
          );
        case "running-workflow":
          return (
            <WorkflowRunRow
              run={entry.run}
              liveRun={workflowRunsById.get(entry.run.runId)}
              now={now}
              onOpenWorkflowRun={onOpenWorkflowRun}
              onCancelBackgroundWork={onCancelBackgroundWork}
            />
          );
        case "running-agent":
          return (
            <SubagentStatusSection
              timersPaused={timersPaused}
              subagents={[entry.agent]}
              parentSessionId={parentSessionId}
              rootSessionId={rootSessionId}
              onStopSubagent={onStopSubagent}
              pendingSubagentStops={pendingSubagentStops}
              onOpenSubagentSession={onOpenSubagentSession}
            />
          );
        case "ended-bash": {
          const { work } = entry;
          const result: ActivityResult =
            work.status === "failed"
              ? "failed"
              : work.status === "cancelled"
                ? "stopped"
                : "completed";
          return (
            <EndedActivityItem
              title={work.title}
              summary={work.resultSummary}
              result={result}
              icon={<SquareTerminalIcon className="size-4" />}
              startedAt={work.startedAt}
              endedAt={work.endedAt}
              onOpen={onOpenBackgroundBash ? () => onOpenBackgroundBash(work) : undefined}
            />
          );
        }
        case "ended-workflow": {
          const { run } = entry;
          const work = backgroundWorksById.get(run.runId);
          const result: ActivityResult =
            run.status === "errored"
              ? "failed"
              : run.status === "stopped"
                ? "stopped"
                : "completed";
          const title =
            work?.title && work.title !== run.runId
              ? work.title
              : intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });
          return (
            <EndedActivityItem
              title={title}
              result={result}
              summary={run.error || run.resultPreview}
              icon={
                <span
                  className={cn(
                    "mt-1 block size-1.5 rounded-full",
                    result === "completed"
                      ? "bg-success"
                      : result === "failed"
                        ? "bg-destructive"
                        : "bg-foreground-subtle",
                  )}
                />
              }
              actors={run.actors}
              startedAt={work?.startedAt}
              endedAt={work?.endedAt}
              onOpen={
                run.toolCallId && onOpenWorkflowRun
                  ? () =>
                      onOpenWorkflowRun({
                        runId: run.runId,
                        toolCallId: run.toolCallId!,
                        workflowName: title,
                      })
                  : undefined
              }
            />
          );
        }
        case "ended-agent": {
          const { agent } = entry;
          const configuredColor = presentation.agentColor?.(agent.subagentType);
          const result: ActivityResult =
            agent.status === "failed"
              ? "failed"
              : agent.status === "cancelled"
                ? "stopped"
                : "completed";
          return (
            <EndedActivityItem
              title={agent.title}
              result={result}
              summary={agent.summary}
              icon={
                <WorkflowAgentFace
                  avatarIndex={undefined}
                  name={agent.subagentType}
                  color={configuredColor ? SUBAGENT_WORKFLOW_COLOR[configuredColor] : undefined}
                  // 停止和失败不能回退 undefined，否则头像会显示等待三点。
                  status={
                    result === "completed" ? "done" : result === "failed" ? "failed" : undefined
                  }
                  idle={result === "stopped"}
                  result={result}
                  className="size-4 min-h-4! min-w-4!"
                />
              }
              startedAt={agent.startedAt}
              endedAt={agent.endedAt}
              onOpen={
                parentSessionId && onOpenSubagentSession
                  ? () =>
                      onOpenSubagentSession({
                        parentSessionId,
                        rootSessionId: rootSessionId ?? parentSessionId,
                        childSessionId: agent.childSessionId,
                        subagentType: agent.subagentType,
                        title: agent.title,
                      })
                  : undefined
              }
            />
          );
        }
      }
    },
    [
      backgroundWorksById,
      intl,
      now,
      onCancelBackgroundWork,
      onOpenBackgroundBash,
      onOpenSubagentSession,
      onOpenWorkflowRun,
      onStopSubagent,
      parentSessionId,
      pendingSubagentStops,
      presentation,
      rootSessionId,
      timersPaused,
      workflowRunsById,
    ],
  );

  return (
    <div ref={setScrollElement} className="max-h-72 overflow-y-auto">
      {entries.length > ACTIVITY_LIST_VIRTUALIZE_THRESHOLD && scrollElement !== null ? (
        <VirtualizedActivityList
          entries={entries}
          renderEntry={renderEntry}
          scrollElement={scrollElement}
        />
      ) : (
        entries.map((entry) => (
          <ul key={entry.id} data-activity-id={entry.id}>
            {renderEntry(entry)}
          </ul>
        ))
      )}
    </div>
  );
});

function ConversationStatusPanelImpl(props: ConversationStatusPanelProps) {
  const { intl } = useWCodeIntl();
  const presentation = useToolPresentationCapabilities();
  const capsuleContext = useContext(StatusCapsuleContext);
  const setCapsuleOpen = capsuleContext?.setOpen;
  const isOfficeMode = useIsOfficeMode();
  const {
    goal: propGoal,
    plan: propPlan,
    backgroundWorks,
    runningSubagents,
    endedSubagents,
    activitySummaryDismissed,
    activityAvatarDismissed,
    parentSessionId,
    rootSessionId,
    onCancelBackgroundWork,
    onStopSubagent,
    pendingSubagentStops,
    onOpenBackgroundBash: propOnOpenBackgroundBash,
    onOpenWorkflowRun: propOnOpenWorkflowRun,
    onOpenSubagentSession: propOnOpenSubagentSession,
    onOpenSubagentDirectory: propOnOpenSubagentDirectory,
    onOpenWorkflowRunDirectory: propOnOpenWorkflowRunDirectory,
  } = props;
  // 子会话标签切换只隐藏 forceMount 内容，不会卸载；导航前关闭 Portal，避免失去锚点。
  const onOpenBackgroundBash = useMemo(
    () =>
      propOnOpenBackgroundBash
        ? (work: BackgroundWorkSummary) => {
            setCapsuleOpen?.(null);
            propOnOpenBackgroundBash(work);
          }
        : undefined,
    [propOnOpenBackgroundBash, setCapsuleOpen],
  );
  const onOpenWorkflowRun = useMemo(
    () =>
      propOnOpenWorkflowRun
        ? (target: ConversationStatusPanelWorkflowRunTarget) => {
            setCapsuleOpen?.(null);
            propOnOpenWorkflowRun(target);
          }
        : undefined,
    [propOnOpenWorkflowRun, setCapsuleOpen],
  );
  const onOpenSubagentSession = useMemo(
    () =>
      propOnOpenSubagentSession
        ? (request: OpenSubagentSideTabRequest) => {
            setCapsuleOpen?.(null);
            propOnOpenSubagentSession(request);
          }
        : undefined,
    [propOnOpenSubagentSession, setCapsuleOpen],
  );
  const onOpenSubagentDirectory = useMemo(
    () =>
      propOnOpenSubagentDirectory
        ? (request: OpenSubagentDirectorySideTabRequest) => {
            setCapsuleOpen?.(null);
            propOnOpenSubagentDirectory(request);
          }
        : undefined,
    [propOnOpenSubagentDirectory, setCapsuleOpen],
  );
  const onOpenWorkflowRunDirectory = useMemo(
    () =>
      propOnOpenWorkflowRunDirectory
        ? (request: OpenWorkflowRunDirectorySideTabRequest) => {
            setCapsuleOpen?.(null);
            propOnOpenWorkflowRunDirectory(request);
          }
        : undefined,
    [propOnOpenWorkflowRunDirectory, setCapsuleOpen],
  );
  const workflowRuns = props.workflowRuns ?? EMPTY_WORKFLOW_RUNS;
  const workflowRunsById = useMemo(
    () => getWorkflowRunsIndex(workflowRuns).byRunId,
    [workflowRuns],
  );
  const backgroundWorksById = useMemo(() => {
    const map = new Map<string, BackgroundWorkSummary>();
    for (const work of backgroundWorks ?? []) {
      map.set(work.workId, work);
    }
    return map;
  }, [backgroundWorks]);

  // actor.sessionId 是协议中的归属事实；没有关联的旧数据不猜测、不隐藏。
  const workflowChildren = useMemo(() => {
    const ids = new Set<string>();
    for (const run of workflowRuns) {
      for (const actor of run.actors) {
        if (actor.sessionId) ids.add(actor.sessionId);
      }
    }
    return ids;
  }, [workflowRuns]);

  const dismissedSets = useMemo(
    () => ({
      at: activitySummaryDismissed?.at ?? 0,
      subagentIds: new Set(activitySummaryDismissed?.subagentIds ?? []),
      workflowRunIds: new Set(activitySummaryDismissed?.workflowRunIds ?? []),
      workIds: new Set(activitySummaryDismissed?.workIds ?? []),
    }),
    [activitySummaryDismissed],
  );
  const avatarDismissedSets = useMemo(
    () => ({
      at: activityAvatarDismissed?.at ?? 0,
      subagentIds: new Set(activityAvatarDismissed?.subagentIds ?? []),
      workflowRunIds: new Set(activityAvatarDismissed?.workflowRunIds ?? []),
      workIds: new Set(activityAvatarDismissed?.workIds ?? []),
    }),
    [activityAvatarDismissed],
  );

  const model = useMemo(
    () =>
      buildConversationStatusPanelModel({
        isOfficeMode,
        goal: propGoal,
        plan: propPlan,
        backgroundWorks,
        workflowRuns,
        runningSubagents: (runningSubagents ?? EMPTY_RUNNING_SUBAGENTS).filter(
          (agent) => !workflowChildren.has(agent.childSessionId),
        ),
      }),
    [
      backgroundWorks,
      isOfficeMode,
      propGoal,
      propPlan,
      runningSubagents,
      workflowChildren,
      workflowRuns,
    ],
  );

  const endedAgents = useMemo(
    () =>
      (endedSubagents ?? []).filter(
        (agent) =>
          !workflowChildren.has(agent.childSessionId) &&
          (!dismissedSets.subagentIds.has(agent.childSessionId) ||
            (agent.endedAt ?? 0) > dismissedSets.at),
      ),
    [dismissedSets, endedSubagents, workflowChildren],
  );
  const { endedRuns, endedRunIds } = useMemo(() => {
    const list: WorkflowRunState[] = [];
    const ids = new Set<string>();
    for (const run of workflowRuns) {
      if (
        run.status !== "pending" &&
        run.status !== "running" &&
        !dismissedSets.workflowRunIds.has(run.runId)
      ) {
        list.push(run);
        ids.add(run.runId);
      }
    }
    return { endedRuns: list, endedRunIds: ids };
  }, [dismissedSets, workflowRuns]);
  const endedWorks = useMemo(
    () =>
      (backgroundWorks ?? []).filter(
        (work) =>
          work.kind === "bash" &&
          work.status !== "running" &&
          !avatarDismissedSets.workIds.has(work.workId),
      ),
    [avatarDismissedSets, backgroundWorks],
  );

  // 折叠态仅在存在活跃 Goal 时按秒刷新；活动列表的 1Hz 计时下沉到展开后的 ActivityPopoverList。
  const goalNow = useNowTicker(
    !props.timersPaused &&
      model.goal?.status === "active" &&
      model.goal.activeRunStartedAtMs != null,
  );
  const fileSummary = props.latestFileChanges?.fileChanges;
  const canShowChanges = !isOfficeMode && Boolean(fileSummary?.files && props.fileChangesContext);

  const runningActivityCount =
    model.runningBashWorks.length +
    model.runningWorkflowRuns.length +
    model.runningSubagentWorks.length;
  const endedActivityCount = endedWorks.length + endedRuns.length + endedAgents.length;

  // 旧实现用本轮结束明细统一挡住目录，导致新终端完成时上一轮历史入口消失。
  // 两类目录按各自已收起身份独立展示，与本轮结果共存；首次完成不提前显示目录。
  const hasSubagentDirectory = Boolean(
    activitySummaryDismissed?.subagentIds.length &&
    parentSessionId &&
    onOpenSubagentDirectory &&
    (props.endedSubagentCount ?? 0) > 0,
  );
  const hasWorkflowDirectory = Boolean(
    activitySummaryDismissed?.workflowRunIds.length &&
    parentSessionId &&
    onOpenWorkflowRunDirectory &&
    (props.endedWorkflowRunCount ?? 0) > 0,
  );
  const hasHistoryEntry = hasSubagentDirectory || hasWorkflowDirectory;
  // 数字和头像共用新活动边界；详情按输入收起，不能据此清掉空轮保留的数字。
  const { failedCount, stoppedCount, completedBashCount, previewCompletedCount } = useMemo(() => {
    const countedAgents = (endedSubagents ?? []).filter(
      (agent) =>
        !workflowChildren.has(agent.childSessionId) &&
        (!avatarDismissedSets.subagentIds.has(agent.childSessionId) ||
          (agent.endedAt ?? 0) > avatarDismissedSets.at),
    );
    const countedRuns = workflowRuns.filter(
      (run) => !avatarDismissedSets.workflowRunIds.has(run.runId),
    );
    const countedWorks = (backgroundWorks ?? []).filter(
      (work) => work.kind === "bash" && !avatarDismissedSets.workIds.has(work.workId),
    );
    const nextFailedCount =
      countedAgents.filter((agent) => agent.status === "failed").length +
      countedRuns.filter((run) => run.status === "errored").length +
      countedWorks.filter((work) => work.status === "failed").length;
    const nextStoppedCount =
      endedWorks.filter((work) => work.status === "cancelled").length +
      endedRuns.filter((run) => run.status === "stopped").length +
      endedAgents.filter((agent) => agent.status === "cancelled").length;
    const nextCompletedBashCount = countedWorks.filter(
      (work) => work.status === "resultPending",
    ).length;
    const nextPreviewCompletedCount =
      countedRuns.filter((run) => run.status === "completed").length +
      countedAgents.filter((agent) => agent.status === "success").length;
    return {
      failedCount: nextFailedCount,
      stoppedCount: nextStoppedCount,
      completedBashCount: nextCompletedBashCount,
      previewCompletedCount: nextPreviewCompletedCount,
    };
  }, [
    avatarDismissedSets,
    backgroundWorks,
    endedAgents,
    endedRuns,
    endedSubagents,
    endedWorks,
    workflowChildren,
    workflowRuns,
  ]);
  // null 只表示完整数量未知，不能抹掉已观察到的成功状态；undefined 兼容旧 CLI。
  const completedCount =
    props.completedActivityCount === null
      ? null
      : completedBashCount + (props.completedActivityCount ?? previewCompletedCount);
  const hasCompletedResult =
    (completedCount ?? 0) > 0 || completedBashCount + previewCompletedCount > 0;
  const finishedCount = completedCount === null ? null : completedCount + failedCount;
  const hasFinishedResult = hasCompletedResult || failedCount > 0;
  const activityResult: ActivityResult = failedCount
    ? "failed"
    : !hasCompletedResult && stoppedCount > 0
      ? "stopped"
      : "completed";
  // 原先只取最高优先级会遮住运行中的失败和停止；各组直接从同一投影派生，不另存计数。
  const activityStatuses: { status: ActivityResult | "running"; count: number | null }[] = [];
  if (runningActivityCount) {
    activityStatuses.push({ status: "running", count: runningActivityCount });
  }
  if (!runningActivityCount && hasFinishedResult) {
    activityStatuses.push({ status: "completed", count: finishedCount });
  }
  if (failedCount) activityStatuses.push({ status: "failed", count: failedCount });
  const primaryActivityStatus = activityStatuses[0];
  const activityLabel =
    primaryActivityStatus || endedActivityCount > 0
      ? `chat.capsule.activity.${runningActivityCount ? "running" : "finished"}`
      : "chat.capsule.activity.history";
  const compactActivity = activityStatuses.some(({ count }) => count !== null);
  const mainActivityCount = runningActivityCount || (hasFinishedResult ? finishedCount : null);
  const activityHint = [
    intl.formatMessage({ id: activityLabel }) +
      (mainActivityCount === null ? "" : ` ${mainActivityCount}`),
    ...(failedCount
      ? [`${intl.formatMessage({ id: "chat.capsule.activity.failed" })} ${failedCount}`]
      : []),
  ].join(" · ");
  const avatarResult: ActivityResult | undefined = runningActivityCount
    ? undefined
    : activityResult;
  const activeWaitingReason = useMemo(() => {
    let foundSlot = false;
    for (const run of workflowRuns) {
      const reason = workflowRunWaitingReason(run);
      if (reason === "backoff") return "backoff";
      if (reason === "slot") foundSlot = true;
    }
    return foundSlot ? "slot" : undefined;
  }, [workflowRuns]);

  // 单遍生成器 + selectTopActivityAvatars（AC-010）：
  // 集齐 3 个运行中头像立即早退，消除百并发下全量 Map 构建与两次 O(A log A) 排序。
  const activityAvatars = useMemo(() => {
    function* generateCandidates(): Generator<ActivityAvatarCandidate> {
      for (const run of workflowRuns) {
        if (avatarDismissedSets.workflowRunIds.has(run.runId)) continue;
        // 父 run 停止或失败不撤销 actor 已完成的事实；只补入本轮仍可见的结束 run。
        const includeRun =
          endedRunIds.has(run.runId) ||
          (runningActivityCount > 0
            ? run.status === "running" || run.status === "pending" || run.status === "completed"
            : avatarResult === "completed" && run.status === "completed");
        if (!includeRun) continue;
        const runActive = run.status === "running" || run.status === "pending";
        for (const actor of run.actors) {
          if (actor.status !== "completed" && !(runningActivityCount > 0 && runActive)) continue;
          yield {
            id: actor.sessionId || `${run.runId}:${actor.siteId}:${actor.ordinal}`,
            name: actor.name || actor.siteId,
            status:
              actor.status === "completed"
                ? "done"
                : actor.status === "running"
                  ? "running"
                  : undefined,
            result: actor.status === "completed" ? "completed" : undefined,
          };
        }
      }

      const avatarAgents = [
        ...model.runningSubagentWorks,
        ...(runningActivityCount > 0 || avatarResult === "completed"
          ? (endedSubagents ?? []).filter(
              (agent) =>
                agent.status === "success" &&
                !workflowChildren.has(agent.childSessionId) &&
                !avatarDismissedSets.subagentIds.has(agent.childSessionId),
            )
          : endedAgents.filter((agent) =>
              avatarResult === "failed" ? agent.status === "failed" : agent.status === "cancelled",
            )),
      ];
      for (const agent of avatarAgents) {
        // 消息区与运行详情已经读取配置色，胶囊和结束详情必须使用同一身份来源。
        const configuredColor = presentation.agentColor?.(agent.subagentType);
        const result: ActivityResult | undefined =
          agent.status === "success"
            ? "completed"
            : agent.status === "failed"
              ? "failed"
              : agent.status === "cancelled"
                ? "stopped"
                : undefined;
        yield {
          id: agent.childSessionId,
          name: agent.subagentType,
          status:
            result === undefined
              ? agent.status === "running"
                ? "running"
                : undefined
              : result === "completed"
                ? "done"
                : result === "failed"
                  ? "failed"
                  : undefined,
          result,
          ...(configuredColor ? { color: SUBAGENT_WORKFLOW_COLOR[configuredColor] } : {}),
        };
      }
    }

    return selectTopActivityAvatars(generateCandidates(), 3);
  }, [
    avatarDismissedSets,
    avatarResult,
    endedAgents,
    endedRunIds,
    endedSubagents,
    model.runningSubagentWorks,
    presentation,
    runningActivityCount,
    workflowChildren,
    workflowRuns,
  ]);

  const goal = model.goal;
  const goalSeconds = goal ? getConversationGoalElapsedSeconds(goal, goalNow) : 0;
  const goalDuration = formatDurationUnits(goalSeconds, intl.formatMessage);
  const goalStatus =
    goal && goal.status !== "active"
      ? intl.formatMessage({ id: `chat.capsule.goal.${goal.status}` })
      : "";
  const todoStatus = model.plan?.items.some((item) => item.status === "inProgress")
    ? "running"
    : model.plan && model.plan.completedCount === model.plan.totalCount
      ? "completed"
      : "pending";
  return (
    <>
      {goal ? (
        <StatusCapsule
          id="goal"
          icon={
            goal.status === "verified" ? (
              <CircleCheckBigIcon className="size-4 text-success" />
            ) : (
              <GoalIcon className="size-4" />
            )
          }
          label={goal.summaryTitle || goal.objective}
          secondary={
            goal.status !== "verified"
              ? goal.status === "active"
                ? goalDuration
                : goalStatus
              : undefined
          }
        >
          <GoalStatusSection
            model={model}
            onPauseGoal={props.onPauseGoal}
            onResumeGoal={props.onResumeGoal}
          />
        </StatusCapsule>
      ) : null}
      {model.plan?.totalCount ? (
        <StatusCapsule
          id="todo"
          icon={
            model.plan.completedCount === model.plan.totalCount ? (
              <CheckCircle2Icon className="size-4 text-success" />
            ) : (
              <ListChecksIcon className="size-4" />
            )
          }
          label={intl.formatMessage({ id: "chat.capsule.todo." + todoStatus })}
          secondary={`${model.plan.completedCount}/${model.plan.totalCount}`}
        >
          <PlanStatusSection model={model} />
        </StatusCapsule>
      ) : null}
      {canShowChanges && props.latestFileChanges && props.fileChangesContext ? (
        <ChangesStatusCapsule
          key={JSON.stringify([
            props.fileChangesContext.workspacePath,
            props.fileChangesContext.workspaceIdentity,
            props.fileChangesContext.workspaceRemoteSessionId,
            props.fileChangesContext.sessionId,
          ])}
          worktreeRoot={props.worktreeRoot}
          header={props.latestFileChanges}
          context={props.fileChangesContext}
        />
      ) : null}
      {runningActivityCount > 0 ||
      endedActivityCount > 0 ||
      hasFinishedResult ||
      hasHistoryEntry ? (
        <StatusCapsule
          id="activity"
          // 计数与实际渲染共用去重模型；已结束摘要不计入运行数。
          dataAttributes={{
            "data-background-bash-count": model.runningBashWorks.length,
            "data-background-workflow-count": model.runningWorkflowRuns.length,
            "data-background-subagent-count": model.runningSubagentWorks.length,
            "data-background-total-count": runningActivityCount,
            ...(activeWaitingReason === undefined
              ? {}
              : { "data-workflow-waiting-reason": activeWaitingReason }),
          }}
          icon={
            <span className="relative flex">
              {activityAvatars.length ? (
                <span className="isolate flex -space-x-1.5" aria-hidden="true">
                  {activityAvatars.map(([id, avatar], index) => (
                    // 徽标画在头像左下角；后一个头像整体置顶，保持自身徽标不被前一个头像挡住。
                    <span
                      key={id}
                      className="relative size-4 shrink-0"
                      style={{ zIndex: index + 1 }}
                    >
                      <WorkflowAgentFace
                        avatarIndex={undefined}
                        name={avatar.name}
                        color={avatar.color}
                        status={avatar.status}
                        // 失败统一由摘要 CircleAlert 提示，左侧不再叠加失败红点。
                        result={avatar.result === "completed" ? avatar.result : undefined}
                        idle={avatar.result === "stopped"}
                        motionPaused={Boolean(avatar.result)}
                        outlineColor="var(--color-input)"
                        className="relative size-4 min-h-4! min-w-4!"
                      />
                    </span>
                  ))}
                </span>
              ) : (
                <MonitorActivityIcon className="size-4" aria-hidden="true" />
              )}
              {!activityAvatars.length &&
              !runningActivityCount &&
              endedActivityCount > 0 &&
              activityResult === "completed" ? (
                <svg
                  aria-hidden
                  className="pointer-events-none absolute bottom-0 left-0 size-4 overflow-visible"
                  viewBox="0 0 20 20"
                >
                  <AgentResultBadge result={activityResult} />
                </svg>
              ) : null}
            </span>
          }
          keepLabel
          hint={activityHint}
          label={intl.formatMessage({ id: activityLabel })}
          secondary={
            compactActivity ? (
              <span>
                {activityStatuses
                  .filter(({ count }) => count !== null)
                  .map(({ status, count }, index) => {
                    return (
                      <span
                        key={status}
                        data-activity-summary-state={status}
                        aria-hidden="true"
                        className="whitespace-nowrap"
                      >
                        {index > 0 ? <span className="text-ui-base"> </span> : null}
                        {status === "failed" ? (
                          <>
                            {/* 分隔点和数量不能继承失败文字的错误色。 */}
                            <span className="text-foreground-subtlest">·</span>
                            <span className="text-ui-base"> </span>
                            <CircleAlertIcon
                              className="inline-block size-3 align-[-0.125em] text-destructive"
                              aria-hidden="true"
                            />
                            <span className="text-ui-base"> </span>
                            <span className="text-foreground-subtle">{count}</span>
                          </>
                        ) : count !== null ? (
                          <span className="text-foreground-subtle">{count}</span>
                        ) : null}
                      </span>
                    );
                  })}
              </span>
            ) : undefined
          }
        >
          <ActivityPopoverList
            backgroundWorksById={backgroundWorksById}
            endedAgents={endedAgents}
            endedRuns={endedRuns}
            endedWorks={endedWorks}
            onCancelBackgroundWork={onCancelBackgroundWork}
            onOpenBackgroundBash={onOpenBackgroundBash}
            onOpenSubagentSession={onOpenSubagentSession}
            onOpenWorkflowRun={onOpenWorkflowRun}
            onStopSubagent={onStopSubagent}
            parentSessionId={parentSessionId}
            pendingSubagentStops={pendingSubagentStops}
            rootSessionId={rootSessionId}
            runningBashWorks={model.runningBashWorks}
            runningSubagentWorks={model.runningSubagentWorks}
            runningWorkflowRuns={model.runningWorkflowRuns}
            timersPaused={props.timersPaused}
            workflowRunsById={workflowRunsById}
          />
          {hasHistoryEntry ? (
            <>
              <EndedDirectoryRow
                count={hasSubagentDirectory ? (props.endedSubagentCount ?? 0) : 0}
                icon={<SubagentCollectionIcon className="size-4 min-h-4! min-w-4!" />}
                label={intl.formatMessage({ id: "sidePane.subagentDirectory" })}
                testId="activity-subagent-directory"
                separated={runningActivityCount + endedActivityCount > 0}
                onOpen={
                  parentSessionId && onOpenSubagentDirectory
                    ? () =>
                        onOpenSubagentDirectory?.({
                          parentSessionId,
                          rootSessionId: rootSessionId ?? parentSessionId,
                        })
                    : undefined
                }
              />
              <EndedDirectoryRow
                count={hasWorkflowDirectory ? (props.endedWorkflowRunCount ?? 0) : 0}
                icon={<WorkflowIcon className="size-4 shrink-0 text-foreground-subtle" />}
                label={intl.formatMessage({ id: "sidePane.workflowDirectory" })}
                testId="activity-workflow-directory"
                separated={runningActivityCount + endedActivityCount > 0 && !hasSubagentDirectory}
                onOpen={
                  parentSessionId && onOpenWorkflowRunDirectory
                    ? () => onOpenWorkflowRunDirectory?.({ parentSessionId })
                    : undefined
                }
              />
            </>
          ) : null}
        </StatusCapsule>
      ) : null}
    </>
  );
}

export const ConversationStatusPanel = memo(ConversationStatusPanelImpl);

// 对话框由身份隔离的胶囊宿主持有，不能放在随关闭卸载的 PopoverContent 中。
function ChangesStatusCapsule({
  worktreeRoot,
  header,
  context,
}: {
  worktreeRoot?: string;
  header: NonNullable<ConversationSnapshot["latestFileChanges"]>;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useWCodeIntl();
  const capsuleContext = useContext(StatusCapsuleContext);
  const fileSummary = header.fileChanges;
  const services = useWorkspaceServices(
    context.workspacePath,
    context.workspaceRemoteSessionId,
    context.workspaceIdentity,
  );
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState<{ summary: GitRepositorySummary; sequence: number } | null>(
    null,
  );
  const sequence = useRef(0);
  const refresh = () => setRevision((value) => value + 1);
  const openReview = context.onOpenCodeViewer
    ? (source: Parameters<NonNullable<ConversationRowRenderContext["onOpenCodeViewer"]>>[0]) => {
        capsuleContext?.setOpen(null);
        context.onOpenCodeViewer?.(source);
      }
    : undefined;
  return (
    <ServiceProvider services={services}>
      <StatusCapsule
        id="git"
        icon={<FileDiffIcon className="size-4" />}
        // 本地国际化只做参数替换，不解析 ICU；单文件须显式选择单数键。
        label={intl.formatMessage(
          { id: fileSummary?.files === 1 ? "chat.capsule.files.one" : "chat.capsule.files" },
          { count: fileSummary?.files ?? 0 },
        )}
        secondary={
          fileSummary?.discontinuous ? (
            intl.formatMessage({ id: "chat.changeSummary.separateEdits" })
          ) : (
            <>
              <span className="text-diff-added">+{fileSummary?.additions ?? 0}</span>
              <span className="text-diff-removed">−{fileSummary?.deletions ?? 0}</span>
            </>
          )
        }
      >
        <ChangesGitRepositories
          worktreeRoot={worktreeRoot}
          context={context}
          revision={revision}
          onRefresh={refresh}
          onOpenReview={openReview}
          onOpenGitAction={(summary) => {
            setAction({ summary, sequence: ++sequence.current });
            capsuleContext?.setOpen(null);
          }}
        >
          <ConversationFileSummaryPanel
            variant="capsule"
            header={header}
            context={{
              ...context,
              onOpenCodeViewer: openReview,
            }}
          />
        </ChangesGitRepositories>
      </StatusCapsule>
      {action ? (
        <WorkspaceGitActionDialog
          key={action.sequence}
          summary={action.summary}
          revision={revision}
          onRefresh={refresh}
          workspaceIdentity={context.workspaceIdentity}
        />
      ) : null}
    </ServiceProvider>
  );
}

function ChangesGitRepositories({
  worktreeRoot,
  context,
  revision,
  onRefresh,
  onOpenReview,
  onOpenGitAction,
  children,
}: {
  worktreeRoot?: string;
  context: ConversationRowRenderContext;
  revision: number;
  onRefresh: () => void;
  onOpenReview: ConversationRowRenderContext["onOpenCodeViewer"];
  onOpenGitAction: (summary: GitRepositorySummary) => void;
  children: ReactNode;
}) {
  const { intl } = useWCodeIntl();
  const [selection, setSelection] = useState<{ path: string; inline: boolean } | null>(null);
  const corridor = useRef<RepositoryHoverCorridor | null>(null);
  const navigation = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const restorePath = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (selection?.inline) back.current?.focus();
    else if (restorePath.current) {
      const path = restorePath.current;
      restorePath.current = null;
      Array.from(
        navigation.current?.querySelectorAll<HTMLButtonElement>(
          '[data-testid="status-git-repository-trigger"]',
        ) ?? [],
      )
        .find((row) => row.title === path)
        ?.focus();
    }
  }, [selection]);
  const directories = useWorkspaceGitDirectories({
    workspacePath: context.workspacePath,
    workspaceIdentity: context.workspaceIdentity,
    remoteSessionId: context.workspaceRemoteSessionId,
    taskId: context.sessionId ?? null,
    revision,
    repositoriesOnly: true,
  });
  const group = (path: string) => (
    <WorkspaceGitDirectoryGroup
      worktreeId={getDirectoryWorktreeId(path, worktreeRoot)}
      path={path}
      variant="capsule"
      workspaceIdentity={context.workspaceIdentity}
      remoteSessionId={context.workspaceRemoteSessionId}
      revision={revision}
      onRefresh={onRefresh}
      onOpenReview={onOpenReview}
      onOpenGitAction={onOpenGitAction}
    />
  );
  return (
    <div ref={navigation}>
      {selection?.inline ? (
        <div data-testid="status-git-repository-inline">
          <Button
            ref={back}
            data-testid="status-git-repository-back"
            variant="ghost"
            className="h-8 w-full justify-start gap-2 rounded-md border-0 px-2 text-ui-base"
            onClick={() => {
              restorePath.current = selection.path;
              corridor.current = null;
              setSelection(null);
            }}
          >
            <ChevronLeftIcon className="size-4 text-foreground-subtle" />
            {intl.formatMessage({ id: "common.back" })}
          </Button>
          {group(selection.path)}
        </div>
      ) : (
        <>
          {children}
          {!directories ? (
            <div className="px-2 py-2 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "common.loading" })}
            </div>
          ) : directories.error ? (
            <div role="alert" className="px-2 py-2 text-ui-sm text-destructive">
              {intl.formatMessage({ id: "git.error.title" })}
            </div>
          ) : directories.paths.length || directories.failures?.length ? (
            <div
              data-testid="status-git-repositories"
              className="mt-2 border-t border-border/50 pt-2"
            >
              {directories.failures?.map(({ path }) => (
                <div
                  key={path}
                  role="alert"
                  className="break-all px-2 py-2 text-ui-sm text-destructive"
                >
                  {path}: {intl.formatMessage({ id: "git.error.title" })}
                </div>
              ))}
              {directories.paths.map((path) =>
                directories.paths.length === 1 ? (
                  <div key={path}>{group(path)}</div>
                ) : (
                  <ChangesGitRepositoryMenu
                    key={path}
                    path={path}
                    worktreeId={getDirectoryWorktreeId(path, worktreeRoot)}
                    open={selection?.path === path}
                    corridor={corridor}
                    otherOpen={selection !== null && selection.path !== path}
                    onInlineOpen={() => {
                      corridor.current = null;
                      setSelection({ path, inline: true });
                    }}
                    onOpenChange={(next) =>
                      setSelection((current) =>
                        next ? { path, inline: false } : current?.path === path ? null : current,
                      )
                    }
                  >
                    {group(path)}
                  </ChangesGitRepositoryMenu>
                ),
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

// 以父面板外沿计算侧边空间；空间不足返回原位导航，不把二级菜单放到其他仓库的上方。
function repositoryMenuPlacement(
  row: HTMLElement | null,
): { side: "left" | "right"; offset: number } | null {
  const parent = row?.closest('[data-status-capsule-content="git"]');
  if (!row || !parent) return null;
  const rect = row.getBoundingClientRect(),
    panel = parent.getBoundingClientRect();
  const required = 18 * parseFloat(getComputedStyle(document.documentElement).fontSize) + 4 + 12;
  if (document.documentElement.clientWidth - panel.right >= required)
    return { side: "right", offset: panel.right - rect.right + 4 };
  if (panel.left >= required) return { side: "left", offset: rect.left - panel.left + 4 };
  return null;
}

type RepositoryHoverCorridor = {
  path: string;
  contains: (x: number, y: number) => boolean;
};

// 鼠标斜向穿过相邻仓库行会误切换；仅在离开点到菜单近侧边缘的三角形内保留原仓库。
function repositoryHoverCorridor(
  path: string,
  x: number,
  y: number,
  menu: HTMLElement,
): RepositoryHoverCorridor {
  const rect = menu.getBoundingClientRect();
  const side = menu.dataset.side;
  type Point = [number, number];
  const a: Point = [x, y];
  const edge = side === "left" ? rect.right : rect.left;
  const b: Point = [edge, rect.top - 4];
  const c: Point = [edge, rect.bottom + 4];
  const cross = (p: Point, q: Point, r: Point) =>
    (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  return {
    path,
    contains: (px, py) => {
      if (Math.abs(cross(a, b, c)) < 1) return false;
      const point: Point = [px, py];
      const signs = [cross(point, a, b), cross(point, b, c), cross(point, c, a)];
      return !(signs.some((value) => value < 0) && signs.some((value) => value > 0));
    },
  };
}

// 同一仓库行和 Portal 子树共享鼠标边界；不使用超时协调菜单关闭。
// 嵌套 Popover 继续由 Radix 管理焦点与 Escape 顺序。
function ChangesGitRepositoryMenu({
  worktreeId,
  path,
  children,
  open,
  onOpenChange,
  onInlineOpen,
  corridor,
  otherOpen,
}: {
  path: string;
  worktreeId?: string;
  children: ReactNode;
  corridor: RefObject<RepositoryHoverCorridor | null>;
  otherOpen: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInlineOpen: () => void;
}) {
  const DirectoryIcon = worktreeId ? FolderGit2 : FolderIcon;
  const pinned = useRef(false);
  const pointer = useRef({ x: 0, y: 0 });
  const content = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ side: "left" | "right"; offset: number }>({
    side: "right",
    offset: 13,
  });
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const next = repositoryMenuPlacement(trigger.current);
      if (next) setPlacement(next);
      else onInlineOpen();
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, onInlineOpen]);
  useEffect(() => {
    if (!open) {
      if (corridor.current?.path === path) corridor.current = null;
      return;
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || pinned.current) return;
      const target = event.target;
      if (
        target instanceof Node &&
        (trigger.current?.contains(target) || content.current?.contains(target))
      ) {
        if (corridor.current?.path === path) corridor.current = null;
        return;
      }
      if (
        corridor.current?.path === path &&
        corridor.current.contains(event.clientX, event.clientY)
      )
        return;
      onOpenChange(false);
    };
    document.addEventListener("pointermove", move);
    return () => document.removeEventListener("pointermove", move);
  }, [open, path, corridor, onOpenChange]);
  // 进入相邻行时可能仍在旧菜单的路径保护区；继续移动离开保护区后必须重新判断，
  // 否则 pointerenter 已消费，往返切换会留下高亮行但没有菜单。
  const hoverRepository = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || open) return;
    const next = repositoryMenuPlacement(trigger.current);
    if (!next) return;
    setPlacement(next);
    if (
      corridor.current &&
      corridor.current.path !== path &&
      corridor.current.contains(event.clientX, event.clientY)
    )
      return;
    corridor.current = null;
    pointer.current = { x: event.clientX, y: event.clientY };
    pinned.current = false;
    onOpenChange(true);
  };
  return (
    <div onPointerEnter={hoverRepository} onPointerMove={hoverRepository}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) {
            const target = repositoryMenuPlacement(trigger.current);
            if (!target) {
              onInlineOpen();
              return;
            }
            setPlacement(target);
            pinned.current = true;
          }
          onOpenChange(next);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse" && open && !pinned.current && content.current) {
                const direction = content.current.dataset.side;
                const dx = event.clientX - pointer.current.x;
                // 垂直移向下一仓库时不能应用右侧菜单的路径保护，否则正常切换也会被阻止。
                const towardMenu = direction === "right" ? dx > 0 : dx < 0;
                corridor.current = towardMenu
                  ? repositoryHoverCorridor(path, event.clientX, event.clientY, content.current)
                  : null;
              }
            }}
            onPointerMove={(event) => {
              pointer.current = { x: event.clientX, y: event.clientY };
            }}
            ref={trigger}
            onClick={(event) => {
              // hover 已打开时，第一次点击应固定菜单，而不是被 Popover 的 toggle 立即关闭。
              if (open && !pinned.current) {
                event.preventDefault();
                pinned.current = true;
              }
            }}
            data-testid="status-git-repository-trigger"
            title={path}
            variant="ghost"
            className="h-8 w-full justify-start gap-2 rounded-md border-0 px-2 text-ui-base"
          >
            <DirectoryIcon className="size-4 shrink-0 text-foreground-subtle" />
            <span className="min-w-0 flex-1 truncate text-left">Git · {getPathLeaf(path)}</span>
            <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle" />
          </Button>
        </PopoverTrigger>
        {open ? (
          <PopoverContent
            ref={content}
            data-testid="status-git-repository-menu"
            side={placement.side}
            sideOffset={placement.offset}
            onOpenAutoFocus={(event) => {
              if (!pinned.current) event.preventDefault();
            }}
            onCloseAutoFocus={(event) => {
              // 切换仓库时旧菜单恢复焦点会关闭新菜单；只在没有后继菜单时恢复。
              if (!pinned.current || otherOpen) event.preventDefault();
            }}
            onPointerDownCapture={() => {
              pinned.current = true;
            }}
            align="start"
            collisionPadding={12}
            className="data-open:animate-none data-closed:animate-none w-72 max-w-[calc(100vw-1.5rem)] max-h-[min(60dvh,var(--radix-popover-content-available-height))] overflow-y-auto gap-0 rounded-lg p-2"
          >
            {children}
          </PopoverContent>
        ) : null}
      </Popover>
    </div>
  );
}
