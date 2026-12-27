import { describe, expect, it } from "vitest";
import {
  nextThemePreference,
  parseThemePreference,
  resolveEffectiveTheme,
} from "../ui/src/theme.js";

describe("UI theme controller helpers", () => {
  it("parses valid preferences and defaults unknown values to system", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference("sepia")).toBe("system");
    expect(parseThemePreference(null)).toBe("system");
  });

  it("cycles theme preference deterministically system -> light -> dark -> system", () => {
    expect(nextThemePreference("system")).toBe("light");
    expect(nextThemePreference("light")).toBe("dark");
    expect(nextThemePreference("dark")).toBe("system");
  });

  it("resolves explicit overrides ahead of host and OS preferences", () => {
    expect(resolveEffectiveTheme("light", "dark", true)).toBe("light");
    expect(resolveEffectiveTheme("dark", "light", false)).toBe("dark");
    expect(resolveEffectiveTheme("system", "light", true)).toBe("light");
    expect(resolveEffectiveTheme("system", "dark", false)).toBe("dark");
    expect(resolveEffectiveTheme("system", null, true)).toBe("dark");
    expect(resolveEffectiveTheme("system", null, false)).toBe("light");
  });
});
