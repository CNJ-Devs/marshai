export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "marshai:theme-mode";

const VALID_PREFS = new Set<ThemePreference>(["system", "light", "dark"]);

let currentPreference: ThemePreference = "system";
let currentHostTheme: ResolvedTheme | null = null;
const listeners = new Set<(pref: ThemePreference, resolved: ResolvedTheme) => void>();

export function parseThemePreference(raw: unknown): ThemePreference {
  if (typeof raw === "string" && VALID_PREFS.has(raw as ThemePreference)) {
    return raw as ThemePreference;
  }
  return "system";
}

export function loadStoredThemePreference(): ThemePreference {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
    }
  } catch {
    // Sandboxed iframes or restricted storage fall back cleanly to system.
  }
  return "system";
}

export function saveThemePreference(pref: ThemePreference): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    }
  } catch {
    // Ignore storage errors in sandboxed iframes.
  }
}

export function getOsPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) {
    return true;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveEffectiveTheme(
  preference: ThemePreference,
  hostTheme: ResolvedTheme | null,
  osPrefersDark: boolean
): ResolvedTheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  if (hostTheme) {
    return hostTheme;
  }
  return osPrefersDark ? "dark" : "light";
}

export function nextThemePreference(current: ThemePreference): ThemePreference {
  if (current === "system") return "light";
  if (current === "light") return "dark";
  return "system";
}

export function applyResolvedThemeToDocument(
  preference: ThemePreference,
  resolved: ResolvedTheme
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeMode = preference;
  root.style.colorScheme = resolved;
}

function notifyListeners(pref: ThemePreference, resolved: ResolvedTheme): void {
  for (const cb of listeners) {
    cb(pref, resolved);
  }
}

export function initThemeController(): { preference: ThemePreference; resolved: ResolvedTheme } {
  currentPreference = loadStoredThemePreference();
  const resolved = resolveEffectiveTheme(
    currentPreference,
    currentHostTheme,
    getOsPrefersDark()
  );
  applyResolvedThemeToDocument(currentPreference, resolved);
  return { preference: currentPreference, resolved };
}

export function setThemePreference(pref: ThemePreference): ResolvedTheme {
  currentPreference = parseThemePreference(pref);
  saveThemePreference(currentPreference);
  const resolved = resolveEffectiveTheme(
    currentPreference,
    currentHostTheme,
    getOsPrefersDark()
  );
  applyResolvedThemeToDocument(currentPreference, resolved);
  notifyListeners(currentPreference, resolved);
  return resolved;
}

export function syncHostTheme(hostTheme: ResolvedTheme | null): ResolvedTheme {
  currentHostTheme = hostTheme;
  const resolved = resolveEffectiveTheme(
    currentPreference,
    currentHostTheme,
    getOsPrefersDark()
  );
  applyResolvedThemeToDocument(currentPreference, resolved);
  notifyListeners(currentPreference, resolved);
  return resolved;
}

export function syncOsTheme(): ResolvedTheme {
  const resolved = resolveEffectiveTheme(
    currentPreference,
    currentHostTheme,
    getOsPrefersDark()
  );
  applyResolvedThemeToDocument(currentPreference, resolved);
  notifyListeners(currentPreference, resolved);
  return resolved;
}

export function getThemeState(): { preference: ThemePreference; resolved: ResolvedTheme } {
  return {
    preference: currentPreference,
    resolved: resolveEffectiveTheme(currentPreference, currentHostTheme, getOsPrefersDark()),
  };
}

export function subscribeTheme(
  cb: (pref: ThemePreference, resolved: ResolvedTheme) => void
): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
