export async function securityRequest<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch("/api/v1/auth/" + path, {
    method, cache: "no-store", headers: body === undefined ? undefined : { "Content-Type":"application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    if (result.code === "SUDO_REQUIRED") window.dispatchEvent(new Event("auth:sudo-ended"));
    throw new Error(result.message ?? "操作未完成，请重试");
  }
  return result;
}
