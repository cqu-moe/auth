import { afterEach, expect, it, vi } from "vitest";
import { sampleCquReloginAt } from "./cqu-maintenance-policy";

afterEach(() => vi.restoreAllMocks());

it("spreads renewal deadlines uniformly from six to seven hours", () => {
  const loginAt = 1_800_000_000_000;
  const hour = 3_600_000;
  const count = 10_000;
  let draw = 0;
  // Stratified entropy makes the probability contract deterministic, not a flaky random test.
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    (array as Uint32Array)[0] = Math.floor(((draw++ + 0.5) / count) * 2 ** 32);
    return array;
  });
  const delays = Array.from({ length: count }, () => sampleCquReloginAt(loginAt) - loginAt);
  expect(delays.every(delay => Number.isSafeInteger(delay) && delay >= 6 * hour && delay < 7 * hour)).toBe(true);
  expect(new Set(delays).size).toBe(count);
  expect(Math.abs(delays.reduce((sum, delay) => sum + delay, 0) / count - 6.5 * hour)).toBeLessThan(1);
});

it.each([[0, 6 * 3_600_000], [0x80000000, 6.5 * 3_600_000], [0xffffffff, 7 * 3_600_000 - 1]])(
  "keeps endpoint entropy %d inside the hard time bounds", (entropy, expectedDelay) => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as Uint32Array)[0] = entropy;
      return array;
    });
    expect(sampleCquReloginAt(1_800_000_000_000)).toBe(1_800_000_000_000 + expectedDelay);
  }
);
