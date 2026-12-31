import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { TaskRunner } from "../src/runner.js";
import { saveTask } from "../src/store.js";
import { LegionEngine } from "../src/legion/engine.js";
import type { TaskRecord } from "../src/types.js";
import { startDashboardHttpServer } from "../src/ui/http-server.js";
import { MarshaiDashboardService } from "../src/ui/service.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-http-ui-"));
  tempDirs.push(dir);
  return dir;
}

function requestWithHost(
  port: number,
  reqPath: string,
  opts?: { method?: string; host?: string; origin?: string; body?: unknown }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: opts?.method ?? "GET",
        headers: {
          Host: opts?.host ?? `127.0.0.1:${port}`,
          ...(opts?.origin ? { Origin: opts.origin } : {}),
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MarshAI HTTP UI server", () => {
  it("refuses non-loopback hosts", async () => {
    const home = makeTempDir();
    const service = new MarshaiDashboardService({
      marshaiHome: home,
      mode: "http",
      runtimeInfoFn: () => inspectServerRuntime(),
    });
    await expect(
      startDashboardHttpServer({
        service,
        host: "0.0.0.0",
        port: 0,
        htmlLoader: () => "<html></html>",
      })
    ).rejects.toThrow(/non-loopback/);
  });

  it("serves dashboard HTML with CSP, JSON API routes, read-only cancel 409, and rejects evil Host headers", async () => {
    const home = makeTempDir();
    saveConfig(getDefaultConfig(), path.join(home, "config.json"));
    const taskId = "tsk_http_1";
    const tdir = path.join(home, "tasks", taskId);
    fs.mkdirSync(tdir, { recursive: true });
    fs.writeFileSync(path.join(tdir, "output.log"), "hello log\n", "utf8");
    const rec: TaskRecord = {
      taskId,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: home,
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
      logPath: path.join(tdir, "output.log"),
      outputPath: path.join(tdir, "last-message.txt"),
    };
    saveTask(rec, home);

    const service = new MarshaiDashboardService({
      marshaiHome: home,
      mode: "http",
      runtimeInfoFn: () => inspectServerRuntime(),
    });
    const running = await startDashboardHttpServer({
      service,
      host: "127.0.0.1",
      port: 0,
      htmlLoader: () => "<!doctype html><html><body>Dashboard</body></html>",
    });
    try {
      const evil = await requestWithHost(running.port, "/api/tasks", { host: "evil.example:80" });
      expect(evil.status).toBe(403);

      const page = await requestWithHost(running.port, "/");
      expect(page.status).toBe(200);
      expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(page.body).toContain("Dashboard");

      const healthRes = await requestWithHost(running.port, "/api/health");
      expect(healthRes.status).toBe(200);
      expect(JSON.parse(healthRes.body)).toMatchObject({
        ok: true,
        mode: "http",
        can_mutate_legions: false,
      });

      const tasksRes = await requestWithHost(running.port, "/api/tasks");
      expect(tasksRes.status).toBe(200);
      expect(JSON.parse(tasksRes.body).tasks[0].task_id).toBe(taskId);

      const logRes = await requestWithHost(running.port, `/api/tasks/${taskId}/log?mode=raw`);
      expect(logRes.status).toBe(200);
      expect(JSON.parse(logRes.body).raw_lines[0].text).toBe("hello log");

      const badTraversal = await requestWithHost(running.port, "/api/tasks/..%2F..%2Fetc/log");
      expect(badTraversal.status).toBe(400);

      const cancelRes = await requestWithHost(running.port, `/api/tasks/${taskId}/cancel`, {
        method: "POST",
      });
      expect(cancelRes.status).toBe(409);

      const statsRes = await requestWithHost(running.port, "/api/stats");
      expect(statsRes.status).toBe(200);
      expect(JSON.parse(statsRes.body).summary.total_tasks).toBe(1);

      const legionReadonly = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        body: { action: "create", title: "Blocked", cwd: home },
      });
      expect(legionReadonly.status).toBe(409);

      const badOrigin = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        origin: "https://evil.example",
        body: { action: "create", title: "Evil", cwd: home },
      });
      expect(badOrigin.status).toBe(403);

      const crossPortOrigin = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        origin: `http://localhost:${running.port + 1}`,
        body: { action: "create", title: "CrossPort", cwd: home },
      });
      expect(crossPortOrigin.status).toBe(403);

      const badHostPort = await requestWithHost(running.port, "/api/tasks", {
        host: "127.0.0.1:notaport",
      });
      expect(badHostPort.status).toBe(403);

      const badRaw = await requestWithHost(running.port, `/api/legions/lgn_x/raw?file=secret`);
      expect(badRaw.status).toBe(400);
    } finally {
      await running.close();
    }
  });

  it("supports interactive legion HTTP endpoints when allowMutations is enabled", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const legionEngine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const service = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      runner,
      legionEngine,
      allowMutations: true,
      mode: "http",
      runtimeInfoFn: () => inspectServerRuntime(),
    });
    const running = await startDashboardHttpServer({
      service,
      host: "127.0.0.1",
      port: 0,
      htmlLoader: () => "<!doctype html><html><body>Interactive</body></html>",
    });
    try {
      const healthRes = await requestWithHost(running.port, "/api/health");
      expect(healthRes.status).toBe(200);
      expect(JSON.parse(healthRes.body)).toMatchObject({
        ok: true,
        mode: "http",
        can_mutate_legions: true,
      });

      const createRes = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        origin: `http://127.0.0.1:${running.port}`,
        body: { action: "create", title: "HTTP Legion", cwd: home },
      });
      expect(createRes.status).toBe(200);
      const legionId = JSON.parse(createRes.body).legion.legionId as string;

      const listRes = await requestWithHost(running.port, "/api/legions");
      expect(listRes.status).toBe(200);
      const listed = JSON.parse(listRes.body);
      expect(listed.can_mutate_legions).toBe(true);
      expect(listed.legions[0].legion_id).toBe(legionId);

      const postRes = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        body: { action: "post", legion_id: legionId, text: "Ping [done]", wake: false },
      });
      expect(postRes.status).toBe(200);

      const ovRes = await requestWithHost(running.port, `/api/legions/${legionId}/overview`);
      expect(ovRes.status).toBe(200);
      expect(JSON.parse(ovRes.body).counts.doneCount).toBe(1);

      const boardRes = await requestWithHost(running.port, `/api/legions/${legionId}/board?tag=done`);
      expect(boardRes.status).toBe(200);
      expect(JSON.parse(boardRes.body).messages).toHaveLength(1);

      const rawRes = await requestWithHost(running.port, `/api/legions/${legionId}/raw?file=board`);
      expect(rawRes.status).toBe(200);
      expect(JSON.parse(rawRes.body).content).toContain("Ping [done]");

      const badRaw = await requestWithHost(running.port, `/api/legions/${legionId}/raw?file=secret`);
      expect(badRaw.status).toBe(400);

      const badOutcome = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        body: { action: "finish", legion_id: legionId, outcome: "invalid_state" },
      });
      expect(badOutcome.status).toBe(400);

      const finishRes = await requestWithHost(running.port, "/api/legions/action", {
        method: "POST",
        body: { action: "finish", legion_id: legionId, outcome: "cancelled", summary: "Superseded" },
      });
      expect(finishRes.status).toBe(200);
      expect(JSON.parse(finishRes.body).legion).toMatchObject({
        status: "finished",
        outcome: "cancelled",
      });

      const listAfter = await requestWithHost(running.port, "/api/legions");
      expect(listAfter.status).toBe(200);
      expect(JSON.parse(listAfter.body).legions[0]).toMatchObject({
        legion_id: legionId,
        status: "finished",
        outcome: "cancelled",
        progress_pct: 0,
      });
    } finally {
      await running.close();
    }
  });
});
