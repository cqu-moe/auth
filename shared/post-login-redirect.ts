export const returnTargetHeader = "x-auth-return-to";

function isAllowedRedirectHost(hostname: string): boolean {
  if (hostname === "cqu.moe" || hostname.endsWith(".cqu.moe")) return true;
  // Local dev frontends (e.g. schedule's vite server) still round-trip
  // through the deployed auth service.
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function hasUnsafeRedirectCharacters(candidate: string): boolean {
  for (const character of candidate) {
    const codePoint = character.codePointAt(0);
    if (character === "\\" || (codePoint !== undefined && codePoint <= 0x20)) return true;
  }
  return false;
}

/**
 * Only same-app relative paths and http(s) URLs on cqu.moe (or loopback for
 * development) may be used as post-login targets. Everything else — including
 * protocol-relative and credential-prefixed URLs — is rejected to prevent
 * open redirects.
 */
export function sanitizePostLoginRedirect(
  candidate: string | null | undefined
): string | null {
  if (!candidate || hasUnsafeRedirectCharacters(candidate) || /%(?![0-9A-Fa-f]{2})/.test(candidate)) {
    return null;
  }

  if (candidate.startsWith("/")) {
    if (/^\/(?:\/|\\|%2f|%5c)/i.test(candidate)) return null;
    return candidate;
  }

  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return isAllowedRedirectHost(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}
