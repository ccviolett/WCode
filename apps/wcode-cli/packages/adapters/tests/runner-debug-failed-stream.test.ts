import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordGenerateTextDebug, recordStreamTextDebug } from "../src/model/runner-debug.js";
import type {
  AiSdkGenerateTextOptions,
  AiSdkModelTextRequest,
  AiSdkStreamTextOptions,
  AiSdkStreamTextResult,
  ResolvedAiSdkModel,
} from "../src/model/runner-runtime.js";

// 回归（2026-07-06，v4 stop 失效根因）：用户 stop / sendQueuedNow 抢占 abort 流式请求后，
// AI SDK StreamTextResult 的 request/response 聚合 promise 永不 settle（流被中途放弃）。
// recordStreamTextDebug 的失败路径若无界 await 这些聚合，会卡死 runStreamText 的 catch，
// TurnCancelled 无法上抛，turn 永不收口（e2e：conversation-session-v4-vertical-slice / v4-sendnow）。
// 失败路径必须有界等待：聚合不 settle 时也要在超时窗口内返回并完成记录。
describe("recordStreamTextDebug failed-stream aggregate settling", () => {
  let debugDir: string;

  beforeEach(async () => {
    debugDir = await mkdtemp(join(tmpdir(), "wcode-model-io-debug-"));
  });

  afterEach(async () => {
    await rm(debugDir, { recursive: true, force: true });
  });

  const resolved = {
    modelId: "test-model",
    providerId: "test-provider",
    baseURL: "https://api.example.test",
    headers: {},
    providerKind: "anthropic",
  } as unknown as ResolvedAiSdkModel;

  const request = {
    messages: [],
    metadata: { sessionId: "sess-runner-debug-abort" },
  } as unknown as AiSdkModelTextRequest;

  const options = {
    messages: [],
    headers: {},
  } as unknown as AiSdkStreamTextOptions;

  it("resolves within the bounded window when aborted stream aggregates never settle", async () => {
    const neverSettles = new Promise<never>(() => {});
    const result = {
      request: neverSettles,
      response: neverSettles,
    } as unknown as AiSdkStreamTextResult;

    const startedAt = Date.now();
    await recordStreamTextDebug({
      attempt: 1,
      debugDir,
      error: new Error("v4 session stopped"),
      isDev: true,
      normalizedToolCalls: [],
      options,
      recordModelIO: true,
      request,
      requestId: "req-abort-1",
      resolved,
      result,
      startedAt,
    });
    const elapsedMs = Date.now() - startedAt;

    // 有界等待（1s 窗口）+ 少量余量；无界等待时此处永远超时。
    expect(elapsedMs).toBeLessThan(5_000);

    // 即便聚合不可得，失败记录本身仍应落盘（error + fallback request body）。
    const files = await readdir(debugDir);
    expect(files.length).toBe(1);
    const content = await readFile(join(debugDir, files[0]!), "utf8");
    const record = JSON.parse(content.trim()) as {
      error?: { message?: string };
      type?: string;
    };
    expect(record.type).toBe("model_io");
    expect(record.error?.message).toBe("v4 session stopped");
  }, 10_000);

  it("still records settled aggregates on the failed path", async () => {
    const result = {
      request: Promise.resolve({ body: { model: "test-model" } }),
      response: Promise.resolve({ id: "resp-1", headers: {}, modelId: "test-model" }),
    } as unknown as AiSdkStreamTextResult;

    await recordStreamTextDebug({
      attempt: 1,
      debugDir,
      error: new Error("provider 500"),
      isDev: true,
      normalizedToolCalls: [],
      options,
      recordModelIO: true,
      request,
      requestId: "req-failed-1",
      resolved,
      result,
      startedAt: Date.now(),
    });

    const files = await readdir(debugDir);
    expect(files.length).toBe(1);
    const content = await readFile(join(debugDir, files[0]!), "utf8");
    const record = JSON.parse(content.trim()) as {
      response?: { responseId?: string };
    };
    expect(record.response?.responseId).toBe("resp-1");
  });
});

describe("runner-debug workflow_child 跳过与有界 compaction Map（AC-004）", () => {
  let debugDir: string;

  beforeEach(async () => {
    debugDir = await mkdtemp(join(tmpdir(), "wcode-model-io-dwf-skip-"));
  });

  afterEach(async () => {
    await rm(debugDir, { recursive: true, force: true });
  });

  const resolved = {
    modelId: "test-model",
    providerId: "test-provider",
    baseURL: "https://api.example.test",
    headers: {},
    providerKind: "anthropic",
  } as unknown as ResolvedAiSdkModel;

  const generateOptions = {
    messages: [],
    headers: {},
  } as unknown as AiSdkGenerateTextOptions;

  const streamOptions = {
    messages: [],
    headers: {},
  } as unknown as AiSdkStreamTextOptions;

  it("workflow_child 请求（querySource / taskType / actorKind / sess_dwf-）默认跳过 model-io 落盘", async () => {
    const cases: AiSdkModelTextRequest[] = [
      {
        messages: [{ role: "user", content: "hi" }],
        metadata: { sessionId: "sess-a", querySource: "workflow_child" },
      } as unknown as AiSdkModelTextRequest,
      {
        messages: [{ role: "user", content: "hi" }],
        metadata: { sessionId: "sess-b", taskType: "workflow_child" },
      } as unknown as AiSdkModelTextRequest,
      {
        messages: [{ role: "user", content: "hi" }],
        metadata: { sessionId: "sess-c" },
        modelCall: { actorKind: "workflow_child", operation: "agent_step" },
      } as unknown as AiSdkModelTextRequest,
      {
        messages: [{ role: "user", content: "hi" }],
        metadata: { sessionId: "sess_dwf-run1-actor1" },
      } as unknown as AiSdkModelTextRequest,
    ];

    for (const [index, request] of cases.entries()) {
      recordGenerateTextDebug({
        attempt: 1,
        debugDir,
        env: {},
        isDev: false,
        modelIoFullRetentionEnabled: false,
        normalizedToolCalls: [],
        options: generateOptions,
        recordModelIO: true,
        request,
        requestId: `gen-${index}`,
        resolved,
        startedAt: Date.now(),
      });
      await recordStreamTextDebug({
        attempt: 1,
        debugDir,
        env: {},
        isDev: false,
        modelIoFullRetentionEnabled: false,
        normalizedToolCalls: [],
        options: streamOptions,
        recordModelIO: true,
        request,
        requestId: `stream-${index}`,
        resolved,
        startedAt: Date.now(),
      });
    }

    expect(await readdir(debugDir)).toEqual([]);
  });

  it("显式设置 WCODE_DEBUG_WORKFLOW_MODEL_IO=1 时允许 workflow_child 落盘排障", async () => {
    const request = {
      messages: [{ role: "user", content: "debug me" }],
      metadata: { sessionId: "sess_dwf-debug-opt-in", querySource: "workflow_child" },
    } as unknown as AiSdkModelTextRequest;

    recordGenerateTextDebug({
      attempt: 1,
      debugDir,
      env: { WCODE_DEBUG_WORKFLOW_MODEL_IO: "1" },
      isDev: true,
      modelIoFullRetentionEnabled: false,
      normalizedToolCalls: [],
      options: generateOptions,
      recordModelIO: true,
      request,
      requestId: "req-opt-in",
      resolved,
      startedAt: Date.now(),
    });

    const files = await readdir(debugDir);
    expect(files).toEqual(["model-io-sess_dwf-debug-opt-in.jsonl"]);
  });

  it("modelIOCompactionStates 严格受 64 条 LRU 上界约束，超过上界后淘汰最旧会话状态", async () => {
    const writeSession = (
      sessionId: string,
      messages: Array<{ role: string; content: string }>,
    ) => {
      recordGenerateTextDebug({
        attempt: 1,
        debugDir,
        env: {},
        isDev: true,
        modelIoFullRetentionEnabled: false,
        normalizedToolCalls: [],
        options: generateOptions,
        recordModelIO: true,
        request: {
          messages,
          metadata: { sessionId, querySource: "main_turn" },
        } as unknown as AiSdkModelTextRequest,
        requestId: `req-${sessionId}-${messages.length}`,
        resolved,
        startedAt: Date.now(),
      });
    };

    const m1 = { role: "user", content: "first" };
    const m2 = { role: "assistant", content: "second" };

    writeSession("sess-lru-0", [m1]);
    // 写入 64 个新会话，将 sess-lru-0 挤出 64 容量上限，同时保留 sess-lru-64。
    for (let index = 1; index <= 64; index += 1) {
      writeSession(`sess-lru-${index}`, [m1]);
    }

    // sess-lru-64 仍在缓存内 → 二次写入产出 delta。
    writeSession("sess-lru-64", [m1, m2]);
    const latestLines = (await readFile(join(debugDir, "model-io-sess-lru-64.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { request?: { messagesKind?: string } });
    expect(latestLines[1]?.request?.messagesKind).toBe("delta");

    // sess-lru-0 已被 LRU 淘汰 → 二次写入回退 full baseline 而非依赖泄漏的内存状态。
    writeSession("sess-lru-0", [m1, m2]);
    const evictedLines = (await readFile(join(debugDir, "model-io-sess-lru-0.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { request?: { messagesKind?: string } });
    expect(evictedLines[1]?.request?.messagesKind).toBe("full");
  });
});
