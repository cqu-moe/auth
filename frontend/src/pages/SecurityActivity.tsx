import { useState, useEffect } from "react";
import { Button } from "@cqu-moe/ui";
import { SecurityPage } from "./AccountSecurity";

type Event = {
  id: string;
  label: string;
  occurredAt: string;
  browserName: string | null;
  ip: string | null;
  detail: string | null;
};
export default function SecurityActivity() {
  const [records, setRecords] = useState<Event[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [request, setRequest] = useState<{ after: string | null }>({ after: null });
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const abort = new AbortController();
    const { after } = request;
    setStatus("loading");
    (async () => {
      const response = await fetch(
        "/api/v1/auth/security/events" + (after ? "?" + new URLSearchParams({ cursor: after }) : ""),
        { signal: abort.signal, cache: "no-store" },
      );
      if (response.status === 403) {
        window.dispatchEvent(new window.Event("auth:sudo-ended"));
        return;
      }
      if (!response.ok) throw new Error();
      const result = (await response.json()) as { data: Event[]; nextCursor: string | null };
      if (abort.signal.aborted) return;
      setRecords((previous) => (after ? [...previous, ...result.data] : result.data));
      setCursor(result.nextCursor);
      setStatus("ready");
    })().catch(() => {
      if (!abort.signal.aborted) setStatus("error");
    });
    return () => abort.abort();
  }, [request]);
  return (
    <SecurityPage title="最近安全记录">
      {status === "error" && <p role="alert">无法读取安全记录，请重试。</p>}
      {status === "ready" && records.length === 0 && <p>最近 90 天暂无安全记录。</p>}
      <ol className="divide-y divide-border">
        {records.map((event) => (
          <li key={event.id} className="py-3">
            <p>{event.label}</p>
            <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString("zh-CN")}</time>
            {event.browserName && (
              <p>
                {event.browserName} · {event.ip}
              </p>
            )}
            {event.detail && <p>{event.detail}</p>}
          </li>
        ))}
      </ol>
      {(cursor || status === "error") && (
        <Button disabled={status === "loading"} onClick={() => setRequest({ after: cursor })}>
          {status === "error" ? "重试读取" : "查看更多"}
        </Button>
      )}
    </SecurityPage>
  );
}
