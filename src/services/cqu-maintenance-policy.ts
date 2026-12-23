const HOUR_MS = 3_600_000;
const MIN_RELOGIN_MS = 6 * HOUR_MS;
export const CQU_PROACTIVE_RELOGIN_MS = 7 * HOUR_MS;

/** Replace missing schedules and the old 4–6h tail once, keeping valid draws stable. */
export function needsReloginSchedule(loginAt: number, reloginAt?: number): boolean {
  return reloginAt === undefined || reloginAt < loginAt + MIN_RELOGIN_MS;
}

/** Draw once per successful login and persist the deadline. */
export function sampleCquReloginAt(loginAt: number): number {
  const sample = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
  return loginAt + MIN_RELOGIN_MS + Math.floor(sample * HOUR_MS);
}
