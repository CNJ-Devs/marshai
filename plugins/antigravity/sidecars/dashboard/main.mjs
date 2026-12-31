/**
 * Antigravity native Sidecar backend for MarshAI Dashboard.
 *
 * Inside Antigravity: boots via `sidecar_sdk` (`SidecarApp`), injects `<script src="/preload.js"></script>`
 * into the served dashboard HTML at `/`, and registers fixed `/api/*` JSON routes backed by `MarshaiDashboardService`.
 * Outside Antigravity (or with `--standalone`): falls back cleanly to `startDashboardHttpServer`
 * on 127.0.0.1 for local preview and automated E2E verification.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VALID_STATUSES = new Set([
  "all",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);
const VALID_KINDS = new Set(["run", "resume", "review"]);
const VALID_LOG_MODES = new Set(["timeline", "raw", "both"]);
export const VALID_LEGION_RAW = new Set([
  "meta",
  "members",
  "board",
  "plan",
  "view",
  "dag",
  "wargame",
  "verdict",
]);
const VALID_LEGION_TAGS = new Set(["done", "checkpoint", "stall", "quota"]);

export function parseOptionalInt(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Injects Antigravity's `/preload.js` bridge script into `<head>` so `window.sidecar`
 * is initialized before the single-file dashboard bundle executes.
 */
export function injectSidecarPreloadHtml(html) {
  if (html.includes('src="/preload.js"') || html.includes("src='/preload.js'")) {
    return html;
  }
  const tag = '<script src="/preload.js"></script>';
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}\n  ${tag}`);
  }
  return `${tag}\n${html}`;
}

function isRegularNonSymlinkFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function isValidMarshaiPackageRoot(candidateRoot) {
  if (typeof candidateRoot !== "string" || !candidateRoot || candidateRoot.includes("\0")) {
    return false;
  }
  if (!path.isAbsolute(candidateRoot)) {
    return false;
  }
  try {
    const rootStat = fs.lstatSync(candidateRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    const pkgPath = path.join(candidateRoot, "package.json");
    if (!isRegularNonSymlinkFile(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg?.name === "marshai";
  } catch {
    return false;
  }
}

function readPluginRuntimeConfig() {
  try {
    const runtimePath = path.resolve(__dirname, "..", "..", "runtime.json");
    if (!isRegularNonSymlinkFile(runtimePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      packageRoot:
        typeof parsed.packageRoot === "string" && parsed.packageRoot.trim()
          ? parsed.packageRoot.trim()
          : undefined,
      marshaiHome:
        typeof parsed.marshaiHome === "string" && parsed.marshaiHome.trim()
          ? parsed.marshaiHome.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}

function resolveMarshaiDistDir(runtimeCfg) {
  const roots = [];
  if (process.env.MARSHAI_PACKAGE_ROOT?.trim()) {
    roots.push(process.env.MARSHAI_PACKAGE_ROOT.trim());
  }
  if (runtimeCfg?.packageRoot) {
    roots.push(runtimeCfg.packageRoot);
  }
  // Repo layout: plugins/antigravity/sidecars/dashboard/main.mjs -> ../../../../
  roots.push(path.resolve(__dirname, "..", "..", "..", ".."));

  const requiredFiles = [
    ["ui", "service.js"],
    ["ui", "html.js"],
    ["ui", "http-server.js"],
    ["runner.js"],
    ["runtime.js"],
    ["legion", "engine.js"],
  ];

  for (const root of roots) {
    if (!isValidMarshaiPackageRoot(root)) continue;
    const distDir = path.join(root, "dist");
    const allSafe = requiredFiles.every((parts) =>
      isRegularNonSymlinkFile(path.join(distDir, ...parts))
    );
    if (allSafe) {
      return distDir;
    }
  }
  throw new Error(
    "Unable to locate a verified MarshAI package dist/ directory. Run `pnpm build` or reinstall via `marshai setup --host antigravity --plugin`."
  );
}

async function loadMarshaiModules(runtimeCfg) {
  const distDir = resolveMarshaiDistDir(runtimeCfg);
  const [serviceMod, htmlMod, httpMod, runnerMod, runtimeMod, legionMod] = await Promise.all([
    import(pathToFileURL(path.join(distDir, "ui", "service.js")).href),
    import(pathToFileURL(path.join(distDir, "ui", "html.js")).href),
    import(pathToFileURL(path.join(distDir, "ui", "http-server.js")).href),
    import(pathToFileURL(path.join(distDir, "runner.js")).href),
    import(pathToFileURL(path.join(distDir, "runtime.js")).href),
    import(pathToFileURL(path.join(distDir, "legion", "engine.js")).href),
  ]);
  return {
    MarshaiDashboardService: serviceMod.MarshaiDashboardService,
    loadDashboardHtml: htmlMod.loadDashboardHtml,
    startDashboardHttpServer: httpMod.startDashboardHttpServer,
    TaskRunner: runnerMod.TaskRunner,
    inspectServerRuntime: runtimeMod.inspectServerRuntime,
    LegionEngine: legionMod.LegionEngine,
  };
}

function errorStatusFor(message) {
  if (message.includes("read-only mode")) return 409;
  if (
    message.startsWith("Task not found:") ||
    message.startsWith("Legion not found:") ||
    message.includes("not found")
  ) {
    return 404;
  }
  if (
    message.startsWith("Invalid ") ||
    message.startsWith("Refusing ") ||
    message.includes("requires") ||
    message.includes("not allowed")
  ) {
    return 400;
  }
  return 500;
}

export function buildRouteHandlers(service) {
  return [
    {
      path: "/api/health",
      method: "GET",
      handler: () => ({ ok: true, mode: "sidecar", allow_mutations: true }),
    },
    {
      path: "/api/tasks",
      method: "GET",
      handler: (data = {}) => {
        const rawStatus = typeof data.status === "string" ? data.status : "all";
        return service.listTasks({
          status: VALID_STATUSES.has(rawStatus) ? rawStatus : "all",
          executor: typeof data.executor === "string" && data.executor ? data.executor : undefined,
          cwd: typeof data.cwd === "string" && data.cwd ? data.cwd : undefined,
          query: typeof data.query === "string" && data.query ? data.query : undefined,
          limit: parseOptionalInt(data.limit),
        });
      },
    },
    {
      path: "/api/task/detail",
      method: "GET",
      handler: (data = {}) => service.getTaskDetail(String(data.task_id ?? "")),
    },
    {
      path: "/api/task/log",
      method: "GET",
      handler: (data = {}) => {
        const rawMode = typeof data.mode === "string" ? data.mode : "both";
        return service.getTaskLog({
          taskId: String(data.task_id ?? ""),
          mode: VALID_LOG_MODES.has(rawMode) ? rawMode : "both",
          cursorByte: parseOptionalInt(data.cursor_byte),
          beforeByte: parseOptionalInt(data.before_byte),
          maxBytes: parseOptionalInt(data.max_bytes),
        });
      },
    },
    {
      path: "/api/task/diff",
      method: "GET",
      handler: (data = {}) =>
        service.getTaskDiff(String(data.task_id ?? ""), parseOptionalInt(data.max_diff_bytes)),
    },
    {
      path: "/api/stats",
      method: "GET",
      handler: (data = {}) => {
        const rawKind = typeof data.kind === "string" ? data.kind : undefined;
        return service.getStats({
          since: typeof data.since === "string" && data.since ? data.since : undefined,
          executor: typeof data.executor === "string" && data.executor ? data.executor : undefined,
          kind: rawKind && VALID_KINDS.has(rawKind) ? rawKind : undefined,
          cwd: typeof data.cwd === "string" && data.cwd ? data.cwd : undefined,
        });
      },
    },
    {
      path: "/api/executors",
      method: "GET",
      handler: async (data = {}) =>
        service.getExecutors({
          checkHealth: data.check_health === true || data.check_health === "true",
          force: data.force === true || data.force === "true",
        }),
    },
    {
      path: "/api/quotas",
      method: "GET",
      handler: async (data = {}) =>
        service.getQuotas({
          force: data.force === true || data.force === "true" || data.force === "1" || data.force === 1,
        }),
    },
    {
      path: "/api/commanders",
      method: "GET",
      handler: () => service.listCommanders(),
    },
    {
      path: "/api/legions",
      method: "GET",
      handler: (data = {}) => service.listLegions(parseOptionalInt(data.limit)),
    },
    {
      path: "/api/legion/overview",
      method: "GET",
      handler: (data = {}) => service.getLegionOverview(String(data.legion_id ?? "")),
    },
    {
      path: "/api/legion/board",
      method: "GET",
      handler: (data = {}) => {
        const rawTag = typeof data.tag === "string" ? data.tag : undefined;
        return service.getLegionBoard(String(data.legion_id ?? ""), {
          channel: typeof data.channel === "string" && data.channel ? data.channel : undefined,
          sinceSeq: parseOptionalInt(data.since_seq),
          author: typeof data.author === "string" && data.author ? data.author : undefined,
          query: typeof data.query === "string" && data.query ? data.query : undefined,
          tag: rawTag && VALID_LEGION_TAGS.has(rawTag) ? rawTag : undefined,
          limit: parseOptionalInt(data.limit),
        });
      },
    },
    {
      path: "/api/legion/raw",
      method: "GET",
      handler: (data = {}) => {
        const rawFile = typeof data.file === "string" && data.file ? data.file : "members";
        if (!VALID_LEGION_RAW.has(rawFile)) {
          throw new Error(`Invalid legion raw file "${rawFile}".`);
        }
        return service.getLegionRaw(String(data.legion_id ?? ""), rawFile);
      },
    },
    {
      path: "/api/legions/action",
      method: "POST",
      handler: async (data = {}) => {
        if (!data || typeof data.action !== "string") {
          throw new Error("Invalid legion action payload: missing action.");
        }
        return service.runLegionAction(data);
      },
    },
  ];
}

async function main() {
  const runtimeCfg = readPluginRuntimeConfig();
  const {
    MarshaiDashboardService,
    loadDashboardHtml,
    startDashboardHttpServer,
    TaskRunner,
    inspectServerRuntime,
    LegionEngine,
  } = await loadMarshaiModules(runtimeCfg);

  const marshaiHome = process.env.MARSHAI_HOME?.trim() || runtimeCfg?.marshaiHome || undefined;
  const configPath = marshaiHome ? path.join(marshaiHome, "config.json") : undefined;
  const runner = new TaskRunner({ marshaiHome, configPath });
  const legionEngine = new LegionEngine({ marshaiHome, configPath, runner });
  const service = new MarshaiDashboardService({
    marshaiHome,
    configPath,
    runner,
    legionEngine,
    allowMutations: true,
    mode: "http",
    runtimeInfoFn: () => inspectServerRuntime(),
  });
  runner.addTerminalListener(() => {
    service.invalidateQuotaCache();
  });

  const forceStandalone = process.argv.includes("--standalone");
  let sidecarSdk = null;
  if (!forceStandalone) {
    try {
      sidecarSdk = await import("sidecar_sdk");
    } catch {
      sidecarSdk = null;
    }
  }

  if (sidecarSdk?.SidecarApp) {
    const { SidecarApp, Response } = sidecarSdk;
    const app = new SidecarApp();
    app.page("/", () => injectSidecarPreloadHtml(loadDashboardHtml()));

    for (const route of buildRouteHandlers(service)) {
      app.api(
        route.path,
        async (data) => {
          try {
            return await route.handler(data);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return new Response(JSON.stringify({ error: message }), {
              status: errorStatusFor(message),
              contentType: "application/json; charset=utf-8",
            });
          }
        },
        route.method
      );
    }

    let shuttingDown = false;
    const shutdownSidecar = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const tasks = [runner.shutdownAll()];
      if (typeof app.close === "function") {
        tasks.push(app.close());
      }
      void Promise.allSettled(tasks).finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdownSidecar);
    process.on("SIGTERM", shutdownSidecar);

    app.run();
    return;
  }

  // Standalone fallback (127.0.0.1) for local development & automated E2E verification.
  const portArgIdx = process.argv.indexOf("--port");
  const requestedPort =
    portArgIdx >= 0 && process.argv[portArgIdx + 1] !== undefined
      ? parseOptionalInt(process.argv[portArgIdx + 1]) ?? 0
      : 0;
  const running = await startDashboardHttpServer({
    service,
    host: "127.0.0.1",
    port: requestedPort,
  });
  process.stdout.write(
    `${JSON.stringify({ ok: true, mode: "standalone", url: running.url, port: running.port })}\n`
  );

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([runner.shutdownAll(), running.close()]).finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(
      `[marshai-sidecar] Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
