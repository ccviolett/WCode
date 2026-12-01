// ============================================================
// 界留下的痕迹：被拒实例的计数器、整键的条目预算、以及读面唯一的步数读法
// ============================================================
// 住在归约主文件之外，与 workflow-runs-concurrency.ts / -phases.ts / -started.ts 同一个理由
// （主文件的 max-lines 门），也同一条纪律：纯函数、无时钟、无 I/O。
//
// 这三件事是同一件事的三面。触界的语义是**拒新**（已有条目照常更新），所以一个宽到撞界的 run
// 里总有些实例永远不在表上：
//   - 计数器让它们**可数**——`truncated` 只说得出「有东西没进来」，说不出多少；
//   - 条目预算让整个状态键**有界**——单条 run 的界乘以 maxRuns 离快照上限太近；
//   - workflowRunStepCounts 是唯一允许的步数读法——表内 + 表外，读面三处（run 卡、时间线摘要、
//     TUI 镜像）曾经各数各的，于是同一条 run 在三个地方显示三个步数。

import { canonicalWorkflowRun } from "./workflow-runs-delta.js";
import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunState,
  type WorkflowRunUsage,
} from "./workflow-runs.js";

/** 活跃 run 判定：`pending` 与 `running` 均为非终态，受状态感知淘汰保护。 */
export function isWorkflowRunActive(run: Pick<WorkflowRunState, "status">): boolean {
  return run.status === "pending" || run.status === "running";
}

/** 一条被拒实例的事件对两个计数器的影响。 */
export interface UnlistedInstanceEvent {
  /** 这条实例没能进表（upsert 因触界拒了它），而不是「表里已有、原地更新」。 */
  rejected: boolean;
  /** 本条事件抬过了该 run 的水位。false = 重传/迟到，计数器一个都不动。 */
  advancesWaterMark: boolean;
  eventType: string;
  /** `node-settled` 的 `cached` 标记：缓存命中的结算没有 queued，它自己就是出生事件。 */
  cached: boolean;
}

/**
 * 把一条**被拒**实例的事件记进 usage 的两个计数器。
 *
 * 出生事件有两条（与归约主文件里 phaseName / node-progress 的判定逐字同一条）：`node-queued`，
 * 以及 replay 命中时直接发的 `node-settled { cached: true }`。中间相位一条都不计——它们描述的是
 * 同一个实例在动，不是又多了一个实例。
 *
 * 为什么 `nodesUnlistedSettled` 不需要夹到 `nodesUnlisted` 以下：引擎在**一世之内**对同一实例
 * 最多发一条 `node-queued`（repair / nudge 不重新入队，也没有退避重试），最多发一条
 * `node-settled`（scheduler 的 settled 闩），而缓存命中的结算自带出生。所以「结算数 ≤ 出生数」
 * 是结构性的。真要是哪天不成立了，那是引擎或 `run-started` 清零出了问题——夹一下只会把它藏起来。
 */
export function countUnlistedInstance(
  usage: WorkflowRunUsage,
  event: UnlistedInstanceEvent,
): WorkflowRunUsage {
  if (!event.rejected || !event.advancesWaterMark) return usage;
  const settled = event.eventType === "node-settled";
  const born = event.eventType === "node-queued" || (settled && event.cached);
  if (!born && !settled) return usage;
  const nodesUnlisted = (usage.nodesUnlisted ?? 0) + (born ? 1 : 0);
  const nodesUnlistedSettled = (usage.nodesUnlistedSettled ?? 0) + (settled ? 1 : 0);
  return {
    ...usage,
    // 零时整个键缺席（与 reports / pendingQuestions 同规）：没撞过界的 run 一个新键都不多。
    ...(nodesUnlisted > 0 ? { nodesUnlisted } : {}),
    ...(nodesUnlistedSettled > 0 ? { nodesUnlistedSettled } : {}),
  };
}

/**
 * 一条**表外**实例回到了节点表（workflow-runs-eviction.ts 的 activation：它被派活了，于是
 * 连人带活重新入座）：`nodesUnlisted` 减一。
 *
 * 夹零而不是让它变负：这个计数器是**加出来**的，没有可去重的身份，而回表的实例理论上总该
 * 先被计过一次（被拒的出生，或被淘汰的那一刻）。夹一下只会少算一条，不夹会在协议线上发出
 * 一个负数，而读面把它直接加进步数总和。归零即整个键缺席（与 {@link countUnlistedInstance}
 * 同规），所以这里要显式摘键而不是写一个 0。
 */
export function discountUnlistedInstance(usage: WorkflowRunUsage): WorkflowRunUsage {
  const current = usage.nodesUnlisted ?? 0;
  if (current === 0) return usage;
  const { nodesUnlisted: _returned, nodesUnlistedSettled: settled, ...head } = usage;
  return {
    ...head,
    ...(current > 1 ? { nodesUnlisted: current - 1 } : {}),
    ...(settled === undefined ? {} : { nodesUnlistedSettled: settled }),
  };
}

/**
 * 状态感知的 run 条数上限收口（Spec 001 / AC-001）：
 *
 * Bugfix 根因：旧实现直接 `runs.slice(runs.length - maxRuns)`，在「1 个长 run + 后续 >8 个短终态 run」
 * 或单会话 >8 个并发 run 时会盲目驱逐仍在运行的 run，随后新到达的进度事件把被驱逐 run 重新复活成
 * `status: "pending"` 空壳，导致详情页显示「待启动」且已完成的子代理状态被擦除。
 *
 * 修复依据：
 *   1. 活跃 run（`pending` / `running`）与终态 run 分池计数，保持插入序 FIFO；
 *   2. 终态数超出 `maxTerminalRuns` 时，仅淘汰最旧的终态 run（不淘汰 `eventRunId`），绝不动活跃 run；
 *   3. 仅当活跃数本身超出 `maxActiveRuns`（128）时，才按 FIFO 淘汰最旧的活跃 run（不淘汰 `eventRunId`）。
 */
export function boundWorkflowRunsByStatus(
  runs: WorkflowRunState[],
  eventRunId: string,
  limits: {
    readonly maxActiveRuns: number;
    readonly maxTerminalRuns: number;
  } = WORKFLOW_RUNS_LIMITS,
): WorkflowRunState[] {
  let activeCount = 0;
  let terminalCount = 0;
  for (const run of runs) {
    if (isWorkflowRunActive(run)) activeCount += 1;
    else terminalCount += 1;
  }
  if (terminalCount <= limits.maxTerminalRuns && activeCount <= limits.maxActiveRuns) {
    return runs;
  }

  let terminalOverflow = Math.max(0, terminalCount - limits.maxTerminalRuns);
  let activeOverflow = Math.max(0, activeCount - limits.maxActiveRuns);
  const kept: WorkflowRunState[] = [];
  for (const run of runs) {
    if (run.runId === eventRunId) {
      kept.push(run);
      continue;
    }
    if (isWorkflowRunActive(run)) {
      if (activeOverflow > 0) {
        activeOverflow -= 1;
        continue;
      }
    } else if (terminalOverflow > 0) {
      terminalOverflow -= 1;
      continue;
    }
    kept.push(run);
  }
  return kept;
}

function canCompactTerminalRun(run: WorkflowRunState): boolean {
  return run.actors.length > 0 || run.nodes.length > 0 || run.reports !== undefined;
}

/**
 * 将终态 run 压成轻量化摘要（Spec 001 / AC-002）：
 * 清空占体积的大表 `actors` / `nodes` / `reports` 并置 `truncated: true`，同时把被清掉的节点计数
 * 折叠回 `usage.nodesUnlisted` / `usage.nodesUnlistedSettled`，保住 `workflowRunStepCounts` 与
 * `status` / `usage` / `artifacts` / `phaseNames` / `lastEventSequence` 等摘要信息。
 * 出口走 `canonicalWorkflowRun` 以保持键级增量 diff/apply 的逐字节规范键序不变量。
 */
function compactTerminalRun(run: WorkflowRunState): WorkflowRunState {
  const droppedNodes = run.nodes.length;
  let droppedSettled = 0;
  for (const node of run.nodes) {
    if (node.phase === "settled") droppedSettled += 1;
  }
  const nodesUnlisted = (run.usage.nodesUnlisted ?? 0) + droppedNodes;
  const nodesUnlistedSettled = (run.usage.nodesUnlistedSettled ?? 0) + droppedSettled;
  const usage: WorkflowRunUsage =
    droppedNodes > 0
      ? {
          spentTokens: run.usage.spentTokens,
          nodesUsed: run.usage.nodesUsed,
          ...(nodesUnlisted > 0 ? { nodesUnlisted } : {}),
          ...(nodesUnlistedSettled > 0 ? { nodesUnlistedSettled } : {}),
        }
      : run.usage;
  const { reports: _droppedReports, ...rest } = run;
  return canonicalWorkflowRun({
    ...rest,
    usage,
    actors: [],
    nodes: [],
    truncated: true,
  });
}

/**
 * 整键的条目预算（{@link WORKFLOW_RUNS_LIMITS.maxTotalEntries}）：
 * 超预算时按两阶段收口，且全程绝不动在跑的 run（`pending` / `running`）与事件所属的 `eventRunId`：
 *   1. 先对最旧的终态 run 做摘要化裁剪（清空 `actors` / `nodes` / `reports` 并置 `truncated: true`，
 *      保留 `status` / `usage` / `artifacts` / `phaseNames` / `lastEventSequence`），
 *      其增量通过 `workflowRun.updated`（`removedActors` / `removedNodes` / `cleared`）与下游逐字节对齐；
 *   2. 若全部可摘要终态 run 裁剪后仍超预算（高并发活跃 run 本身已超预算），再按 FIFO 淘汰最旧的
 *      终态 run，进一步释放摘要字段字节以守住 16 MiB 快照红线。
 *
 * 纯且确定：只看 `runs` 的顺序（最旧在前）与各自的 status，所以冷回放逐条重放会得到同一个集合。
 * 预算之内时返回**同一个数组**，让未改动 run 的引用与增量的快路径都留着。
 */
export function evictForEntryBudget(
  runs: WorkflowRunState[],
  eventRunId: string,
  maxTotalEntries: number = WORKFLOW_RUNS_LIMITS.maxTotalEntries,
): WorkflowRunState[] {
  let total = 0;
  for (const run of runs) total += run.nodes.length + run.actors.length;
  if (total <= maxTotalEntries) return runs;

  let remaining = runs;
  let copied = false;
  for (let index = 0; index < remaining.length && total > maxTotalEntries; index += 1) {
    const run = remaining[index]!;
    if (run.runId === eventRunId || isWorkflowRunActive(run) || !canCompactTerminalRun(run)) {
      continue;
    }
    if (!copied) {
      remaining = [...remaining];
      copied = true;
    }
    total -= run.nodes.length + run.actors.length;
    remaining[index] = compactTerminalRun(run);
  }

  while (total > maxTotalEntries) {
    const index = remaining.findIndex(
      (run) => run.runId !== eventRunId && !isWorkflowRunActive(run),
    );
    // 一条都淘汰不动（全在跑，或只剩事件自己那条）：超预算也照留。诚实地超一点，
    // 好过为了守住一个数字把一条活着的 run 从面板上抹掉。
    if (index < 0) break;
    total -= remaining[index]!.nodes.length + remaining[index]!.actors.length;
    remaining = [...remaining.slice(0, index), ...remaining.slice(index + 1)];
  }
  return remaining;
}

/**
 * 一条 run 走了多少步、结算了多少步——**表内 + 表外**。
 *
 * 读面（run 卡、时间线摘要、TUI 镜像）必须都走这一个函数：它们此前各自数 `nodes`，于是同一条
 * 撞过界的 run 在三个地方显示三个数字，而且三个都比真实步数小。
 */
export function workflowRunStepCounts(run: WorkflowRunState): { total: number; settled: number } {
  let settledInList = 0;
  for (const node of run.nodes) if (node.phase === "settled") settledInList += 1;
  return {
    total: run.nodes.length + (run.usage.nodesUnlisted ?? 0),
    settled: settledInList + (run.usage.nodesUnlistedSettled ?? 0),
  };
}
