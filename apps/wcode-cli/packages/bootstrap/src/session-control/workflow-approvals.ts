import type {
  WCodeProtocolAgentServerContext,
  WCodeProtocolSessionRecord,
} from "../wcode-protocol/server-types.js";

function scope(record: WCodeProtocolSessionRecord) {
  const { workspaceIdentity, workspacePath } = record.workspace;
  return workspaceIdentity?.trim() || workspacePath;
}

// 标题可能来自用户输入。压成一行，避免换行或方向控制符伪造审批条目。
function line(value: string) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim();
}

function reviewText(
  context: WCodeProtocolAgentServerContext,
  sourceId: string,
  path: string,
  remote: string | undefined,
  requests: string[],
) {
  const counts = new Map<string, number>();
  for (const id of requests) counts.set(id, (counts.get(id) ?? 0) + 1);
  const ids = [sourceId, ...counts.keys()];
  const short = ids.map((id) => id.replace(/^sess_/, ""));
  const labels = ids.map((id, index) => {
    const key = short[index]!;
    let size = 8;
    while (
      size < key.length &&
      short.some((other, i) => i !== index && other.startsWith(key.slice(0, size)))
    )
      size++;
    const suffix = short.indexOf(key) !== short.lastIndexOf(key) ? id : key.slice(0, size);
    const title = line(context.v4Gateway?.getLiveSessionTitle(id) ?? "");
    const chars = Array.from(title);
    const label = chars.length > 48 ? chars.slice(0, 47).join("") + "…" : title;
    return (label && label !== id ? label : "未命名会话") + "（" + suffix + "）";
  });
  const folder = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  return [
    `是否允许以下 ${counts.size} 个会话运行工作流？`,
    `本次批准 ${requests.length} 项请求，所列会话后续创建工作流无需再次确认。`,
    "WCode 重启或会话运行时被回收后，临时授权失效。",
    "",
    "申请来源：" + labels[0],
    "工作区：" + line(folder) + (remote ? "（远端 " + line(remote) + "）" : ""),
    "",
    ...[...counts.values()].map(
      (count, i) => `${i + 1}. ${labels[i + 1]}${count > 1 ? " · " + count + " 项请求" : ""}`,
    ),
  ].join("\n");
}

// 只捕获本次审批可见的登记。等待期间同 ID 的 root 可能已冷恢复，不能按 ID 重新找请求。
export function prepareWorkflowApprovals(
  context: WCodeProtocolAgentServerContext,
  sourceId: string,
  source: WCodeProtocolSessionRecord | undefined,
  ids: string[],
) {
  const live = (id: string, record: WCodeProtocolSessionRecord | undefined) =>
    record &&
    context.sessions.get(id) === record &&
    (!context.sessionLifecycle || context.sessionLifecycle.isReady(id));
  if (!source || !source.appControlEnabled || !live(sourceId, source))
    throw new Error("Inactive source");
  const workspace = scope(source);
  const remote = source.workspace.remoteSessionId;
  const path = source.workspace.workspacePath;
  const same = (id: string, record: WCodeProtocolSessionRecord) =>
    live(id, record) &&
    scope(record) === workspace &&
    record.workspace.workspacePath === path &&
    record.workspace.remoteSessionId === remote;
  const targets = ids.flatMap((sessionId) => {
    const target = context.sessions.get(sessionId);
    const root =
      target &&
      (target.taskType === "fork" ||
        (!target.parentSessionId &&
          (target.taskType === "interactive" || target.taskType === "workflow_parent")));
    const requests =
      target && root && sessionId !== sourceId && same(sessionId, target)
        ? context.v4Interactions.workflowRequests(sessionId)
        : [];
    if (!target || !requests.length) return [{ sessionId, requestId: "", respond: () => false }];
    return requests.map(({ requestId, approve }) => ({
      sessionId,
      requestId,
      respond: () => Boolean(same(sourceId, source) && same(sessionId, target) && approve()),
    }));
  });
  const review = targets.filter((t) => t.requestId).map((t) => t.sessionId);
  if (!review.length)
    throw new Error("No eligible pending CreateWorkflow requests in this workspace");
  return {
    reason: reviewText(context, sourceId, path, remote, review),
    apply: () =>
      targets.map(({ sessionId, requestId, respond }) => {
        const answered = respond();
        return {
          sessionId,
          requestId: requestId || undefined,
          status: answered ? "answered" : requestId ? "expired" : "unavailable",
          temporaryGrantApplied: answered,
          execution: "unknown",
        };
      }),
  };
}
