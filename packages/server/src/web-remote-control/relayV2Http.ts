import {
  WEB_REMOTE_CONTROL_RELAY_V2_HTTP,
  WebRemoteControlV2ConnectionError,
  parseWebRemoteControlRelayV2HttpResponse,
  type WebRemoteControlRelayV2Device,
  type WebRemoteControlRelayV2HttpOperation,
  type WebRemoteControlRelayV2HttpRequest,
  type WebRemoteControlRelayV2HttpResponse,
  type WebRemoteControlRelayV2Token,
} from "@wcode/shared/web-remote-relay";

export interface RelayV2HttpClient {
  register(
    deviceMid: string,
    jwt: string,
    signal: AbortSignal,
  ): Promise<WebRemoteControlRelayV2Device>;
  list(jwt: string, signal: AbortSignal): Promise<WebRemoteControlRelayV2Device[]>;
  delete(deviceSid: string, jwt: string, signal: AbortSignal): Promise<void>;
  token(jwt: string, signal: AbortSignal): Promise<WebRemoteControlRelayV2Token>;
}

function buildClientLanguageHeader(language: string | undefined): Record<string, string> {
  const trimmed = language?.trim();
  if (!trimmed || !/^[\x20-\x7e]+$/.test(trimmed)) {
    return {};
  }
  return { "X-Client-Language": trimmed };
}

/**
 * 独立 Server 直连 Relay V2 的 Node fetch 客户端；
 * 不经由触发全局登出的业务 API 客户端，也不在错误或日志中暴露 JWT / token 正文。
 */
export function createRelayV2HttpClient(options: {
  endpointOrigin: string;
  fetcher?: typeof fetch;
  getClientLanguage?: () => Promise<string | undefined>;
}): RelayV2HttpClient {
  const fetcher = options.fetcher ?? fetch;

  async function request<K extends WebRemoteControlRelayV2HttpOperation>(
    operation: K,
    body: WebRemoteControlRelayV2HttpRequest<K>,
    jwt: string,
    signal: AbortSignal,
  ): Promise<WebRemoteControlRelayV2HttpResponse<K>> {
    const { method, path } = WEB_REMOTE_CONTROL_RELAY_V2_HTTP[operation];
    const language = await options.getClientLanguage?.().catch(() => undefined);
    try {
      const response = await fetcher(new URL(path, options.endpointOrigin), {
        method,
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
          ...buildClientLanguageHeader(language),
        },
        body: method === "GET" ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        redirect: "error",
      });
      if (response.status === 401) {
        throw new WebRemoteControlV2ConnectionError("auth-required", false);
      }
      if (!response.ok) {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", response.status >= 500);
      }
      const responseText = await response.text();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(responseText);
      } catch {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
      }
      const parsed = parseWebRemoteControlRelayV2HttpResponse(operation, parsedJson);
      if (!parsed || parsed.code !== 0) {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
      }
      return parsed;
    } catch (error) {
      if (error instanceof WebRemoteControlV2ConnectionError) {
        throw error;
      }
      throw new WebRemoteControlV2ConnectionError("relay-unavailable", true);
    }
  }

  return {
    async register(deviceMid, jwt, signal) {
      const response = await request("register", { device_mid: deviceMid }, jwt, signal);
      if (response.code !== 0 || !response.data) {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
      }
      return response.data;
    },
    async list(jwt, signal) {
      const response = await request("list", {}, jwt, signal);
      if (response.code !== 0 || !response.data) {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
      }
      return response.data;
    },
    async delete(deviceSid, jwt, signal) {
      await request("delete", { device_sid: deviceSid }, jwt, signal);
    },
    async token(jwt, signal) {
      const response = await request("token", { role: "device" }, jwt, signal);
      if (response.code !== 0 || !response.data) {
        throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
      }
      return response.data;
    },
  };
}
