import { returnTargetHeader, sanitizePostLoginRedirect } from "../../../shared/post-login-redirect";
export { sanitizePostLoginRedirect, hasUnsafeRedirectCharacters } from "../../../shared/post-login-redirect";

export const REDIRECT_QUERY_PARAM = "redirect";

/**
 * RFC 3986 strict encoding. Unlike encodeURIComponent this also escapes
 * ! ' ( ) * ~ so the value stays inside better-auth's relative-callbackURL
 * allowlist (its query charset is [\w\-.+/=&%@]).
 */
function encodeQueryValueStrict(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function postLoginRedirectFromSearch(search: string): string | null {
  return sanitizePostLoginRedirect(
    new URLSearchParams(search).get(REDIRECT_QUERY_PARAM)
  );
}

export function withRedirectParam(
  path: string,
  redirectTarget: string | null | undefined
): string {
  if (!redirectTarget) return path;
  const joiner = path.includes("?") ? "&" : "?";
  return `${path}${joiner}${REDIRECT_QUERY_PARAM}=${encodeQueryValueStrict(redirectTarget)}`;
}

export function isExternalHttpTarget(target: string): boolean {
  return target.startsWith("http://") || target.startsWith("https://");
}

/** Only the authentication host receives a continuation, and only while starting a mail flow. */
export function flowReturnHeaders(path: string): Record<string, string> {
  const { origin, pathname, search } = window.location;
  if (pathname !== "/login" && pathname !== "/recover") return {};
  const destination = new URL(path, origin);
  if (destination.origin !== origin || !/\/(registration\/requests|passkey-recovery\/requests|sign-in\/email|two-factor\/verify-(?:totp|backup-code)|passkey\/verify-authentication)$/.test(destination.pathname)) return {};
  const target = postLoginRedirectFromSearch(search);
  const encoded = target && encodeURIComponent(target);
  return encoded && encoded.length <= 8192 ? { [returnTargetHeader]: encoded } : {};
}
