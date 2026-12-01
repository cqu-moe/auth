/** Miniflare resets its real 60-second rate-limit binding at the UTC minute boundary. */
export async function waitForPasswordQuotaWindow() {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < 20_000) await new Promise(resolve => setTimeout(resolve, remaining + 1));
}
