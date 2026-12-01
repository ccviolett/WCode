// ============================================================
// Workflow script analysis - SHA-256 LRU 缓存与异步冷编译 Worker 共享入口
// ============================================================
//
// resolveInput / prepareApproval / handler / SaveWorkflow / AmendWorkflow / FillWorkflowHole
// 会在一次或并发多次调用链上反复分析同一段脚本。旧版单槽 `lastAnalysis` 在多工作流并发交错时
// 会 100% 抖动失活；改为 64 槽 SHA-256 内容寻址 LRU 缓存（按脚本 + facade + modelBindings +
// 选项分键）后，跨阶段与并发复用零重复编译。
//
// 同时提供 `analyzeScriptAsync`：冷脚本编译卸载到可复用的专用 `worker_thread`（含单飞去重、
// 崩溃自动重启与不可用时的主线程同步回退），同步 `analyzeScript` 保持向后兼容。

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { analyzeWorkflowScript, FACADE_DTS, type AnalyzeResult } from "@wcode/dynamic-workflow";

/** 分析结果 LRU 容量上限（覆盖单会话高并发交错的脚本模板与变体）。 */
export const WORKFLOW_ANALYSIS_CACHE_MAX = 64;

/** 显式关闭编译 Worker、强制走主线程同步分析的环境变量开关（排障与回归测试用）。 */
export const WORKFLOW_COMPILE_WORKER_DISABLE_ENV = "WCODE_DWF_COMPILE_WORKER_DISABLE";

/** {@link analyzeScript} / {@link analyzeScriptAsync} 的可选缓存键维度。 */
export interface AnalyzeScriptOptions {
  /** 参与缓存键计算的 facade 文本；缺省取内置 {@link FACADE_DTS}。 */
  facadeDts?: string;
  /** 参与缓存键计算的脚本模型绑定表（规范化排序后哈希）。 */
  modelBindings?: Readonly<Record<string, string>>;
  /** 预留扩展选项键。 */
  optionsKey?: string;
}

/** 供回归测试与监控观测的分析缓存统计快照。 */
export interface AnalyzeScriptCacheStats {
  hits: number;
  maxSize: number;
  misses: number;
  size: number;
  syncFallbacks: number;
  workerOffloads: number;
  workerRestarts: number;
}

const DEFAULT_FACADE_HASH = createHash("sha256").update(FACADE_DTS, "utf8").digest("hex");

const analysisCache = new Map<string, AnalyzeResult>();
const inFlightAnalysis = new Map<string, Promise<AnalyzeResult>>();

let cacheHits = 0;
let cacheMisses = 0;
let workerOffloads = 0;
let syncFallbacks = 0;
let workerRestarts = 0;

/** 按脚本正文 + facade + 排序后的 modelBindings + 扩展选项生成 SHA-256 缓存键。 */
export function buildAnalyzeScriptCacheKey(script: string, options?: AnalyzeScriptOptions): string {
  const facadeDts = options?.facadeDts;
  const facadeHash =
    facadeDts === undefined || facadeDts === FACADE_DTS
      ? DEFAULT_FACADE_HASH
      : createHash("sha256").update(facadeDts, "utf8").digest("hex");
  const hash = createHash("sha256");
  hash.update(script, "utf8");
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

function readCachedAnalysis(key: string): AnalyzeResult | undefined {
  const cached = analysisCache.get(key);
  if (cached === undefined) return undefined;
  analysisCache.delete(key);
  analysisCache.set(key, cached);
  cacheHits += 1;
  return cached;
}

function writeCachedAnalysis(key: string, result: AnalyzeResult): void {
  if (analysisCache.has(key)) {
    analysisCache.delete(key);
  } else if (analysisCache.size >= WORKFLOW_ANALYSIS_CACHE_MAX) {
    const oldest = analysisCache.keys().next().value;
    if (oldest !== undefined) analysisCache.delete(oldest);
  }
  analysisCache.set(key, result);
}

/** 编译并分析一段 workflow 脚本，命中 SHA-256 LRU 缓存时直接返回。 */
export function analyzeScript(script: string, options?: AnalyzeScriptOptions): AnalyzeResult {
  const key = buildAnalyzeScriptCacheKey(script, options);
  const cached = readCachedAnalysis(key);
  if (cached !== undefined) return cached;

  cacheMisses += 1;
  const result = analyzeWorkflowScript(script);
  writeCachedAnalysis(key, result);
  return result;
}

interface PendingWorkerRequest {
  script: string;
  resolve: (result: AnalyzeResult) => void;
  reject: (error: unknown) => void;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: AnalyzeResult;
  error?: string;
}

const ANALYSIS_WORKER_SOURCE = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
if (!parentPort) {
  throw new Error("workflow analysis worker started without parentPort");
}
let modulePromise;
const loadApi = () => {
  if (!modulePromise) modulePromise = import(workerData.entryUrl);
  return modulePromise;
};
parentPort.on("message", async (message) => {
  try {
    const api = await loadApi();
    const result = api.analyzeWorkflowScript(message.script);
    parentPort.postMessage({ id: message.id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

let analysisWorker: Worker | null = null;
let analysisWorkerNeedsRestart = false;
let nextRequestId = 0;
const pendingRequests = new Map<number, PendingWorkerRequest>();

function resolveDynamicWorkflowEntryUrl(): string | undefined {
  if (process.env[WORKFLOW_COMPILE_WORKER_DISABLE_ENV] === "1") return undefined;
  // `@wcode/dynamic-workflow` 仅导出 ESM `"import"` 条件，使用 `import.meta.resolve` 直接解析为 file URL；
  // 打包态 CJS（wcode.cjs / SEA）无 `import.meta.resolve` 或无独立磁盘入口时返回 undefined 并自动回退主线程同步编译。
  if (typeof import.meta.resolve !== "function") return undefined;
  try {
    const resolvedUrl = import.meta.resolve("@wcode/dynamic-workflow");
    if (!resolvedUrl.startsWith("file:")) return undefined;
    if (!existsSync(fileURLToPath(resolvedUrl))) return undefined;
    return resolvedUrl;
  } catch {
    return undefined;
  }
}

function settlePendingViaSyncFallback(): void {
  const queued = [...pendingRequests.values()];
  pendingRequests.clear();
  for (const item of queued) {
    syncFallbacks += 1;
    try {
      item.resolve(analyzeWorkflowScript(item.script));
    } catch (error) {
      item.reject(error);
    }
  }
}

function handleWorkerFailure(failed: Worker): void {
  if (analysisWorker === failed) {
    analysisWorker = null;
    analysisWorkerNeedsRestart = true;
  }
  settlePendingViaSyncFallback();
}

function ensureAnalysisWorker(): Worker | undefined {
  if (analysisWorker !== null) return analysisWorker;
  const entryUrl = resolveDynamicWorkflowEntryUrl();
  if (entryUrl === undefined) return undefined;
  try {
    if (analysisWorkerNeedsRestart) {
      workerRestarts += 1;
      analysisWorkerNeedsRestart = false;
    }
    const worker = new Worker(ANALYSIS_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: { entryUrl },
      stdout: true,
      stderr: true,
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    worker.on("message", (message: WorkerResponse) => {
      const pending = pendingRequests.get(message.id);
      if (pending === undefined) return;
      pendingRequests.delete(message.id);
      if (pendingRequests.size === 0) worker.unref();
      if (message.ok && message.result !== undefined) {
        pending.resolve(message.result);
      } else {
        // Worker 内部执行失败时回退主线程同步分析，保证调用方不因 Worker 故障中断。
        syncFallbacks += 1;
        try {
          pending.resolve(analyzeWorkflowScript(pending.script));
        } catch (error) {
          pending.reject(error);
        }
      }
    });
    worker.on("error", () => {
      handleWorkerFailure(worker);
    });
    worker.on("exit", () => {
      handleWorkerFailure(worker);
    });
    worker.unref();
    analysisWorker = worker;
    return worker;
  } catch {
    return undefined;
  }
}

function runInAnalysisWorkerOrFallback(script: string): Promise<AnalyzeResult> {
  const worker = ensureAnalysisWorker();
  if (worker === undefined) {
    syncFallbacks += 1;
    return Promise.resolve().then(() => analyzeWorkflowScript(script));
  }
  workerOffloads += 1;
  const id = ++nextRequestId;
  return new Promise<AnalyzeResult>((resolve, reject) => {
    if (pendingRequests.size === 0) worker.ref();
    pendingRequests.set(id, { script, resolve, reject });
    try {
      worker.postMessage({ id, script });
    } catch {
      pendingRequests.delete(id);
      if (pendingRequests.size === 0) worker.unref();
      handleWorkerFailure(worker);
      syncFallbacks += 1;
      try {
        resolve(analyzeWorkflowScript(script));
      } catch (error) {
        reject(error);
      }
    }
  });
}

/**
 * 异步编译并分析一段 workflow 脚本：
 * 1. 命中 SHA-256 LRU 缓存直接返回；
 * 2. 同键并发冷编译单飞去重（single-flight）；
 * 3. 冷脚本卸载至可复用 `worker_thread`，Worker 不可用或崩溃时自动回退主线程同步分析并在下次冷编译自动重启。
 */
export function analyzeScriptAsync(
  script: string,
  options?: AnalyzeScriptOptions,
): Promise<AnalyzeResult> {
  const key = buildAnalyzeScriptCacheKey(script, options);
  const cached = readCachedAnalysis(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const existing = inFlightAnalysis.get(key);
  if (existing !== undefined) return existing;

  cacheMisses += 1;
  const task = runInAnalysisWorkerOrFallback(script).then(
    (result) => {
      writeCachedAnalysis(key, result);
      inFlightAnalysis.delete(key);
      return result;
    },
    (error) => {
      inFlightAnalysis.delete(key);
      throw error;
    },
  );
  inFlightAnalysis.set(key, task);
  return task;
}

/** 返回分析缓存与异步 Worker 统计快照（用于测试与诊断）。 */
export function getAnalyzeScriptCacheStats(): AnalyzeScriptCacheStats {
  return {
    hits: cacheHits,
    maxSize: WORKFLOW_ANALYSIS_CACHE_MAX,
    misses: cacheMisses,
    size: analysisCache.size,
    syncFallbacks,
    workerOffloads,
    workerRestarts,
  };
}

/** 清空分析 LRU 缓存与计数器（测试隔离用）。 */
export function clearAnalyzeScriptCache(): void {
  analysisCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  workerOffloads = 0;
  syncFallbacks = 0;
  workerRestarts = 0;
}

/** 主动销毁后台分析编译 Worker（供进程退出或测试清理使用）。 */
export async function disposeWorkflowAnalysisWorker(): Promise<void> {
  const worker = analysisWorker;
  analysisWorker = null;
  analysisWorkerNeedsRestart = false;
  if (worker !== null) {
    await worker.terminate().catch(() => undefined);
  }
}
