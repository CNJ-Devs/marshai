import { vi } from "vitest";

interface HostMessage {
  id?: string | number;
  method: string;
  params: Record<string, unknown>;
}

export function mockMcpHost(options: {
  capabilities?: Record<string, unknown>;
  context?: Record<string, unknown>;
  bootstrap?: Record<string, unknown>;
  silent?: boolean;
} = {}) {
  const origin = "https://host.example";
  const request = vi.fn((_method: string, _params: Record<string, unknown>): unknown => ({}));
  function send(data: Record<string, unknown>, from = origin) {
    window.dispatchEvent(new MessageEvent("message", {
      source: parent, origin: from, data: { jsonrpc: "2.0", ...data },
    }));
  }
  const postMessage = vi.fn(({ id, method, params }: HostMessage, _targetOrigin: string) => {
    if (options.silent) return;
    if (method === "ui/initialize") {
      send({ id, result: {
        protocolVersion: params.protocolVersion,
        hostCapabilities: options.capabilities ?? {},
        hostContext: options.context ?? {},
      } });
    } else if (method === "ui/notifications/initialized" && options.bootstrap) {
      send({ method: "ui/notifications/tool-result", params: { structuredContent: options.bootstrap } });
    } else if (id !== undefined && method) {
      try {
        send({ id, result: request(method, params) });
      } catch (error) {
        send({ id, error: { code: -32603, message: String(error) } });
      }
    }
  });
  const parent = { postMessage } as unknown as Window;
  vi.spyOn(window, "parent", "get").mockReturnValue(parent);
  return { postMessage, request, send, origin };
}
