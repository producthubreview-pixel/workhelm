// Local in-memory rate limiting (staging). Per-process, fixed-window counters.
// Memory-bounded: expired buckets are swept and the map is capped; a full map
// fails closed for NEW keys (never silently unlimited). A real multi-instance
// deployment needs a shared store - this limiter is per-process only and
// resets on restart (documented limitation).
const MAX_KEYS = 10000;
const buckets = new Map<string, { count: number; resetAt: number }>();

function sweep(now: number) {
  for (const [k, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(k);
  }
}

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const now = Date.now();
  if (buckets.size > MAX_KEYS / 2) sweep(now);
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    if (buckets.size >= MAX_KEYS) {
      // Fail closed for new keys when the map is full.
      return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    }
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count++;
  const allowed = b.count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - b.count),
    retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}
