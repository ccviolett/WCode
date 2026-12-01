/**
 * Spec 001 / AC-011：每 run 独占 `worker_thread` 沙箱执行器回归测试。
 *
 * 覆盖：
 *   1. 默认走 `worker_thread` 模式（不向 `<cwd>/.wcode/workflow-runs/` 写 `.mjs` 文件）；
 *   2. happy path（actor / ask / worldRead / args / run 身份）；
 *   3. 脚本抛错归一成 `errored`；
 *   4. abort / `worker.terminate()` 隔离：死循环 Worker 被强杀且绝不影响并发兄弟 run；
 *   5. `ChannelDeadlock` 与 `ScriptStalled` 停滞检测；
 *   6. `hole` 停驻与 `fillHole` 补全；
 *   7. 确定性重放（resume 零重复派发）；
 *   8. `WCODE_DWF_SANDBOX_MODE=process` 环境变量回退到 OS 子进程路径；
 *   9. 多 run 并发隔离（20 个并发独立 worker_thread 互不干扰）。
 */

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryJournalStore,
  type HoleFill,
  type RunEvent,
  type RunSettlement,
  type WorkflowEngine,
} from "@wcode/dynamic-workflow";
import {
  resolveWorkflowSandboxMode,
  runWorkflowScript,
  SANDBOX_MODE_ENV_VAR,
  workflowRunsDir,
  type RunControlBinding,
} from "../src/index.js";
import { AutoDriver } from "./auto-driver.js";
import { askSpecsFor } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  delete process.env[SANDBOX_MODE_ENV_VAR];
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

describe("worker_thread sandbox mode resolution", () => {
  it("defaults to worker_thread and honors WCODE_DWF_SANDBOX_MODE=process", () => {
    expect(resolveWorkflowSandboxMode(undefined, {})).toBe("worker_thread");
    expect(resolveWorkflowSandboxMode(undefined, { [SANDBOX_MODE_ENV_VAR]: "worker_thread" })).toBe(
      "worker_thread",
    );
    expect(resolveWorkflowSandboxMode(undefined, { [SANDBOX_MODE_ENV_VAR]: "process" })).toBe(
      "process",
    );
    expect(resolveWorkflowSandboxMode(undefined, { [SANDBOX_MODE_ENV_VAR]: " PROCESS " })).toBe(
      "process",
    );
    expect(resolveWorkflowSandboxMode("worker_thread", { [SANDBOX_MODE_ENV_VAR]: "process" })).toBe(
      "worker_thread",
    );
    expect(resolveWorkflowSandboxMode("process", {})).toBe("process");
  });
});

describe("per-run dedicated worker_thread sandbox", () => {
  it("runs happy path in memory with ZERO <cwd>/.wcode/workflow-runs/*.mjs disk writes", async () => {
    const cwd = await tempRoot("dwf-worker-nodisk-");
    const script = [
      'const filesFound = await files.glob("*.ts");',
      'const worker = agent("analyst");',
      "const summary = await worker.ask(`count=${filesFound.length}, topic=${String(args.topic)}`);",
      "return { runId: run.id, summary, topic: args.topic };",
    ].join("\n");
    const journal = new InMemoryJournalStore();
    const driver = new AutoDriver(journal, {
      worldReads: () => ["a.ts", "b.ts"],
      asks: {
        "ask#1": ({ message }) => ({ type: "text", finalText: `ok:${message.instructions}` }),
      },
    });

    const settlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-mem-only",
      scriptText: script,
      args: { topic: "scale" },
      caps: { maxConcurrency: 8 },
      askSpecs: askSpecsFor(script),
      validate: () => [],
      makeDriver: (sink) => {
        driver.attach(sink);
        return driver;
      },
      timeoutMs: 15_000,
    });

    expect(settlement).toEqual({
      status: "completed",
      artifact: {
        runId: "dwfrun-mem-only",
        summary: "ok:count=2, topic=scale",
        topic: "scale",
      },
    });
    // 关键不变量：默认 worker_thread 路径绝不向工作区写入 .wcode/workflow-runs/<runId>.mjs。
    expect(await pathExists(workflowRunsDir(cwd))).toBe(false);
    expect(await pathExists(join(cwd, ".wcode"))).toBe(false);
  });

  it("settles thrown script errors as errored", async () => {
    const cwd = await tempRoot("dwf-worker-error-");
    const journal = new InMemoryJournalStore();
    const driver = new AutoDriver(journal);

    const settlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-err",
      lowered: 'throw new Error("worker script exploded");',
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        driver.attach(sink);
        return driver;
      },
      timeoutMs: 15_000,
    });

    expect(settlement.status).toBe("errored");
    if (settlement.status === "errored") {
      expect(settlement.error.code).toBe("DriverError");
      expect(settlement.error.message).toContain("worker script exploded");
    }
    expect(journal.getRun("dwfrun-err")?.status).toBe("errored");
  });

  it("isolates and forcefully terminates a synchronous infinite-loop worker without affecting sibling runs", async () => {
    const cwd = await tempRoot("dwf-worker-isolate-");
    const abortSpin = new AbortController();
    const spinJournal = new InMemoryJournalStore();
    const spinDriver = new AutoDriver(spinJournal);

    // Worker A：同步死循环（若多 run 复用同一 vm Worker，此处将拖死兄弟 run）。
    const spinPromise = runWorkflowScript({
      cwd,
      runId: "dwfrun-spin",
      lowered: "while (true) {}",
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        spinDriver.attach(sink);
        return spinDriver;
      },
      signal: abortSpin.signal,
      timeoutMs: 15_000,
    });

    // Worker B：并发运行的健康兄弟 run，必须在 Worker A 死循环期间正常结算。
    const healthyScript = 'const a = agent("a");\nreturn await a.ask("ping");';
    const healthyJournal = new InMemoryJournalStore();
    const healthyDriver = new AutoDriver(healthyJournal, {
      asks: { "ask#1": () => ({ type: "text", finalText: "pong" }) },
    });
    const healthySettlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-healthy",
      scriptText: healthyScript,
      caps: { maxConcurrency: 4 },
      askSpecs: askSpecsFor(healthyScript),
      validate: () => [],
      makeDriver: (sink) => {
        healthyDriver.attach(sink);
        return healthyDriver;
      },
      timeoutMs: 15_000,
    });
    expect(healthySettlement).toEqual({ status: "completed", artifact: "pong" });

    // 强杀死循环 Worker A：abort 触发 worker.terminate()，立即结算 stopped(user)。
    abortSpin.abort();
    const spinSettlement = await spinPromise;
    expect(spinSettlement).toEqual({ status: "stopped", reason: "user" });
    expect(spinJournal.getRun("dwfrun-spin")?.status).toBe("stopped");
  });

  it("detects ChannelDeadlock and ScriptStalled inside worker_thread", async () => {
    const cwd = await tempRoot("dwf-worker-stalled-");

    const deadlockJournal = new InMemoryJournalStore();
    const deadlockDriver = new AutoDriver(deadlockJournal);
    const deadlockSettlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-deadlock",
      lowered: [
        'const ch = __host.channel("jobs");',
        "for await (const item of ch) { return item; }",
        "return null;",
      ].join("\n"),
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        deadlockDriver.attach(sink);
        return deadlockDriver;
      },
      timeoutMs: 15_000,
    });
    expect(deadlockSettlement.status).toBe("errored");
    if (deadlockSettlement.status === "errored") {
      expect(deadlockSettlement.error.message).toContain(
        'Deadlock: 1 receiver(s) waiting (1 on "jobs")',
      );
    }

    const stalledJournal = new InMemoryJournalStore();
    const stalledDriver = new AutoDriver(stalledJournal);
    const stalledSettlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-stalled",
      lowered: "await new Promise(() => {}); return 1;",
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        stalledDriver.attach(sink);
        return stalledDriver;
      },
      timeoutMs: 15_000,
    });
    expect(stalledSettlement.status).toBe("errored");
    if (stalledSettlement.status === "errored") {
      expect(stalledSettlement.error.message).toContain("Stalled:");
    }
  });

  it("supports hole pause and fillHole completion inside worker_thread", async () => {
    const cwd = await tempRoot("dwf-worker-hole-");
    const journal = new InMemoryJournalStore();
    const driver = new AutoDriver(journal);
    type BoundEngine = Pick<
      WorkflowEngine,
      "setMaxConcurrency" | "fillHole" | "openHoles" | "filledHoles"
    >;
    let engine: BoundEngine | undefined;
    const control: RunControlBinding = {
      bind(bound) {
        engine = bound;
      },
    };
    const origEmit = driver.emit.bind(driver);
    driver.emit = (event: RunEvent): void => {
      origEmit(event);
      if (event.type === "hole-reached") {
        const fill: HoleFill = {
          siteId: "hole#1",
          code: "(async () => base * 3)",
          script: { text: "effective", hash: "h-worker" },
          askSpecs: new Map(),
          sitePhases: new Map(),
          phaseNames: [],
        };
        engine?.fillHole(fill);
      }
    };

    const settlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-hole",
      lowered: [
        "const base = 14;",
        'const out = await __host.hole("hole#1", "Scale", "Multiply base", (__src) => eval(__src));',
        "return out;",
      ].join("\n"),
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        driver.attach(sink);
        return driver;
      },
      control,
      timeoutMs: 15_000,
    });

    expect(settlement).toEqual({ status: "completed", artifact: 42 });
  });

  it("preserves deterministic journal replay across worker_thread runs", async () => {
    const cwd = await tempRoot("dwf-worker-replay-");
    const script = [
      'const a = agent("a");',
      'const first = await a.ask("step-1");',
      "const second = await a.ask(`step-2:${first}`);",
      "return `${first}+${second}`;",
    ].join("\n");
    const journal = new InMemoryJournalStore();

    // 第一世：step-1 完成后，在 step-2 派发时 abort，留下已落库的 step-1 结果。
    const abortFirst = new AbortController();
    const driver1 = new AutoDriver(journal, {
      asks: {
        "ask#1": () => ({ type: "text", finalText: "alpha" }),
        "ask#2": () => [],
      },
      onStartAsk: (instance) => {
        if (instance.siteId === "ask#2") {
          setTimeout(() => abortFirst.abort(), 30);
        }
      },
    });
    const firstRun = await runWorkflowScript({
      cwd,
      runId: "dwfrun-replay",
      scriptText: script,
      caps: { maxConcurrency: 4 },
      askSpecs: askSpecsFor(script),
      validate: () => [],
      makeDriver: (sink) => {
        driver1.attach(sink);
        return driver1;
      },
      signal: abortFirst.signal,
      timeoutMs: 15_000,
    });
    expect(firstRun).toEqual({ status: "stopped", reason: "user" });

    // 第二世：resume 同一个 journal；step-1 必须从 journal 确定性回放（0 次重派），仅派发 step-2。
    const dispatchedSites: string[] = [];
    const driver2 = new AutoDriver(journal, {
      asks: {
        "ask#1": () => {
          throw new Error("ask#1 should have replayed from journal");
        },
        "ask#2": ({ message }) => ({ type: "text", finalText: `beta(${message.instructions})` }),
      },
      onStartAsk: (instance) => {
        dispatchedSites.push(instance.siteId);
      },
    });
    const resumed = await runWorkflowScript({
      cwd,
      runId: "dwfrun-replay",
      scriptText: script,
      caps: { maxConcurrency: 4 },
      askSpecs: askSpecsFor(script),
      validate: () => [],
      makeDriver: (sink) => {
        driver2.attach(sink);
        return driver2;
      },
      timeoutMs: 15_000,
    });

    expect(resumed).toEqual({ status: "completed", artifact: "alpha+beta(step-2:alpha)" });
    expect(dispatchedSites).toEqual(["ask#2"]);
  });

  it("falls back to OS child process when WCODE_DWF_SANDBOX_MODE=process is set", async () => {
    const cwd = await tempRoot("dwf-worker-env-fallback-");
    process.env[SANDBOX_MODE_ENV_VAR] = "process";

    const journal = new InMemoryJournalStore();
    const driver = new AutoDriver(journal);
    const settlement: RunSettlement = await runWorkflowScript({
      cwd,
      runId: "dwfrun-proc-fallback",
      lowered: "return __host.args.v + 1;",
      args: { v: 9 },
      caps: { maxConcurrency: 4 },
      askSpecs: new Map(),
      validate: () => [],
      makeDriver: (sink) => {
        driver.attach(sink);
        return driver;
      },
      timeoutMs: 20_000,
    });

    expect(settlement).toEqual({ status: "completed", artifact: 10 });
    // process 回退路径确实落盘入口文件，验证 env 开关真正切换了执行后端。
    expect(await pathExists(join(workflowRunsDir(cwd), "dwfrun-proc-fallback.mjs"))).toBe(true);
  });

  it("runs 20 concurrent isolated worker_threads cleanly in parallel without disk writes", async () => {
    const cwd = await tempRoot("dwf-worker-20x-");
    const runs = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const journal = new InMemoryJournalStore();
        const driver = new AutoDriver(journal, {
          asks: {
            "ask#1": ({ message }) => ({ type: "text", finalText: `ans:${message.instructions}` }),
          },
        });
        return runWorkflowScript({
          cwd,
          runId: `dwfrun-p-${index}`,
          lowered: [
            'const a = __host.createActor("actor#1", "w");',
            'const r = await __host.ask("ask#1", a, String(__host.args.i));',
            "return { id: __host.run.id, r };",
          ].join("\n"),
          args: { i: index },
          caps: { maxConcurrency: 4 },
          askSpecs: new Map([["ask#1", { typed: false }]]),
          validate: () => [],
          makeDriver: (sink) => {
            driver.attach(sink);
            return driver;
          },
          timeoutMs: 20_000,
        });
      }),
    );

    runs.forEach((settlement, index) => {
      expect(settlement).toEqual({
        status: "completed",
        artifact: { id: `dwfrun-p-${index}`, r: `ans:${index}` },
      });
    });
    expect(await pathExists(workflowRunsDir(cwd))).toBe(false);
  });
});
