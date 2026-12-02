// 由各 bundler 通过 define 注入，避免运行时 JSON import 的跨 bundler 兼容问题。
// 非构建环境（如 e2e 测试的 mocha）下 define 不存在，
// 用 typeof 检查 + fallback 避免 ReferenceError。
declare const __WCODE_VERSION__: string;
declare const __WCODE_COMMIT__: string;
declare const __WCODE_BUILD_TIME__: string;

export const WCODE_VERSION: string =
  typeof __WCODE_VERSION__ !== "undefined" ? __WCODE_VERSION__ : "0.0.0-dev";
export const WCODE_COMMIT: string =
  typeof __WCODE_COMMIT__ !== "undefined" ? __WCODE_COMMIT__ : "unknown";
export const WCODE_BUILD_TIME: string =
  typeof __WCODE_BUILD_TIME__ !== "undefined" ? __WCODE_BUILD_TIME__ : "unknown";

/**
 * 修复原因：本仓库发行号采用 `<upstream-semver>-wcode.<N>`（如 `4.0.0-wcode.1`）以对齐官方大版本并避免与官方
 * patch/minor 撞号，但官方 `zcode.z.ai` 网关（尤其 `/remote/v4?app_version=...` 静态目录路由）按官方精确版本号
 * 匹配，传入含派生后缀的版本号会返回 404 Not Found。
 * 统一在此剥离预发布/派生后缀与构建元数据，还原上游核心版本号（如 `4.0.0`）；开发占位 `0.0.0-dev` 或非法格式返回 `undefined`。
 */
export function resolveUpstreamWCodeVersion(version: string | undefined): string | undefined {
  const normalized = version?.trim().replace(/^v/i, "");
  if (!normalized) {
    return undefined;
  }
  const match = normalized.match(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) {
    return undefined;
  }
  const core = `${match[1]}.${match[2]}.${match[3]}`;
  return core === "0.0.0" ? undefined : core;
}

/** 面向官方 `zcode.z.ai` / BigModel / Z.ai 外部接口上报的上游对齐版本号（如 `4.0.0-wcode.1` -> `4.0.0`）。 */
export const WCODE_UPSTREAM_VERSION: string =
  resolveUpstreamWCodeVersion(WCODE_VERSION) ?? WCODE_VERSION;
