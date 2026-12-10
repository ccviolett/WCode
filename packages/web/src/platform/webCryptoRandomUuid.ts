// 修复原因：非安全上下文（http + 非 localhost，例如内网域名/IP 直连 Web）下
// `crypto.randomUUID` 不存在，只有 `crypto.getRandomValues` 可用。
// 草稿会话预热在建会话前就会调用 randomUUID，缺失时抛
// `TypeError: crypto.randomUUID is not a function`，用户侧表现为
// 「发送失败，请稍后重试」→ 详情「草稿会话创建失败，请重试」，且请求根本不会到达 Server。
// 这里在应用启动最早期按 RFC 4122 v4 补齐，原生实现存在时不做任何改动。

interface CryptoWithOptionalRandomUuid {
  randomUUID?: () => string;
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

const webCrypto = globalThis.crypto as CryptoWithOptionalRandomUuid | undefined;

if (webCrypto && typeof webCrypto.randomUUID !== "function") {
  const toHex = (value: number) => value.toString(16).padStart(2, "0");
  Object.defineProperty(webCrypto, "randomUUID", {
    configurable: true,
    writable: true,
    value: () => {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      // version 4（随机）与 RFC 4122 variant（10xx）。
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      let hex = "";
      for (const byte of bytes) hex += toHex(byte);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}

export {};
