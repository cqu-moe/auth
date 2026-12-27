import type { BetterAuthRateLimitStorage } from "@better-auth/core";
import { generateId } from "@better-auth/core/utils/id";
import type { Lifecycle } from "../lib/request-lifecycle";

// Better Auth owns the IP key, rule and 429 response. Use its existing table
// through authDatabase so the revision guard and both statements commit together.
export function sessionRateLimit(db: D1Database, lifecycle?: Lifecycle): BetterAuthRateLimitStorage {
  return {
    async consume(key, { window, max }) {
      const now = Date.now();
      const cutoff = now - window * 1000;
      const [snapshot, charge] = await db.batch<{ lastRequest: number }>([
        db.prepare("SELECT lastRequest FROM rateLimit WHERE key=?").bind(key),
        db.prepare(`INSERT INTO rateLimit(id, key, count, lastRequest) VALUES (?, ?, 1, ?)
          ON CONFLICT(key) DO UPDATE SET
            count = CASE WHEN lastRequest <= ? THEN 1 ELSE count + 1 END,
            lastRequest = max(lastRequest, excluded.lastRequest)
          WHERE lastRequest <= ? OR count < ?
          RETURNING lastRequest`).bind(generateId(), key, now, cutoff, cutoff, max),
      ]);
      const previous = snapshot.results[0];
      if (!charge.results.length) {
        const remaining = previous.lastRequest + window * 1000 - Date.now();
        return { allowed: false, retryAfter: Math.max(1, Math.ceil(remaining / 1000)) };
      }
      // Only pruning stale buckets may outlive the response. The charge has committed.
      if (previous && previous.lastRequest <= cutoff) {
        const cleanup = db.prepare("DELETE FROM rateLimit WHERE lastRequest < ? AND key LIKE '%|/get-session'")
          .bind(cutoff).run().catch(() => console.warn("Session rate limit cleanup failed"));
        if (lifecycle) lifecycle.waitUntil(cleanup);
        else await cleanup;
      }
      return { allowed: true, retryAfter: null };
    },
  };
}
