import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { saveTask } from "../src/store.js";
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
  opts?: { method?: string; host?: string }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: opts?.method ?? "GET",
        headers: { Host: opts?.host ?? `127.0.0.1:${port}` },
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
    } finally {
      await running.close();
    }
  });
});
