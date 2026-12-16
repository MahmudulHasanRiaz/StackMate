/**
 * Lock-timeout retry for the migration runner.
 *
 * DDL such as ADD COLUMN needs ACCESS EXCLUSIVE on the table. The
 * live app holds ACCESS SHARE for the whole withTransaction span
 * (BEGIN -> reload all tables -> fn -> diff-persist -> COMMIT) and
 * the every-minute cron can stretch that span, so a single
 * lock_timeout wait can expire (55P03) even though the DDL itself
 * is instant once granted (migration 0035, deploy run 49804124364,
 * failed twice at 30s).
 *
 * Waiting longer in one attempt is the wrong fix: a queued ACCESS
 * EXCLUSIVE request blocks every new ACCESS SHARE behind it, so a
 * long wait stalls the live app. Instead each attempt waits only
 * briefly, rolls back (releasing its place in the lock queue), and
 * retries with backoff until it lands in a gap between app
 * transactions. Only 55P03 (lock_not_available, which is also what
 * lock_timeout raises) is retried; every other error fails closed
 * immediately. Sessions are never killed or forced.
 */
export function isLockTimeoutError(err) {
  return Boolean(err) && err.code === "55P03";
}

export async function withLockRetry(fn, options = {}) {
  const attempts = options.attempts ?? 15;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const maxDelayMs = options.maxDelayMs ?? 20_000;
  const sleep =
    options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (!isLockTimeoutError(err) || attempt === attempts) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.round(backoff * (0.5 + random() * 0.5));
      await options.onRetry?.({ attempt, attempts, delayMs, error: err });
      await sleep(delayMs);
    }
  }
  throw lastError;
}
