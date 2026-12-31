export const MAX_TIMER_MS = 2_147_483_647;

// Node reduces delays above the signed 32-bit limit to 1 ms. Keep only the
// current chunk armed so cancellation and ref behavior survive each rollover.
export function scheduleTimeout(
  callback: () => void,
  delayMs: number,
  { ref = true } = {}
): () => void {
  let timer: NodeJS.Timeout;
  const arm = (remaining: number) => {
    const delay = Math.min(remaining, MAX_TIMER_MS);
    timer = setTimeout(remaining > delay ? () => arm(remaining - delay) : callback, delay);
    if (!ref) timer.unref();
  };
  arm(delayMs);
  return () => clearTimeout(timer);
}

// Preserve native setInterval for <= 32-bit delays (keeping fake-timer tests
// that only fake setInterval/clearInterval working) while chaining safe
// scheduleTimeout chunks for longer intervals so Node never clamps to 1 ms.
export function scheduleInterval(
  callback: () => void,
  intervalMs: number,
  { ref = true } = {}
): () => void {
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1;
  if (safeIntervalMs <= MAX_TIMER_MS) {
    const timer = setInterval(callback, safeIntervalMs);
    if (!ref) timer.unref();
    return () => clearInterval(timer);
  }
  let cancelled = false;
  let cancelCurrent: () => void = () => undefined;
  const arm = () => {
    if (cancelled) return;
    cancelCurrent = scheduleTimeout(() => {
      if (cancelled) return;
      arm();
      callback();
    }, safeIntervalMs, { ref });
  };
  arm();
  return () => {
    cancelled = true;
    cancelCurrent();
  };
}
