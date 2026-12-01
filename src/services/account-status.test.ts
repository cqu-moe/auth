import { afterEach, describe, expect, it, vi } from "vitest";
import { isBanned } from "./account-status";

describe("account ban expiry", () => {
  afterEach(() => vi.useRealTimers());

  it("accepts adapter and SQLite representations and expires at the stored instant", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const expiry = new Date("2026-01-01T00:01:00Z");
    expect(isBanned({})).toBe(false);
    expect(isBanned({ banned: false, banExpires: expiry })).toBe(false);
    expect(isBanned({ banned: true, banExpires: null })).toBe(true);
    expect(isBanned({ banned: true, banExpires: expiry })).toBe(true);
    expect(isBanned({ banned: 0 })).toBe(false);
    expect(isBanned({ banned: 1, banExpires: expiry.toISOString() })).toBe(true);
    vi.setSystemTime(expiry);
    expect(isBanned({ banned: true, banExpires: expiry.toISOString() })).toBe(false);
  });
});
