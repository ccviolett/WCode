import { it, expect, vi } from "vitest";
import { V4InteractionRegistry } from "../src/wcode-protocol-v4/interaction-registry.js";
import { prepareWorkflowApprovals } from "../src/session-control/index.js";
import type { WCodeProtocolAgentServerContext } from "../src/wcode-protocol/server-types.js";
function fixture() {
  const v4Interactions = new V4InteractionRegistry();
  const sessions = new Map(
    ["root", "a", "b", "c", "foreign"].map((id) => [
      id,
      {
        workspace: {
          workspacePath: "/sample",
          workspaceIdentity: id === "foreign" ? "remote" : "here",
        },
        taskType: "interactive",
        appControlEnabled: true,
      },
    ]),
  );
  const context = {
    sessions,
    v4Interactions,
    v4Gateway: {
      getLiveSessionTitle: (id: string) => (id.startsWith("sess_") ? "同名\n标题" : undefined),
    },
  } as unknown as WCodeProtocolAgentServerContext;
  const prepare = (ids: string[]) =>
    prepareWorkflowApprovals(context, "root", context.sessions.get("root"), ids);
  function pending(sessionId: string, requestId = "p-" + sessionId) {
    const grant = vi.fn(() => true),
      answer = vi.fn();
    const close = v4Interactions.register(requestId, answer, {
      sessionId,
      kind: "other",
      approveWorkflow: grant,
    });
    return { grant, answer, close };
  }
  return { sessions, prepare, pending };
}
it("freezes only live listed requests and consumes at most once", () => {
  const { prepare, pending, sessions } = fixture();
  const a = pending("a"),
    b = pending("b"),
    c = pending("c"),
    foreign = pending("foreign");
  const plan = prepare(["a", "b", "foreign"]);
  expect(plan.reason).toContain("1. 未命名会话（a）");
  expect(plan.reason).toContain("2. 未命名会话（b）");
  expect(a.grant).not.toHaveBeenCalled();
  sessions.set("b", { ...sessions.get("b")! });
  expect(plan.apply().map((item) => item.status)).toEqual(["answered", "expired", "unavailable"]);
  expect(a.answer).toHaveBeenCalledWith({ optionId: "allowOnce" });
  expect(plan.apply()[0]?.status).toBe("expired");
  expect(a.grant).toHaveBeenCalledTimes(1);
  for (const t of [b, c, foreign]) expect(t.grant).not.toHaveBeenCalled();
});
it("does not retarget a replaced request, workspace or caller", () => {
  const { prepare, pending, sessions } = fixture();
  pending("a");
  pending("b");
  const plan = prepare(["a", "b"]);
  const next = pending("a");
  sessions.get("b")!.workspace.workspaceIdentity = "other";
  expect(plan.apply().map((item) => item.status)).toEqual(["expired", "expired"]);
  const second = prepare(["a"]);
  sessions.delete("root");
  expect(second.apply()[0]?.status).toBe("expired");
  expect(next.grant).not.toHaveBeenCalled();
});

it("groups requests, preserves distinct labels and keeps technical IDs internal", () => {
  const { sessions, pending, prepare } = fixture();
  const first = "sess_12345678a-aaa",
    second = "sess_12345678b-bbb";
  for (const id of [first, second]) {
    sessions.set(id, { ...sessions.get("a")! });
    pending(id);
  }
  const plan = prepare([first, second, "c"]);
  expect(plan.reason).toContain("2 个会话");
  expect(plan.reason).toContain("工作区：sample");
  expect(plan.reason).toContain("同名 标题（12345678a）");
  expect(plan.reason).toContain("同名 标题（12345678b）");
  expect(plan.reason).not.toMatch(/p-sess_|sess_12345678|未命名会话（c）/);
  expect(plan.apply()[0]?.requestId).toBe("p-" + first);
});

it("lists one session once and answers each pending request separately", () => {
  const { prepare, pending } = fixture();
  const first = pending("a");
  const second = pending("a", "another-request");
  const plan = prepare(["a"]);
  expect(plan.reason).toContain("1 个会话");
  expect(plan.reason).toContain("1. 未命名会话（a） · 2 项请求");
  expect(plan.reason).not.toContain("another-request");
  expect(plan.apply().map((item) => item.status)).toEqual(["answered", "answered"]);
  expect(first.answer).toHaveBeenCalledTimes(1);
  expect(second.answer).toHaveBeenCalledTimes(1);
});
