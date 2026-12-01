import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const STATUS_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  415: "Unsupported Media Type",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

function problemBody(status: number, code: string, detail: string, title = STATUS_TITLES[status] ?? "Error") {
  return { type: "about:blank", title, status, detail, code };
}

/** Better Auth clients also read message and have a distinct title for 422. */
export function authProblemBody(status: number, code: string, message: string) {
  return {
    ...problemBody(status, code, message, status === 422 ? "Unprocessable Entity" : undefined),
    message,
  };
}

export function problem(
  c: Context,
  code: string,
  detail: string,
  status: number = 400,
  extensions: Record<string, unknown> = {}
) {
  return c.body(
    JSON.stringify({
      ...extensions,
      ...problemBody(status, code, detail, status === 426 ? "Upgrade Required" : undefined),
    }),
    status as ContentfulStatusCode,
    {
      "content-type": "application/problem+json",
      "cache-control": "no-store",
    }
  );
}
