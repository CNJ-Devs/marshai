import { describe, expect, it } from "vitest";
import { extractLiveActivity, parseLogText } from "../src/ui/log-parser.js";

describe("UI log parser", () => {
  it("merges Codex item.started/completed events, deduplicates tool_call exec, and captures usage", () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "thread_abc123456789" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Inspecting repository structure.", phase: "commentary" } }),
      JSON.stringify({ type: "item.started", item: { id: "tc_1", type: "tool_call", tool: "exec" } }),
      JSON.stringify({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "/bin/zsh -lc 'ls -la src'", aggregated_output: "", exit_code: null, status: "in_progress" } }),
      JSON.stringify({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "/bin/zsh -lc 'ls -la src'", aggregated_output: "server.ts\nstore.ts\n", exit_code: 0, status: "completed" } }),
      JSON.stringify({ type: "item.completed", item: { id: "tc_1", type: "tool_call", tool: "exec" } }),
      JSON.stringify({ type: "item.completed", item: { id: "fc_1", type: "file_change", changes: [{ path: "/repo/src/server.ts", kind: "update" }], status: "completed" } }),
      JSON.stringify({ type: "item.completed", item: { id: "err_1", type: "error", message: "Transient warning retrying request", severity: "warning" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1200, output_tokens: 300 } }),
    ].join("\n");

    const parsed = parseLogText(lines, { adapter: "codex" });
    expect(parsed.events.some((e) => e.title === "tool: exec")).toBe(false);

    const cmd = parsed.events.find((e) => e.id === "cmd_1");
    expect(cmd).toMatchObject({
      kind: "command",
      status: "completed",
      title: "ls -la src",
      exit_code: 0,
      detail: "server.ts\nstore.ts",
    });

    expect(parsed.events.find((e) => e.id === "msg_1")).toMatchObject({
      kind: "commentary",
      phase: "commentary",
    });
    expect(parsed.events.find((e) => e.id === "fc_1")).toMatchObject({
      kind: "file_change",
      title: "update: server.ts",
    });
    expect(parsed.events.find((e) => e.id === "err_1")).toMatchObject({
      kind: "error",
      severity: "warning",
      status: "warning",
    });
    expect(parsed.latest_usage?.total_tokens).toBe(1500);
    expect(parsed.in_flight_count).toBe(0);
  });

  it("truncates massive command_execution output cleanly", () => {
    const huge = "x".repeat(60_000);
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        id: "cmd_big",
        type: "command_execution",
        command: "cat big.log",
        aggregated_output: huge,
        exit_code: 0,
        status: "completed",
      },
    });
    const parsed = parseLogText(line, { adapter: "codex" });
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.detail_truncated).toBe(true);
    expect(parsed.events[0]?.detail?.length ?? 0).toBeLessThan(5000);
  });

  it("parses Claude stream-json and single JSON envelope outputs", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "ses_claude_999" }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Checking tests now." },
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "pnpm test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "All tests passed", is_error: false },
          ],
        },
      }),
      JSON.stringify({ type: "result", result: "Done", usage: { input_tokens: 100, output_tokens: 50 } }),
    ].join("\n");

    const parsed = parseLogText(stream, { adapter: "claude" });
    expect(parsed.events.find((e) => e.id === "tu_1")).toMatchObject({
      kind: "tool",
      status: "completed",
      title: "Bash",
      detail: "All tests passed",
    });
    expect(parsed.latest_usage?.total_tokens).toBe(150);
  });

  it("extracts live headline prioritizing in-flight commands and handles plain-text fallback", () => {
    const live = extractLiveActivity(
      [
        JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Running suite" } }),
        JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "pnpm verify", status: "in_progress" } }),
      ].join("\n"),
      "codex"
    );
    expect(live).toMatchObject({
      headline: "Running: pnpm verify",
      last_kind: "command",
      in_flight_count: 1,
    });

    const plain = parseLogText("starting worker\nWARNING: rate limit hit, retrying...\n");
    expect(plain.events).toHaveLength(2);
    expect(plain.events[0]?.kind).toBe("raw");
    expect(plain.events[1]?.kind).toBe("error");
  });

  it("parses OpenCode JSONL and Cursor Agent stream-json timelines", () => {
    const ocStream = [
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_opencode_demo123",
        part: { id: "prt_1", sessionID: "ses_opencode_demo123" },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_opencode_demo123",
        part: {
          id: "prt_2",
          callID: "call_1",
          tool: "bash",
          state: { status: "completed", output: "ok" },
        },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_opencode_demo123",
        part: { id: "prt_3", text: "Verified build output." },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_opencode_demo123",
        part: { id: "prt_4", reason: "stop", tokens: { input: 80, output: 20, total: 100 } },
      }),
    ].join("\n");

    const ocParsed = parseLogText(ocStream, { adapter: "opencode" });
    expect(ocParsed.events.find((e) => e.id === "call_1")).toMatchObject({
      kind: "tool",
      status: "completed",
      title: "tool: bash",
    });
    expect(ocParsed.latest_usage?.total_tokens).toBe(100);

    const curStream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cur_123" }),
      JSON.stringify({
        type: "tool_call",
        subtype: "started",
        call_id: "tc_cur_1",
        tool_call: { readToolCall: { args: { path: "src/index.ts" } } },
      }),
      JSON.stringify({
        type: "tool_call",
        subtype: "completed",
        call_id: "tc_cur_1",
        tool_call: { readToolCall: { result: { success: true } } },
      }),
    ].join("\n");

    const curParsed = parseLogText(curStream, { adapter: "cursor" });
    expect(curParsed.events.find((e) => e.id === "tc_cur_1")).toMatchObject({
      kind: "tool",
      status: "completed",
      title: "tool: readToolCall",
    });

    // Unified grok 2.0 stream-json: thinking frames & incremental assistant deltas (timestamp_ms)
    // must not create fake Final result rows or duplicate commentary rows, while camelCase usage is captured.
    const grokStream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok_ui_1" }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "count" }] }, session_id: "grok_ui_1" }),
      JSON.stringify({ type: "thinking", subtype: "delta", text: "secret chain of thought", session_id: "grok_ui_1", timestamp_ms: 1 }),
      JSON.stringify({ type: "thinking", subtype: "completed", session_id: "grok_ui_1", timestamp_ms: 2 }),
      JSON.stringify({ type: "reasoning_summary", text: "future frame", session_id: "grok_ui_1" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 " }] }, session_id: "grok_ui_1", timestamp_ms: 3 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "2" }] }, session_id: "grok_ui_1", timestamp_ms: 4 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 2" }] }, session_id: "grok_ui_1" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "1 2",
        session_id: "grok_ui_1",
        usage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 0 },
      }),
    ].join("\n");

    const grokParsed = parseLogText(grokStream, { adapter: "cursor" });
    expect(grokParsed.events.filter((e) => e.title.startsWith("Final result"))).toHaveLength(1);
    expect(grokParsed.events.find((e) => e.title === "reasoning_summary")).toMatchObject({ kind: "raw" });
    expect(grokParsed.events.filter((e) => e.kind === "commentary")).toHaveLength(1);
    expect(grokParsed.events.find((e) => e.kind === "commentary")?.detail).toBe("1 2");
    expect(JSON.stringify(grokParsed.events)).not.toContain("secret chain of thought");
    expect(grokParsed.latest_usage).toMatchObject({
      input_tokens: 100,
      output_tokens: 12,
      cached_input_tokens: 40,
      total_tokens: 112,
    });
  });
});
