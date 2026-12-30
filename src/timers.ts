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
