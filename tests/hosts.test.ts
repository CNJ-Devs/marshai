import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDefaultHostRegistry,
  detectEnvHost,
  isClaudeChannelSupported,
  isElicitationSupported,
  isMcpAppsSupported,
  isMcpTasksSupported,
  isRootsSupported,
  SEP_1865_UI_EXTENSION_ID,
} from "../src/hosts/index.js";
import { DASHBOARD_RESOURCE_URI } from "../src/ui/mcp-app.js";

describe("HostAdapterRegistry & 3-tier host routing", () => {
  it("resolves explicit MARSHAI_HOST > host tier > capability tier > fallback tier deterministically", () => {
    const registry = createDefaultHostRegistry();

    // 1. Explicit override wins over conflicting clientInfo and env
    const explicit = registry.resolve({
      explicitHost: "opencode",
      clientInfo: { name: "Cursor" },
      env: { ANTIGRAVITY_CONVERSATION_ID: "conv-1" },
    });
    expect(explicit.id).toBe("opencode");
    expect(explicit.tier).toBe("host");

    // 2. Host tier via MCP clientInfo
    expect(registry.resolve({ clientInfo: { name: "Antigravity" } }).id).toBe("antigravity");
    expect(registry.resolve({ clientInfo: { name: "codex-cli" } }).id).toBe("codex");
    expect(registry.resolve({ clientInfo: { name: "claude-code" } }).id).toBe("claude");
    expect(registry.resolve({ clientInfo: { name: "Cursor IDE" } }).id).toBe("cursor");
    expect(registry.resolve({ clientInfo: { name: "opencode" } }).id).toBe("opencode");
    expect(registry.resolve({ clientInfo: { name: "Visual Studio Code Insiders" } }).id).toBe("vscode");
    expect(registry.resolve({ clientInfo: { name: "Windsurf Cascade" } }).id).toBe("windsurf");
    expect(registry.resolve({ clientInfo: { name: "Zed" } }).id).toBe("zed");

    // 3. Host tier via environment fallback
    expect(detectEnvHost({ ANTIGRAVITY_LS_ADDRESS: "localhost:5387" })).toBe("antigravity");
    expect(detectEnvHost({ CODEX_THREAD_ID: "thr_123" })).toBe("codex");
    expect(detectEnvHost({ CURSOR_TRACE_ID: "cur_1" })).toBe("cursor");
    expect(detectEnvHost({ CLAUDECODE: "1" })).toBe("claude");
    expect(detectEnvHost({ OPENCODE: "1" })).toBe("opencode");
    expect(registry.resolve({ env: { ANTIGRAVITY_CONVERSATION_ID: "c1" } }).id).toBe("antigravity");

    // 4. Capability tier (unrecognized client advertising SEP-1865 MCP Apps, e.g. Goose)
    const capHost = registry.resolve({
      clientInfo: { name: "goose-desktop" },
      capabilities: {
        extensions: {
          [SEP_1865_UI_EXTENSION_ID]: { mimeTypes: ["text/html;profile=mcp-app"] },
        },
      },
      env: {},
    });
    expect(capHost.id).toBe("mcp-apps");
    expect(capHost.tier).toBe("capability");

    // 5. Fallback tier for completely unknown plain MCP client (even without passing `env`, must not leak process.env)
    const fallback = registry.resolve({
      clientInfo: { name: "my-custom-agent" },
      capabilities: {},
    });
    expect(fallback.id).toBe("generic");
    expect(fallback.tier).toBe("fallback");

    // 6. Codeium-Windsurf routes cleanly to windsurf (not antigravity), and blank explicitHost falls back to env.MARSHAI_HOST
    expect(registry.resolve({ clientInfo: { name: "codeium-windsurf" } }).id).toBe("windsurf");
    expect(
      registry.resolve({ explicitHost: "  ", env: { MARSHAI_HOST: "generic" } }).id
    ).toBe("generic");
    expect(
      registry
        .resolve({ env: { MARSHAI_HOST: "generic" } })
        .getDashboardToolMeta({ env: { MARSHAI_HOST: "generic" } }, DASHBOARD_RESOURCE_URI)
    ).toEqual({ ui: { resourceUri: DASHBOARD_RESOURCE_URI } });

    // 7. Null / undefined capability fields must not report supported
    const nullCaps = {
      capabilities: {
        roots: null,
        tasks: null,
        elicitation: null,
        experimental: { "claude/channel": undefined, tasks: null },
      },
    };
    expect(isRootsSupported(nullCaps)).toBe(false);
    expect(isMcpTasksSupported(nullCaps)).toBe(false);
    expect(isClaudeChannelSupported(nullCaps)).toBe(false);
    expect(isElicitationSupported(nullCaps)).toBe(false);
  });

  it("scopes Antigravity private dashboard _meta cleanly while preserving pre-MARSHAI_HOST backward compatibility", () => {
    const registry = createDefaultHostRegistry();

    const agyMeta = registry
      .resolve({ explicitHost: "antigravity" })
      .getDashboardToolMeta({ explicitHost: "antigravity" }, DASHBOARD_RESOURCE_URI);
    expect(agyMeta["com.google.antigravity/ui"]).toBeTruthy();

    const codexMeta = registry
      .resolve({ explicitHost: "codex" })
      .getDashboardToolMeta({ explicitHost: "codex" }, DASHBOARD_RESOURCE_URI);
    expect(codexMeta.ui).toEqual({ resourceUri: DASHBOARD_RESOURCE_URI });
    expect(codexMeta["openai/outputTemplate"]).toBe(DASHBOARD_RESOURCE_URI);
    expect(codexMeta["openai/widgetAccessible"]).toBe(true);
    expect(codexMeta["com.google.antigravity/ui"]).toBeUndefined();

    const codexOptOutMeta = registry
      .resolve({ explicitHost: "codex" })
      .getDashboardToolMeta(
        { explicitHost: "codex", features: { openaiWidgetMeta: false } },
        DASHBOARD_RESOURCE_URI
      );
    expect(codexOptOutMeta).toEqual({ ui: { resourceUri: DASHBOARD_RESOURCE_URI } });

    const opencodeMeta = registry
      .resolve({ explicitHost: "opencode" })
      .getDashboardToolMeta({ explicitHost: "opencode" }, DASHBOARD_RESOURCE_URI);
    expect(opencodeMeta).toEqual({ ui: { resourceUri: DASHBOARD_RESOURCE_URI } });

    // Explicit generic strips Antigravity private metadata
    const explicitGenericMeta = registry
      .resolve({ explicitHost: "generic" })
      .getDashboardToolMeta({ explicitHost: "generic" }, DASHBOARD_RESOURCE_URI);
    expect(explicitGenericMeta).toEqual({ ui: { resourceUri: DASHBOARD_RESOURCE_URI } });

    // Unspecified startup preserves Antigravity entrypoints for existing setups prior to `marshai setup`
    const unspecifiedMeta = registry
      .resolve({ env: {} })
      .getDashboardToolMeta({ env: {} }, DASHBOARD_RESOURCE_URI);
    expect(unspecifiedMeta["com.google.antigravity/ui"]).toBeTruthy();
  });

  it("probes protocol capabilities and resolves per-host editor schemes accurately", () => {
    const registry = createDefaultHostRegistry();
    const richSignals = {
      clientInfo: { name: "Visual Studio Code Insiders" },
      capabilities: {
        roots: { listChanged: true },
        tasks: {},
        elicitation: {},
        experimental: {
          "claude/channel": {},
          [SEP_1865_UI_EXTENSION_ID]: true,
        },
      },
      env: {},
    };
    expect(isMcpAppsSupported(richSignals)).toBe(true);
    expect(isRootsSupported(richSignals)).toBe(true);
    expect(isMcpTasksSupported(richSignals)).toBe(true);
    expect(isClaudeChannelSupported(richSignals)).toBe(true);
    expect(isElicitationSupported(richSignals)).toBe(true);

    const desc = registry.describe(richSignals);
    expect(desc.id).toBe("vscode");
    expect(desc.editor_scheme).toBe("vscode-insiders");
    expect(desc.supports_mcp_apps).toBe(true);
    expect(desc.supports_roots).toBe(true);
    expect(desc.supports_tasks).toBe(true);
    expect(desc.supports_claude_channel).toBe(true);
    expect(desc.supports_elicitations).toBe(true);

    expect(registry.describe({ explicitHost: "cursor" }).editor_scheme).toBe("cursor");
    expect(registry.describe({ explicitHost: "antigravity" }).editor_scheme).toBe("antigravity-pane");
    expect(registry.describe({ explicitHost: "zed" }).editor_scheme).toBe("zed");
  });

  it("keeps src/hosts stdout-safe and ships skills/marshai/logo.svg avatar", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const hostsDir = path.join(repoRoot, "src", "hosts");
    for (const file of fs.readdirSync(hostsDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(hostsDir, file), "utf8");
      expect(/\bconsole\.log\s*\(/.test(content)).toBe(false);
    }
    const logoPath = path.join(repoRoot, "skills", "marshai", "logo.svg");
    expect(fs.existsSync(logoPath)).toBe(true);
    expect(fs.readFileSync(logoPath, "utf8")).toContain("<svg");
    const skillMd = fs.readFileSync(path.join(repoRoot, "skills", "marshai", "SKILL.md"), "utf8");
    expect(skillMd).toContain("logo: logo.svg");
  });
});
