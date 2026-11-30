/**
 * server-web-remote-control 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const serverWebRemoteControlModule = {
  id: "server-web-remote-control",
  requires: ["client", "rpc", "services", "shared", "web-remote-relay"],
  provides: ["server-web-remote-control"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
