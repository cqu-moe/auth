import { APIError } from "better-auth/api";

export async function sha1Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * HIBP Pwned Passwords k-anonymity range lookup. Only the first five SHA-1
 * characters leave the Worker; the candidate password itself is never sent.
 */
export async function passwordIsCompromised(password: string): Promise<boolean> {
  const hash = await sha1Hex(password);
  const prefix = hash.slice(0, 5).toUpperCase();
  const suffix = hash.slice(5).toUpperCase();
  let entries: string[];
  try {
    const response = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "user-agent": "CQU-Auth-Password-Check", "Add-Padding": "true" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`HIBP responded ${response.status}`);
    entries = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    // Timeouts, network failures and non-2xx responses all mean "not checked".
    throw unavailable();
  }
  if (!entries.length || entries.some(entry => !/^[0-9A-F]{35}:[0-9]+$/.test(entry))) throw unavailable();
  return entries.some(entry => entry.startsWith(suffix + ":") && Number(entry.slice(36)) > 0);
}

function unavailable() {
  return new APIError("SERVICE_UNAVAILABLE", { code: "PASSWORD_CHECK_UNAVAILABLE", message: "密码安全检测暂不可用，请稍后重试或使用 Passkey 登录" });
}
