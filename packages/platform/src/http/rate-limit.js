/**
 * Fixed-window, in-memory rate limiter keyed by an arbitrary string (usually client IP).
 *
 * Limitation: state is per process. With several API instances the effective
 * limit is multiplied by the instance count. Sensitive endpoints (login,
 * password reset, MFA) will get a shared, Postgres-backed limiter in
 * Milestone 002; this limiter is a coarse global guard.
 */
export function createRateLimiter({ windowMs, max, now = () => Date.now() }) {
  const buckets = new Map();

  function hit(key) {
    const t = now();
    let bucket = buckets.get(key);
    if (!bucket || t >= bucket.resetAt) {
      bucket = { count: 0, resetAt: t + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const allowed = bucket.count <= max;
    return {
      allowed,
      limit: max,
      remaining: Math.max(0, max - bucket.count),
      resetAt: bucket.resetAt,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - t) / 1000)),
    };
  }

  function sweep() {
    const t = now();
    for (const [k, b] of buckets) if (t >= b.resetAt) buckets.delete(k);
  }

  const timer = setInterval(sweep, Math.max(windowMs, 10_000));
  timer.unref?.();

  return { hit, sweep, size: () => buckets.size, stop: () => clearInterval(timer) };
}
