/**
 * Spec 001 / AC-012：TypeScript 编译器静态库 SourceFile 缓存与内容寻址 Program LRU 回归测试。
 *
 * 验证重点：
 *   1. 57 份静态 `TS_LIBS` 与 `FACADE_DTS` / `SNIPPET_FACADE_DTS` 的 `ts.SourceFile` 仅解析一次并在
 *      跨 `ts.createProgram` 调用间安全复用（与 `ts.getPreEmitDiagnostics` 一致，无跨脚本污染）；
 *   2. 交替编译合法脚本、类型错误脚本、自定义接口、typed ask 与 snippet facade，诊断与产物与冷编译逐条一致；
 *   3. SHA-256 `WorkflowProgram` LRU 缓存命中/未命中、LRU 刷新、容量驱逐与按 facade 键隔离。
 */

import ts from "typescript";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearWorkflowCompileCaches,
  collectDiagnostics,
  compileWorkflowScript,
  createWorkflowProgram,
  getWorkflowCompilerCacheStats,
  hashWorkflowCompileKey,
  WORKFLOW_PROGRAM_CACHE_MAX,
} from "../src/compiler/compile.js";
import {
  analyzeWorkflowScript,
  collectSites,
  FACADE_DTS,
  lowerWorkflow,
  SNIPPET_FACADE_DTS,
  synthesizeAskSchemas,
} from "../src/index.js";

describe("TS_LIBS and FACADE_DTS SourceFile reuse", () => {
  beforeEach(() => {
    clearWorkflowCompileCaches({ includeStaticLibs: true });
  });

  it("parses static stdlib and facade SourceFiles once and reuses them across distinct programs", () => {
    const first = createWorkflowProgram(`const a = agent("a");\nreturn await a.ask("step 1");`);
    const afterFirst = getWorkflowCompilerCacheStats();
    expect(afterFirst.staticLibParseCount).toBeGreaterThan(0);
    expect(afterFirst.staticLibSourceFileCount).toBe(afterFirst.staticLibParseCount);
    expect(afterFirst.facadeParseCount).toBe(1);
    expect(afterFirst.facadeSourceFileCount).toBe(1);

    // 连续编译 10 份互不相同的 novel 脚本：静态库与默认 facade 解析计数绝对不再增长。
    for (let i = 0; i < 10; i++) {
      const script = [
        `interface Out${i} { count: number; items: string[] }`,
        `const a = agent("worker-${i}");`,
        `const res = await a.ask<Out${i}>("run ${i}");`,
        `return res.count + res.items.length;`,
      ].join("\n");
      const workflow = createWorkflowProgram(script);
      expect(ts.getPreEmitDiagnostics(workflow.program)).toEqual([]);
      expect(collectDiagnostics(workflow.program)).toEqual([]);
      expect(workflow.program).not.toBe(first.program);
    }

    const afterNovel = getWorkflowCompilerCacheStats();
    expect(afterNovel.staticLibParseCount).toBe(afterFirst.staticLibParseCount);
    expect(afterNovel.facadeParseCount).toBe(1);

    // 切换到 SNIPPET_FACADE_DTS 只多解析 1 次 facade，仍不重解析任何静态库。
    const snippetWorkflow = createWorkflowProgram(`return await files.glob("*.ts");`, {
      facadeDts: SNIPPET_FACADE_DTS,
    });
    expect(ts.getPreEmitDiagnostics(snippetWorkflow.program)).toEqual([]);
    const afterSnippet = getWorkflowCompilerCacheStats();
    expect(afterSnippet.staticLibParseCount).toBe(afterFirst.staticLibParseCount);
    expect(afterSnippet.facadeParseCount).toBe(2);
    expect(afterSnippet.facadeSourceFileCount).toBe(2);

    // 再次切换回默认 FACADE_DTS 与 SNIPPET_FACADE_DTS：零新增解析。
    createWorkflowProgram(`return await files.read("README.md");`, {
      facadeDts: SNIPPET_FACADE_DTS,
    });
    createWorkflowProgram(`return await agent("b").ask("go");`);
    const afterReuse = getWorkflowCompilerCacheStats();
    expect(afterReuse.staticLibParseCount).toBe(afterFirst.staticLibParseCount);
    expect(afterReuse.facadeParseCount).toBe(2);
  });

  it("produces identical pre-emit diagnostics, schemas and lowering across alternating valid/invalid scripts", () => {
    const cases = [
      {
        name: "clean-typed",
        script: `interface Plan { steps: string[]; ok: boolean }\nconst p = await agent("lead").ask<Plan>("plan");\nreturn p.steps.length;`,
        expectOk: true,
      },
      {
        name: "type-mismatch",
        script: `const x: number = "wrong";\nreturn x;`,
        expectOk: false,
      },
      {
        name: "strict-null-find",
        script: `const xs: string[] = [];\nconst hit = xs.find((s) => s.length > 0);\nreturn hit.length;`,
        expectOk: false,
      },
      {
        name: "banned-process",
        script: `return process.cwd();`,
        expectOk: false,
      },
      {
        name: "clean-map-set-es2022",
        script: `const m = new Map<string, number>([["a", 1]]);\nconst xs = [1, 2, 3];\nreturn (m.get("a") ?? 0) + (xs.at(-1) ?? 0);`,
        expectOk: true,
      },
    ];

    // 先收集冷编译基线（每条之前都清空静态库缓存）。
    const baseline = cases.map((item) => {
      clearWorkflowCompileCaches({ includeStaticLibs: true });
      const workflow = createWorkflowProgram(item.script);
      const diagnostics = collectDiagnostics(workflow.program);
      const preEmitCodes = ts.getPreEmitDiagnostics(workflow.program).map((d) => d.code);
      const table = collectSites(workflow);
      const schemas = item.expectOk ? synthesizeAskSchemas(workflow, table).schemas : undefined;
      const lowered = item.expectOk ? lowerWorkflow(workflow, table).code : undefined;
      return { diagnostics, preEmitCodes, schemas, lowered };
    });

    // 清空缓存后连续交替执行 3 轮（充分复用静态 SourceFile），逐条比对与冷基线完全一致。
    clearWorkflowCompileCaches({ includeStaticLibs: true });
    for (let round = 0; round < 3; round++) {
      // 清 Program LRU 但保留静态库 SourceFile 缓存，迫使每轮都重建 ts.Program 复用同一批 SourceFile。
      clearWorkflowCompileCaches({ includeStaticLibs: false });
      for (let idx = 0; idx < cases.length; idx++) {
        const item = cases[idx]!;
        const expected = baseline[idx]!;
        const workflow = createWorkflowProgram(item.script);
        expect(collectDiagnostics(workflow.program)).toEqual(expected.diagnostics);
        expect(ts.getPreEmitDiagnostics(workflow.program).map((d) => d.code)).toEqual(
          expected.preEmitCodes,
        );
        if (item.expectOk) {
          const table = collectSites(workflow);
          expect(synthesizeAskSchemas(workflow, table).schemas).toEqual(expected.schemas);
          expect(lowerWorkflow(workflow, table).code).toEqual(expected.lowered);
        }
      }
    }
  });
});

describe("SHA-256 WorkflowProgram LRU cache", () => {
  beforeEach(() => {
    clearWorkflowCompileCaches();
  });

  it("hits on repeated identical script+facade and isolates different facades or extra keys", () => {
    const script = `const a = agent("a");\nreturn await a.ask("hi");`;
    expect(hashWorkflowCompileKey(script)).toBe(hashWorkflowCompileKey(script, FACADE_DTS));
    expect(hashWorkflowCompileKey(script, FACADE_DTS)).not.toBe(
      hashWorkflowCompileKey(script, SNIPPET_FACADE_DTS),
    );
    expect(hashWorkflowCompileKey(script, FACADE_DTS, "k1")).not.toBe(
      hashWorkflowCompileKey(script, FACADE_DTS, "k2"),
    );

    const p1 = createWorkflowProgram(script);
    const p2 = createWorkflowProgram(script);
    expect(p2).toBe(p1);
    const stats = getWorkflowCompilerCacheStats();
    expect(stats.programCacheMisses).toBe(1);
    expect(stats.programCacheHits).toBe(1);

    // 同一脚本走 snippet facade 必须不命中默认 facade 缓存。
    const snippet = createWorkflowProgram(script, { facadeDts: SNIPPET_FACADE_DTS });
    expect(snippet).not.toBe(p1);
    expect(collectDiagnostics(snippet.program).length).toBeGreaterThan(0);
    expect(collectDiagnostics(p1.program)).toEqual([]);
  });

  it("evicts least-recently-used programs beyond capacity while retaining hot entries", () => {
    const hotScript = `return "hot-entry";`;
    const hot = createWorkflowProgram(hotScript);

    // 写入满容量减 1 个其他脚本后触摸 hotScript，使其成为最新；再写入 5 个新脚本应保留 hotScript。
    for (let i = 0; i < WORKFLOW_PROGRAM_CACHE_MAX - 1; i++) {
      createWorkflowProgram(`return "cold-${i}";`);
    }
    expect(createWorkflowProgram(hotScript)).toBe(hot);
    for (let i = WORKFLOW_PROGRAM_CACHE_MAX - 1; i < WORKFLOW_PROGRAM_CACHE_MAX + 4; i++) {
      createWorkflowProgram(`return "cold-${i}";`);
    }

    const stats = getWorkflowCompilerCacheStats();
    expect(stats.programCacheSize).toBeLessThanOrEqual(WORKFLOW_PROGRAM_CACHE_MAX);
    expect(createWorkflowProgram(hotScript)).toBe(hot);
  });

  it("remains consistent under concurrent interleaved analyze and compile calls", async () => {
    const scripts = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? `const a = agent("a-${i}");\nreturn await a.ask("job ${i}");`
        : `const bad${i}: number = "err-${i}";\nreturn bad${i};`,
    );

    const results = await Promise.all(
      scripts.flatMap((script) => [
        Promise.resolve().then(() => analyzeWorkflowScript(script)),
        Promise.resolve().then(() => compileWorkflowScript(script)),
        Promise.resolve().then(() => analyzeWorkflowScript(script)),
      ]),
    );

    for (let i = 0; i < scripts.length; i++) {
      const a1 = results[i * 3]!;
      const c1 = results[i * 3 + 1]!;
      const a2 = results[i * 3 + 2]!;
      const expectedOk = i % 2 === 0;
      expect(a1.ok).toBe(expectedOk);
      expect(c1.ok).toBe(expectedOk);
      expect(a2.ok).toBe(expectedOk);
      expect(a1.diagnostics).toEqual(a2.diagnostics);
    }
  });
});
