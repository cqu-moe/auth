import { afterEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";
import { passwordIsCompromised, sha1Hex } from "./pwned-passwords";

const RANGE_URL = "https://api.pwnedpasswords.com/range/";
// SHA-1("password1234567890") = C1CD2 0DA5452C0D370794759CD151058AC189F2C
const LEAKED = "password1234567890";
const LEAKED_PREFIX = "C1CD2";
const LEAKED_SUFFIX = "0DA5452C0D370794759CD151058AC189F2C";
const CLEAN = "correct-horse-battery-staple-125";

function stubRange(body: string, status = 200) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.href.startsWith(RANGE_URL)).toBe(true);
    return new Response(body, { status, headers: { "content-type": "text/plain" } });
  });
}

afterEach(() => vi.restoreAllMocks());

describe("passwordIsCompromised", () => {
  it("sends only the five-character SHA-1 prefix and reports a match", async () => {
    const fetchSpy = stubRange(`${LEAKED_SUFFIX}:42\r\n00000000000000000000000000000000000:1\r\n`);
    await expect(passwordIsCompromised(LEAKED)).resolves.toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [input] = fetchSpy.mock.calls[0];
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.href).toBe(`${RANGE_URL}${LEAKED_PREFIX}`);
    expect(url.href).not.toContain(LEAKED);
    expect(url.href).not.toContain(LEAKED_SUFFIX);
  });

  it("reports no match when the suffix is absent from the range", async () => {
    stubRange("00000000000000000000000000000000000:1\r\n");
    await expect(passwordIsCompromised(CLEAN)).resolves.toBe(false);
  });

  it.each([
    ["a non-2xx status", "", 503],
    ["an empty body", "", 200],
    ["a malformed entry", "not-a-suffix\r\n", 200],
  ])("fails closed with 503 on %s", async (_label, body, status) => {
    stubRange(body, status);
    const failure = await passwordIsCompromised(CLEAN).catch(error => error);
    expect(failure).toBeInstanceOf(APIError);
    expect(failure).toMatchObject({ status: "SERVICE_UNAVAILABLE", body: { code: "PASSWORD_CHECK_UNAVAILABLE" } });
  });

  it("fails closed with 503 when the network throws or times out", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("aborted", "TimeoutError"));
    const failure = await passwordIsCompromised(CLEAN).catch(error => error);
    expect(failure).toBeInstanceOf(APIError);
    expect(failure).toMatchObject({ status: "SERVICE_UNAVAILABLE", body: { code: "PASSWORD_CHECK_UNAVAILABLE" } });
  });

  it("hashes with SHA-1 and uppercases the prefix", async () => {
    expect(await sha1Hex(LEAKED)).toBe(`${LEAKED_PREFIX}${LEAKED_SUFFIX}`.toLowerCase());
  });
});
