import { afterEach, describe, expect, it, vi } from "vitest";
import { MarshaiMcpTaskStore } from "../src/hosts/mcp-tasks.js";

describe("MCP task capacity", () => {
  const store = new MarshaiMcpTaskStore();
  const create = (id: number, ttl = 60_000) =>
    store.createTask({ ttl }, id, { method: "tools/call", params: { task: { ttl } } });
  const fill = () => Promise.all(Array.from({ length: 500 }, (_, i) => create(i)));

  afterEach(() => {
    store.cleanup();
    vi.useRealTimers();
  });

  it("rejects the 501st live task while preserving cancellation and non-augmented calls", async () => {
    const tasks = await fill();
    const oldest = tasks[0].taskId;
    const cancel = vi.fn();
    store.registerCancelHandler(oldest, cancel);
    await expect(create(500)).rejects.toThrow(/capacity.*500.*retry/i);
    await store.updateTaskStatus(oldest, "input_required");
    await expect(create(501)).rejects.toThrow(/capacity/i);

    const ephemeral = await store.createTask({}, 502, { method: "tools/call" });
    await store.storeTaskResult(ephemeral.taskId, "completed", { content: [] });
    expect(await store.getTaskResult(ephemeral.taskId)).toEqual({ content: [] });
    expect(await store.getTask(ephemeral.taskId)).toBeNull();
    const live = await Promise.all(tasks.map(task => store.getTask(task.taskId)));
    expect(live.map(task => task?.taskId)).toEqual(tasks.map(task => task.taskId));
    await store.updateTaskStatus(oldest, "cancelled");
    expect(cancel).toHaveBeenCalledOnce();
    expect((await create(503)).status).toBe("working");
    expect(await store.getTask(oldest)).toBeNull();
  });

  it("reclaims overdue timers before retained results, then evicts terminal tasks", async () => {
    vi.useFakeTimers();
    const working = await create(0);
    const completed = await create(1);
    const expired = await create(2, 1_000);
    await Promise.all(Array.from({ length: 497 }, (_, i) => create(i + 3)));
    await store.storeTaskResult(completed.taskId, "completed", { content: [] });
    vi.setSystemTime(Date.now() + 1_000);

    await create(500);
    expect(await store.getTask(expired.taskId)).toBeNull();
    expect(await store.getTaskResult(completed.taskId)).toEqual({ content: [] });
    await create(501);
    expect(await store.getTask(completed.taskId)).toBeNull();
    expect(await store.getTask(working.taskId)).toEqual(working);
    await expect(create(502)).rejects.toThrow(/capacity/i);
    expect(vi.getTimerCount()).toBe(500);
  });
});
