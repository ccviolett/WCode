// ============================================================
// 「编译一次」：SHA-256 LRU 缓存 + 异步冷编译 Worker 卸载
// ============================================================
// 从 dynamic-workflow-run-submit.ts 拆出（max-lines 门）：submit / amend 用 compileOnce，resume 先用同一个
// Program 取诊断（boundedResumeDiagnostics）再交给 compileProgram。纯编译，不碰注册表与 journal。
//
// 性能优化（Spec 001 / AC-012）：
//   1. `compileOnce` / `compileProgram` 接入 64 槽 SHA-256 内容寻址 LRU 缓存（按脚本 + facade +
//      modelBindings/options 分键），避免同一脚本在 submit / resume / 并发多 run 之间重复 lowering；
//   2. 未命中 `compileOnce` 缓存时，`createWorkflowProgram` 复用 compile.ts 内的静态 TS_LIBS/FACADE
//      SourceFile 缓存与 Program LRU，与前一阶段 `analyzeScript` 共享同一份 Program；
//   3. 新增 `compileOnceAsync`：冷脚本编译经可复用 `worker_thread` 卸载出 CLI 主线程（含单飞去重、
//      崩溃自动重启与主线程同步回退）。

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  buildAskSpecs,
  collectPhaseNames,
  collectSitePhases,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  deriveActorSubmitProfiles,
  FACADE_DTS,
  FACADE_FILE_NAME,
  interpret,
  lowerWorkflow,
  projectControlFlow,
  synthesizeAskSchemas,
  type CompileDiagnostic,
  type SiteTable,
  type WorkflowProgram,
} from "@wcode/dynamic-workflow";
import { projectSiteGraph } from "@wcode/dynamic-workflow/projections";
import { compiledHolesOf } from "./dynamic-workflow-run-holes.js";
import type { CompiledDynamicWorkflowScript } from "./dynamic-workflow-run-launch.js";

/** 编译产物 LRU 容量上限。 */
export const WORKFLOW_COMPILE_CACHE_MAX = 64;

/** 显式关闭编译 Worker、强制走主线程同步编译的环境变量开关（排障与测试用）。 */
const WORKFLOW_COMPILE_WORKER_DISABLE_ENV = "WCODE_DWF_COMPILE_WORKER_DISABLE";

/** {@link compileOnce} / {@link compileOnceAsync} 的可选缓存键维度。 */
export interface CompileOnceOptions {
  /** 参与缓存键计算的 facade 文本；缺省取内置 {@link FACADE_DTS}。 */
  facadeDts?: string;
  /** 参与缓存键计算的模型绑定表（规范化排序后哈希）。 */
  modelBindings?: Readonly<Record<string, string>>;
  /** 预留扩展选项键。 */
  optionsKey?: string;
}

/** 供测试与观测读取的编译缓存统计快照。 */
export interface CompileOnceCacheStats {
  hits: number;
  maxSize: number;
  misses: number;
  size: number;
  syncFallbacks: number;
  workerOffloads: number;
  workerRestarts: number;
}

const DEFAULT_FACADE_HASH = createHash("sha256").update(FACADE_DTS, "utf8").digest("hex");

const compiledScriptCache = new Map<string, CompiledDynamicWorkflowScript>();
const inFlightCompiles = new Map<string, Promise<CompiledDynamicWorkflowScript>>();

let cacheHits = 0;
let cacheMisses = 0;
let workerOffloads = 0;
let syncFallbacks = 0;
let workerRestarts = 0;

/** 按脚本正文 + facade + 排序后的 modelBindings + 扩展选项生成 SHA-256 缓存键。 */
export function buildCompileOnceCacheKey(scriptText: string, options?: CompileOnceOptions): string {
  const facadeDts = options?.facadeDts;
  const facadeHash =
    facadeDts === undefined || facadeDts === FACADE_DTS
      ? DEFAULT_FACADE_HASH
      : createHash("sha256").update(facadeDts, "utf8").digest("hex");
  const hash = createHash("sha256");
  hash.update(scriptText, "utf8");
  hash.update("\0");
  hash.update(facadeHash, "utf8");
  if (options?.modelBindings !== undefined) {
    hash.update("\0");
    const sorted = Object.entries(options.modelBindings).sort(([a], [b]) => a.localeCompare(b));
    hash.update(JSON.stringify(sorted), "utf8");
  }
  if (options?.optionsKey !== undefined && options.optionsKey.length > 0) {
    hash.update("\0");
    hash.update(options.optionsKey, "utf8");
  }
  return hash.digest("hex");
}

/** 浅拷贝外层集合，防止任意调用方改动 Map/数组污染 LRU 缓存条目。 */
function cloneCompiledScript(
  compiled: CompiledDynamicWorkflowScript,
): CompiledDynamicWorkflowScript {
  return {
    askSpecs: new Map(compiled.askSpecs),
    actorSubmitProfiles: new Map(compiled.actorSubmitProfiles),
    sitePhases: new Map(compiled.sitePhases),
    worldRunCommands: new Set(compiled.worldRunCommands),
    lowered: compiled.lowered,
    holeBodies: { ...compiled.holeBodies },
    holes: compiled.holes.map((hole) => ({ ...hole })),
    phases: {
      phaseNames: [...compiled.phases.phaseNames],
      holes: [...compiled.phases.holes],
    },
    scriptHash: compiled.scriptHash,
  };
}

function readCachedCompile(key: string): CompiledDynamicWorkflowScript | undefined {
  const cached = compiledScriptCache.get(key);
  if (cached === undefined) return undefined;
  compiledScriptCache.delete(key);
  compiledScriptCache.set(key, cached);
  cacheHits += 1;
  return cloneCompiledScript(cached);
}

function writeCachedCompile(key: string, compiled: CompiledDynamicWorkflowScript): void {
  if (compiledScriptCache.has(key)) {
    compiledScriptCache.delete(key);
  } else if (compiledScriptCache.size >= WORKFLOW_COMPILE_CACHE_MAX) {
    const oldest = compiledScriptCache.keys().next().value;
    if (oldest !== undefined) compiledScriptCache.delete(oldest);
  }
  compiledScriptCache.set(key, compiled);
}

/**
 * 编译一次：一个 ts.Program 同时喂站点表、schema 合成与 lowering。
 *
 * 脏脚本在这里硬失败且**不建 run**：handler 只在 `ok` 时才调 submit，所以走到这里的脏脚本
 * 只可能是接线错误。防御性检查读的是同一次编译的程序诊断，不再起第二个 Program
 * （那会破坏「编译一次」）。resume 用同一个函数重编 journal 里的原文——byte-identical 的
 * 脚本必然重新通过同一套检查。
 */
export function compileOnce(
  scriptText: string,
  options?: CompileOnceOptions,
): CompiledDynamicWorkflowScript {
  const key = buildCompileOnceCacheKey(scriptText, options);
  const cached = readCachedCompile(key);
  if (cached !== undefined) {
    // 仍经过 O(1) 命中 Program LRU 的 createWorkflowProgram，不重建 ts.Program，
    // 同时保持「一次 submit 经过一次 createWorkflowProgram」的契约与可观测性。
    createWorkflowProgram(
      scriptText,
      options?.facadeDts === undefined ? undefined : { facadeDts: options.facadeDts },
    );
    return cached;
  }

  cacheMisses += 1;
  const workflow = createWorkflowProgram(
    scriptText,
    options?.facadeDts === undefined ? undefined : { facadeDts: options.facadeDts },
  );
  const compiled = compileProgramUncached(scriptText, workflow);
  writeCachedCompile(key, compiled);
  return cloneCompiledScript(compiled);
}

/** resume 拒绝文案里诊断的上限（与中枢直接启动的 compile_failed 同一量级）。 */
const RESUME_DIAGNOSTICS_MAX_CHARS = 2000;

/** compile_failed 的人可读诊断：一行一条 `L:C message`，整体有界。 */
export function boundedResumeDiagnostics(runId: string, diagnostics: CompileDiagnostic[]): string {
  const body = [
    `The stored script of run ${runId} no longer compiles against the current workflow facade:`,
    ...diagnostics.map(
      (diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`,
    ),
  ].join("\n");
  return body.length > RESUME_DIAGNOSTICS_MAX_CHARS
    ? `${body.slice(0, RESUME_DIAGNOSTICS_MAX_CHARS - 1)}…`
    : body;
}

/**
 * compileOnce 的后半段：对**已建好的** Program 做站点表 / schema 合成 / lowering。resume 先用同一个
 * Program 取诊断再交到这里，仍是「编译一次」（Program 缓存自己的诊断，重读不重算）。
 */
export function compileProgram(
  scriptText: string,
  workflow: WorkflowProgram,
  /**
   * 已经收集过的站点表（补全服务在稳定性复核前先收集了一次，同一个 Program 上不必再走一遍）。
   * 缺席即在这里收集。
   */
  collected?: SiteTable,
): CompiledDynamicWorkflowScript {
  const facadeDts = workflow.program.getSourceFile(FACADE_FILE_NAME)?.text ?? FACADE_DTS;
  const key = buildCompileOnceCacheKey(scriptText, { facadeDts });
  const cached = readCachedCompile(key);
  if (cached !== undefined) return cached;

  cacheMisses += 1;
  const compiled = compileProgramUncached(scriptText, workflow, collected);
  writeCachedCompile(key, compiled);
  return cloneCompiledScript(compiled);
}

function compileProgramUncached(
  scriptText: string,
  workflow: WorkflowProgram,
  collected?: SiteTable,
): CompiledDynamicWorkflowScript {
  const diagnostics = [
    ...workflow.program.getSyntacticDiagnostics(),
    ...workflow.program.getSemanticDiagnostics(),
  ];
  if (diagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script that does not typecheck (${diagnostics.length} diagnostics); no run was created`,
    );
  }

  const table = collected ?? collectSites(workflow);
  const { diagnostics: schemaDiagnostics, schemas } = synthesizeAskSchemas(workflow, table);
  if (schemaDiagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script with unsupported ask result types: ${schemaDiagnostics
        .map((diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`)
        .join("; ")}`,
    );
  }
  // world.run 的授权面是「编译期字面量（9003）+ 确认窗展示 + 引擎执行前核验」。交给引擎的就是展示用的
  // 命令集 worldRun.commands，与 lowered 体出自同一次编译的同一个 pass；driver 自己不持名单
  // （workflow-world-read.ts worldRun 第 2 条）。非字面量 cmd 在 handler 的 analyze 阶段已经挡回；
  // 到这里还出现即接线错误，硬失败不建 run。
  const worldRun = collectWorldRunCommands(workflow, table);
  if (worldRun.diagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script with non-literal world.run commands (${worldRun.diagnostics.length} diagnostics); no run was created`,
    );
  }

  // buildAskSpecs 是 askSpecs 的唯一正确构造：untyped 站点显式记 {typed:false}。
  // 用 schemas 的键去构造会让 untyped 站点整个缺席，而引擎把缺席当接线错误硬失败。
  const askSpecs = buildAskSpecs(table, schemas);

  // 在**同一个** Program 上做一次解释（analyzeWorkflowScript 在 handler 的 analyze 阶段已对同一份
  // 文本跑过），仍是「编译一次」；两份产物从同一个 core 上读：submit profile 走站点图投影，
  // 词法出生阶段表直接读 trace（docs/execution-engine.md「Identity: sites, ordinals, phases」）。
  // resume 用同一函数对 byte-identical 文本重算，确定性成立。
  const core = interpret(workflow, table);
  const lowered = lowerWorkflow(workflow, table);

  return {
    askSpecs,
    // 每个 actor 站点的 submit profile（docs/execution-engine.md「Submit profiles」）。
    actorSubmitProfiles: deriveActorSubmitProfiles(projectSiteGraph(core), askSpecs),
    sitePhases: collectSitePhases(core),
    // world.run 的命令集：引擎对每条 run 请求核验命令在集合里（EngineConfig.worldRunCommands）。
    worldRunCommands: new Set(worldRun.commands),
    lowered: lowered.code,
    // 留白（docs/execution-engine.md「Holes」）：已补全留白的函数体文本是补全交给引擎的 `code`
    // ——与脚本其余部分同一次 lowering 产出，现补与日后重放执行的是逐字节相同的文本；留白的
    // 编译期事实表（名字 / 类型 / 行）供快照与进度载荷读；阶段表按控制流投影取（留白按名字
    // 占位，与 contracts 的 createWorkflowPhaseNames 同一来源），补全后重算的表因此与 launch 时
    // 的表按同一条规则对齐。
    holeBodies: lowered.holeBodies,
    holes: compiledHolesOf(table),
    phases: collectPhaseNames(projectControlFlow(core)),
    // scriptHash 的所有权在**这里**，不在 harness。harness 同时收 scriptText 与 lowered，
    // 且刻意不校验两者是否自洽——校验等于把编译再跑一遍，正是「编译一次」要省掉的那次
    // （harness.ts 把这条写成了调用方的不变式）。所以哈希必须算在作者原文上：
    // 若让 harness 哈希「它看到的文本」，lowered 路径落库的就是 lowered 函数体的哈希，
    // 而 resume 比对的是作者原文 —— 比对对象会静默错位。本函数从同一次编译里同时产出
    // lowered 与 hash，两者按构造自洽。
    scriptHash: createHash("sha256").update(scriptText, "utf8").digest("hex"),
  };
}

interface PendingCompileRequest {
  scriptText: string;
  facadeDts?: string;
  resolve: (compiled: CompiledDynamicWorkflowScript) => void;
  reject: (error: unknown) => void;
}

interface CompileWorkerResponse {
  id: number;
  ok: boolean;
  compiled?: CompiledDynamicWorkflowScript;
  kind?: "compile_error" | "worker_error";
  message?: string;
}

const COMPILE_WORKER_SOURCE = `"use strict";
const { createHash } = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");
if (!parentPort) {
  throw new Error("workflow compile worker started without parentPort");
}
let modulesPromise;
const loadModules = () => {
  if (!modulesPromise) {
    modulesPromise = Promise.all([
      import(workerData.entryUrl),
      import(workerData.projectionsUrl),
    ]).then(([dwf, projections]) => ({ dwf, projections }));
  }
  return modulesPromise;
};
parentPort.on("message", async (message) => {
  try {
    const { dwf, projections } = await loadModules();
    const workflow = dwf.createWorkflowProgram(
      message.scriptText,
      message.facadeDts === undefined ? undefined : { facadeDts: message.facadeDts },
    );
    const diagnostics = [
      ...workflow.program.getSyntacticDiagnostics(),
      ...workflow.program.getSemanticDiagnostics(),
    ];
    if (diagnostics.length > 0) {
      parentPort.postMessage({
        id: message.id,
        ok: false,
        kind: "compile_error",
        message: "dynamic workflow submit received a script that does not typecheck (" + diagnostics.length + " diagnostics); no run was created",
      });
      return;
    }
    const table = dwf.collectSites(workflow);
    const { diagnostics: schemaDiagnostics, schemas } = dwf.synthesizeAskSchemas(workflow, table);
    if (schemaDiagnostics.length > 0) {
      const detail = schemaDiagnostics
        .map((d) => "L" + d.line + ":C" + d.column + " " + d.message)
        .join("; ");
      parentPort.postMessage({
        id: message.id,
        ok: false,
        kind: "compile_error",
        message: "dynamic workflow submit received a script with unsupported ask result types: " + detail,
      });
      return;
    }
    const worldRun = dwf.collectWorldRunCommands(workflow, table);
    if (worldRun.diagnostics.length > 0) {
      parentPort.postMessage({
        id: message.id,
        ok: false,
        kind: "compile_error",
        message: "dynamic workflow submit received a script with non-literal world.run commands (" + worldRun.diagnostics.length + " diagnostics); no run was created",
      });
      return;
    }
    const askSpecs = dwf.buildAskSpecs(table, schemas);
    const core = dwf.interpret(workflow, table);
    const lowered = dwf.lowerWorkflow(workflow, table);
    const compiled = {
      askSpecs,
      actorSubmitProfiles: dwf.deriveActorSubmitProfiles(projections.projectSiteGraph(core), askSpecs),
      sitePhases: dwf.collectSitePhases(core),
      worldRunCommands: new Set(worldRun.commands),
      lowered: lowered.code,
      holeBodies: lowered.holeBodies,
      holes: table.holes.map((site) => ({
        siteId: site.id,
        name: site.name ?? site.id,
        type: site.typeText ?? "unknown",
        line: site.loc.line,
        open: site.body === undefined,
      })),
      phases: dwf.collectPhaseNames(dwf.projectControlFlow(core)),
      scriptHash: createHash("sha256").update(message.scriptText, "utf8").digest("hex"),
    };
    parentPort.postMessage({ id: message.id, ok: true, compiled });
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      ok: false,
      kind: "worker_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

let compileWorker: Worker | null = null;
let compileWorkerNeedsRestart = false;
let nextCompileReqId = 0;
const pendingCompileRequests = new Map<number, PendingCompileRequest>();

function resolveCompileWorkerModuleUrls():
  | { entryUrl: string; projectionsUrl: string }
  | undefined {
  if (process.env[WORKFLOW_COMPILE_WORKER_DISABLE_ENV] === "1") return undefined;
  // `@wcode/dynamic-workflow` 仅导出 ESM `"import"` 条件，使用 `import.meta.resolve` 解析真实入口 URL；
  // CJS 打包态 / SEA 下不可用时返回 undefined，自动回退主线程同步编译。
  if (typeof import.meta.resolve !== "function") return undefined;
  try {
    const entryUrl = import.meta.resolve("@wcode/dynamic-workflow");
    const projectionsUrl = import.meta.resolve("@wcode/dynamic-workflow/projections");
    if (!entryUrl.startsWith("file:") || !projectionsUrl.startsWith("file:")) return undefined;
    if (!existsSync(fileURLToPath(entryUrl)) || !existsSync(fileURLToPath(projectionsUrl))) {
      return undefined;
    }
    return { entryUrl, projectionsUrl };
  } catch {
    return undefined;
  }
}

function runSyncCompileDirect(
  scriptText: string,
  facadeDts?: string,
): CompiledDynamicWorkflowScript {
  const workflow = createWorkflowProgram(
    scriptText,
    facadeDts === undefined ? undefined : { facadeDts },
  );
  return compileProgramUncached(scriptText, workflow);
}

function settlePendingCompilesViaSyncFallback(): void {
  const queued = [...pendingCompileRequests.values()];
  pendingCompileRequests.clear();
  for (const item of queued) {
    syncFallbacks += 1;
    try {
      item.resolve(runSyncCompileDirect(item.scriptText, item.facadeDts));
    } catch (error) {
      item.reject(error);
    }
  }
}

function handleCompileWorkerFailure(failed: Worker): void {
  if (compileWorker === failed) {
    compileWorker = null;
    compileWorkerNeedsRestart = true;
  }
  settlePendingCompilesViaSyncFallback();
}

function ensureCompileWorker(): Worker | undefined {
  if (compileWorker !== null) return compileWorker;
  const urls = resolveCompileWorkerModuleUrls();
  if (urls === undefined) return undefined;
  try {
    if (compileWorkerNeedsRestart) {
      workerRestarts += 1;
      compileWorkerNeedsRestart = false;
    }
    const worker = new Worker(COMPILE_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: urls,
      stdout: true,
      stderr: true,
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    worker.on("message", (message: CompileWorkerResponse) => {
      const pending = pendingCompileRequests.get(message.id);
      if (pending === undefined) return;
      pendingCompileRequests.delete(message.id);
      if (pendingCompileRequests.size === 0) worker.unref();
      if (message.ok && message.compiled !== undefined) {
        pending.resolve(message.compiled);
        return;
      }
      if (message.kind === "compile_error") {
        pending.reject(new Error(message.message ?? "dynamic workflow compile failed"));
        return;
      }
      // Worker 内部基础设施异常：回退主线程同步编译，不阻断提交。
      syncFallbacks += 1;
      try {
        pending.resolve(runSyncCompileDirect(pending.scriptText, pending.facadeDts));
      } catch (error) {
        pending.reject(error);
      }
    });
    worker.on("error", () => {
      handleCompileWorkerFailure(worker);
    });
    worker.on("exit", () => {
      handleCompileWorkerFailure(worker);
    });
    worker.unref();
    compileWorker = worker;
    return worker;
  } catch {
    return undefined;
  }
}

function runInCompileWorkerOrFallback(
  scriptText: string,
  facadeDts?: string,
): Promise<CompiledDynamicWorkflowScript> {
  const worker = ensureCompileWorker();
  if (worker === undefined) {
    syncFallbacks += 1;
    return Promise.resolve().then(() => runSyncCompileDirect(scriptText, facadeDts));
  }
  workerOffloads += 1;
  const id = ++nextCompileReqId;
  return new Promise<CompiledDynamicWorkflowScript>((resolve, reject) => {
    if (pendingCompileRequests.size === 0) worker.ref();
    pendingCompileRequests.set(id, {
      scriptText,
      ...(facadeDts === undefined ? {} : { facadeDts }),
      resolve,
      reject,
    });
    try {
      worker.postMessage({ id, scriptText, facadeDts });
    } catch {
      pendingCompileRequests.delete(id);
      if (pendingCompileRequests.size === 0) worker.unref();
      handleCompileWorkerFailure(worker);
      syncFallbacks += 1;
      try {
        resolve(runSyncCompileDirect(scriptText, facadeDts));
      } catch (error) {
        reject(error);
      }
    }
  });
}

/**
 * 异步「编译一次」：
 * 1. 命中 SHA-256 LRU 缓存直接返回；
 * 2. 同键并发冷编译单飞去重（single-flight）；
 * 3. 冷脚本卸载至可复用 `worker_thread`，避免 novel 脚本阻塞 CLI 主线程事件循环；
 *    Worker 崩溃或不可用时自动回退主线程同步编译并在下次冷编译自动重启。
 */
export function compileOnceAsync(
  scriptText: string,
  options?: CompileOnceOptions,
): Promise<CompiledDynamicWorkflowScript> {
  const key = buildCompileOnceCacheKey(scriptText, options);
  const cached = readCachedCompile(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const existing = inFlightCompiles.get(key);
  if (existing !== undefined) return existing.then(cloneCompiledScript);

  cacheMisses += 1;
  const task = runInCompileWorkerOrFallback(scriptText, options?.facadeDts).then(
    (compiled) => {
      writeCachedCompile(key, compiled);
      inFlightCompiles.delete(key);
      return compiled;
    },
    (error) => {
      inFlightCompiles.delete(key);
      throw error;
    },
  );
  inFlightCompiles.set(key, task);
  return task.then(cloneCompiledScript);
}

/** 返回编译缓存与异步 Worker 统计快照（用于测试与诊断）。 */
export function getCompileOnceCacheStats(): CompileOnceCacheStats {
  return {
    hits: cacheHits,
    maxSize: WORKFLOW_COMPILE_CACHE_MAX,
    misses: cacheMisses,
    size: compiledScriptCache.size,
    syncFallbacks,
    workerOffloads,
    workerRestarts,
  };
}

/** 清空编译产物 LRU 缓存与计数器（测试隔离用）。 */
export function clearCompileOnceCache(): void {
  compiledScriptCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  workerOffloads = 0;
  syncFallbacks = 0;
  workerRestarts = 0;
}

/** 主动销毁后台编译 Worker（供进程退出或测试清理使用）。 */
export async function disposeWorkflowCompileWorker(): Promise<void> {
  const worker = compileWorker;
  compileWorker = null;
  compileWorkerNeedsRestart = false;
  if (worker !== null) {
    await worker.terminate().catch(() => undefined);
  }
}
