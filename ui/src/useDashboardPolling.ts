import { onSurfaceVisible } from "endogent/client";
import { useEffect, useRef } from "react";

const REFRESH_DEDUP_MS = 250;

export function useDashboardPolling(
  refresh: (options: { silent: true }) => Promise<void>,
  intervalMs: number | null
) {
  // A fast visibility refresh can change the polling interval before focus arrives.
  const lastRefreshAt = useRef(-Infinity);
  useEffect(() => {
    if (intervalMs === null) {
      lastRefreshAt.current = -Infinity;
      return;
    }
    const refreshIfVisible = () => {
      if (document.visibilityState !== "visible") return;
      const now = performance.now();
      if (now - lastRefreshAt.current < REFRESH_DEDUP_MS) return;
      lastRefreshAt.current = now;
      void refresh({ silent: true });
    };
    const timer = window.setInterval(refreshIfVisible, intervalMs);
    const unsubscribe = onSurfaceVisible(document, refreshIfVisible);
    const resetOnHide = () => {
      if (document.visibilityState === "hidden") lastRefreshAt.current = -Infinity;
    };
    document.addEventListener("visibilitychange", resetOnHide);
    return () => {
      window.clearInterval(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", resetOnHide);
    };
  }, [refresh, intervalMs]);
}
