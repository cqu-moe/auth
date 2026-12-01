import { API_BASE_PATH } from "../../../../shared/api-paths";
import { requestAuthentication } from "../recent-authentication";

export async function adminFetch(path: string, init: RequestInit = {}) {
  if (!path.startsWith("/admin/") && path !== "/admin") {
    throw new TypeError("Admin API path must stay under /admin");
  }

  const send = () => fetch(`${API_BASE_PATH}${path}`, {
    ...init,
    credentials: "include",
  });
  let response = await send();
  if (response.status === 403) {
    const error = await response.clone().json().catch(() => null) as { code?: string } | null;
    // Only a rejection before mutation is safe to replay, and only once.
    if (error?.code === "RECENT_AUTH_REQUIRED" && await requestAuthentication("admin")) {
      response = await send();
    }
  }
  return response;
}

export async function adminErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    return typeof body?.detail === "string" ? body.detail : fallback;
  } catch {
    return fallback;
  }
}
