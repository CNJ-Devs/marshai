import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LegionTag } from "../legion/types.js";
import type { TaskKind, TaskStatus } from "../types.js";
import { loadDashboardHtml } from "./html.js";
import type { LogReadMode } from "./log-reader.js";
import {
  LEGION_RAW_FILES,
  type MarshaiDashboardService,
  type LegionActionRequest,
  type LegionRawFileKind,
} from "./service.js";

const VALID_STATUSES = new Set<string>([
  "all",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

const VALID_KINDS = new Set<string>(["run", "resume", "review"]);
const VALID_LOG_MODES = new Set<string>(["timeline", "raw", "both"]);
const VALID_LEGION_RAW = new Set<string>(LEGION_RAW_FILES);
const VALID_LEGION_TAGS = new Set<string>(["done", "checkpoint", "stall", "quota"]);
const MAX_POST_BODY_BYTES = 256 * 1024;

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface MarshaiHttpUiServerOptions {
  service: MarshaiDashboardService;
  host?: string;
  port?: number;
  htmlLoader?: () => string;
}

export interface RunningHttpUiServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function isValidPort(raw: string): boolean {
  if (!/^\d{1,5}$/.test(raw)) return false;
  const n = Number.parseInt(raw, 10);
  return n >= 1 && n <= 65535;
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const match = /^(\[::1\])(?::(\d{1,5}))?$/.exec(trimmed);
    if (!match) return false;
    return match[2] === undefined || isValidPort(match[2]);
  }
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/.exec(trimmed);
  if (!match) return false;
  return match[2] === undefined || isValidPort(match[2]);
}

function isAllowedLoopbackOrigin(raw: string, listeningPort: number): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return false;
    if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    const effectivePort = parsed.port || "80";
    return effectivePort === String(listeningPort);
  } catch {
    return false;
  }
}

function isAllowedSameOriginPost(req: http.IncomingMessage, listeningPort: number): boolean {
  const origin = req.headers.origin;
  if (origin) return isAllowedLoopbackOrigin(origin, listeningPort);
  const referer = req.headers.referer;
  if (referer) return isAllowedLoopbackOrigin(referer, listeningPort);
  return true;
}

function isAllowedQuotaGet(req: http.IncomingMessage, listeningPort: number): boolean {
  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string") {
    const normalized = secFetchSite.trim().toLowerCase();
    if (normalized !== "same-origin" && normalized !== "none") {
      return false;
    }
  }
  const origin = req.headers.origin;
  if (origin && !isAllowedLoopbackOrigin(origin, listeningPort)) {
    return false;
  }
  const referer = req.headers.referer;
  if (referer && !isAllowedLoopbackOrigin(referer, listeningPort)) {
    return false;
  }
  return true;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overflowed = false;
    req.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      total += chunk.length;
      if (total > MAX_POST_BODY_BYTES) {
        overflowed = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (overflowed) {
        reject(new Error("Payload too large: body exceeds 256 KB limit."));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    });
    req.on("error", reject);
  });
}

function parseIntParam(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) return undefined;
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) ? num : undefined;
}

/** Creates a loopback-only HTTP server serving the shared MarshAI dashboard UI and JSON API. */
export async function startDashboardHttpServer(
  options: MarshaiHttpUiServerOptions
): Promise<RunningHttpUiServer> {
  const host = options.host ?? "127.0.0.1";
  if (!ALLOWED_LOOPBACK_HOSTS.has(host.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback bind host "${host}". MarshAI UI is restricted to 127.0.0.1, localhost, or ::1.`
    );
  }
  const port = options.port ?? 4318;
  const loadHtml = options.htmlLoader ?? loadDashboardHtml;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: "Forbidden host header." });
        return;
      }

      const method = req.method ?? "GET";
      if (method === "POST") {
        const boundPort = (server.address() as AddressInfo | null)?.port ?? port;
        if (!isAllowedSameOriginPost(req, boundPort)) {
          sendJson(res, 403, { error: "Forbidden cross-origin POST request." });
          return;
        }
      }
      const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const pathname = parsedUrl.pathname;

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = loadHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          mode: "http",
          editor_scheme: options.service.getEditorScheme(),
          can_mutate_legions: options.service.canMutateLegions(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/commanders") {
        sendJson(res, 200, options.service.listCommanders());
        return;
      }

      if (method === "GET" && pathname === "/api/tasks") {
        const rawStatus = parsedUrl.searchParams.get("status");
        const status =
          rawStatus && VALID_STATUSES.has(rawStatus)
            ? (rawStatus as TaskStatus | "all")
            : "all";
        const data = options.service.listTasks({
          status,
          executor: parsedUrl.searchParams.get("executor") ?? undefined,
          cwd: parsedUrl.searchParams.get("cwd") ?? undefined,
          query: parsedUrl.searchParams.get("query") ?? undefined,
          limit: parseIntParam(parsedUrl.searchParams.get("limit")),
        });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/task/detail") {
        const taskId = parsedUrl.searchParams.get("task_id") ?? "";
        const data = options.service.getTaskDetail(taskId);
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/task/log") {
        const taskId = parsedUrl.searchParams.get("task_id") ?? "";
        const rawMode = parsedUrl.searchParams.get("mode");
        const mode: LogReadMode =
          rawMode && VALID_LOG_MODES.has(rawMode) ? (rawMode as LogReadMode) : "both";
        const data = options.service.getTaskLog({
          taskId,
          mode,
          cursorByte: parseIntParam(parsedUrl.searchParams.get("cursor_byte")),
          beforeByte: parseIntParam(parsedUrl.searchParams.get("before_byte")),
          maxBytes: parseIntParam(parsedUrl.searchParams.get("max_bytes")),
        });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/task/diff") {
        const taskId = parsedUrl.searchParams.get("task_id") ?? "";
        const data = options.service.getTaskDiff(
          taskId,
          parseIntParam(parsedUrl.searchParams.get("max_diff_bytes"))
        );
        sendJson(res, 200, data);
        return;
      }

      const taskRoute = /^\/api\/tasks\/([^/]+)(\/log|\/diff|\/cancel)?$/.exec(pathname);
      if (taskRoute) {
        let taskId: string;
        try {
          taskId = decodeURIComponent(taskRoute[1] ?? "");
        } catch {
          sendJson(res, 400, { error: "Invalid task_id encoding." });
          return;
        }
        const sub = taskRoute[2] ?? "";

        if (method === "GET" && !sub) {
          const data = options.service.getTaskDetail(taskId);
          sendJson(res, 200, data);
          return;
        }
        if (method === "GET" && sub === "/log") {
          const rawMode = parsedUrl.searchParams.get("mode");
          const mode: LogReadMode =
            rawMode && VALID_LOG_MODES.has(rawMode) ? (rawMode as LogReadMode) : "both";
          const data = options.service.getTaskLog({
            taskId,
            mode,
            cursorByte: parseIntParam(parsedUrl.searchParams.get("cursor_byte")),
            beforeByte: parseIntParam(parsedUrl.searchParams.get("before_byte")),
            maxBytes: parseIntParam(parsedUrl.searchParams.get("max_bytes")),
          });
          sendJson(res, 200, data);
          return;
        }
        if (method === "GET" && sub === "/diff") {
          const data = options.service.getTaskDiff(
            taskId,
            parseIntParam(parsedUrl.searchParams.get("max_diff_bytes"))
          );
          sendJson(res, 200, data);
          return;
        }
        if (method === "POST" && sub === "/cancel") {
          sendJson(res, 409, {
            error:
              "Cancel is only supported from the owning MarshAI MCP Server process. Use marshai_cancel in your Commander host.",
          });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/stats") {
        const rawKind = parsedUrl.searchParams.get("kind");
        const kind = rawKind && VALID_KINDS.has(rawKind) ? (rawKind as TaskKind) : undefined;
        const data = options.service.getStats({
          since: parsedUrl.searchParams.get("since") ?? undefined,
          executor: parsedUrl.searchParams.get("executor") ?? undefined,
          kind,
          cwd: parsedUrl.searchParams.get("cwd") ?? undefined,
        });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/executors") {
        const checkHealth = parsedUrl.searchParams.get("check_health") === "true";
        const force = parsedUrl.searchParams.get("force") === "true";
        const data = await options.service.getExecutors({ checkHealth, force });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/quotas") {
        const boundPort = (server.address() as AddressInfo | null)?.port ?? port;
        if (!isAllowedQuotaGet(req, boundPort)) {
          sendJson(res, 403, { error: "Forbidden cross-origin quota request." });
          return;
        }
        const rawForce = parsedUrl.searchParams.get("force");
        const force = rawForce === "true" || rawForce === "1";
        const data = await options.service.getQuotas({ force });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/legions") {
        const data = options.service.listLegions(
          parseIntParam(parsedUrl.searchParams.get("limit"))
        );
        sendJson(res, 200, data);
        return;
      }

      if (method === "POST" && pathname === "/api/legions/action") {
        const ct = (req.headers["content-type"] ?? "").toLowerCase();
        if (!ct.includes("application/json")) {
          sendJson(res, 415, { error: "Expected Content-Type: application/json." });
          return;
        }
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (!body || typeof body.action !== "string") {
          sendJson(res, 400, { error: "Invalid legion action payload: missing action." });
          return;
        }
        try {
          const data = await options.service.runLegionAction(body as unknown as LegionActionRequest);
          sendJson(res, 200, data);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.includes("read-only mode")
            ? 409
            : message.includes("not found")
              ? 404
              : message.startsWith("Invalid ") ||
                  message.includes("requires") ||
                  message.includes("Refusing") ||
                  message.includes("not allowed")
                ? 400
                : 500;
          sendJson(res, status, { error: message });
        }
        return;
      }

      if (method === "GET" && pathname === "/api/legion/overview") {
        const legionId = parsedUrl.searchParams.get("legion_id") ?? "";
        const data = options.service.getLegionOverview(legionId);
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/legion/board") {
        const legionId = parsedUrl.searchParams.get("legion_id") ?? "";
        const rawTag = parsedUrl.searchParams.get("tag");
        const tag =
          rawTag && VALID_LEGION_TAGS.has(rawTag) ? (rawTag as LegionTag) : undefined;
        const data = options.service.getLegionBoard(legionId, {
          channel: parsedUrl.searchParams.get("channel") ?? undefined,
          sinceSeq: parseIntParam(parsedUrl.searchParams.get("since_seq")),
          author: parsedUrl.searchParams.get("author") ?? undefined,
          query: parsedUrl.searchParams.get("query") ?? undefined,
          tag,
          limit: parseIntParam(parsedUrl.searchParams.get("limit")),
        });
        sendJson(res, 200, data);
        return;
      }

      if (method === "GET" && pathname === "/api/legion/raw") {
        const legionId = parsedUrl.searchParams.get("legion_id") ?? "";
        const rawFile = parsedUrl.searchParams.get("file") ?? "members";
        if (!VALID_LEGION_RAW.has(rawFile)) {
          sendJson(res, 400, { error: `Invalid legion raw file "${rawFile}".` });
          return;
        }
        const data = options.service.getLegionRaw(legionId, rawFile as LegionRawFileKind);
        sendJson(res, 200, data);
        return;
      }

      const legionRoute = /^\/api\/legions\/([^/]+)\/(overview|board|raw)$/.exec(pathname);
      if (legionRoute && method === "GET") {
        let legionId: string;
        try {
          legionId = decodeURIComponent(legionRoute[1] ?? "");
        } catch {
          sendJson(res, 400, { error: "Invalid legion_id encoding." });
          return;
        }
        const sub = legionRoute[2];
        if (sub === "overview") {
          const data = options.service.getLegionOverview(legionId);
          sendJson(res, 200, data);
          return;
        }
        if (sub === "board") {
          const rawTag = parsedUrl.searchParams.get("tag");
          const tag =
            rawTag && VALID_LEGION_TAGS.has(rawTag) ? (rawTag as LegionTag) : undefined;
          const data = options.service.getLegionBoard(legionId, {
            channel: parsedUrl.searchParams.get("channel") ?? undefined,
            sinceSeq: parseIntParam(parsedUrl.searchParams.get("since_seq")),
            author: parsedUrl.searchParams.get("author") ?? undefined,
            query: parsedUrl.searchParams.get("query") ?? undefined,
            tag,
            limit: parseIntParam(parsedUrl.searchParams.get("limit")),
          });
          sendJson(res, 200, data);
          return;
        }
        if (sub === "raw") {
          const rawFile = parsedUrl.searchParams.get("file") ?? "members";
          if (!VALID_LEGION_RAW.has(rawFile)) {
            sendJson(res, 400, { error: `Invalid legion raw file "${rawFile}".` });
            return;
          }
          const data = options.service.getLegionRaw(legionId, rawFile as LegionRawFileKind);
          sendJson(res, 200, data);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        message.startsWith("Task not found:") || message.startsWith("Legion not found:")
          ? 404
          : message.startsWith("Payload too large:")
            ? 413
            : message.startsWith("Invalid ") || message.startsWith("Refusing ")
              ? 400
              : 500;
      sendJson(res, status, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address() as AddressInfo;
  const formattedHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  const url = `http://${formattedHost}:${addr.port}`;

  return {
    server,
    host: addr.address,
    port: addr.port,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}
