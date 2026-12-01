import { useState, useEffect } from "react";
import { Button, PageState } from "@cqu-moe/ui";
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
    <SecurityPage title="最近安全记录" description="保留最近 90 天的登录、验证和账号变更记录。">
      {status === "loading" && records.length === 0 && <p role="status" className="field-hint">正在读取安全记录…</p>}
      {status === "error" && <PageState state="error" title="无法读取安全记录" description="请检查网络后重试。" />}
      {status === "ready" && records.length === 0 && <p className="field-hint">最近 90 天暂无安全记录</p>}
      <ol className="divide-y divide-border">
        {records.map((event) => (
          <li key={event.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 py-4">
            <p className="text-sm font-medium">{event.label}</p>
            <time className="text-xs tabular-nums text-muted-foreground" dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString("zh-CN")}</time>
            {(event.browserName || event.ip) && (
              <p className="col-span-full text-xs text-muted-foreground">
                {[event.browserName, event.ip].filter(Boolean).join(" · ")}
              </p>
            )}
            {event.detail && <p className="col-span-full text-sm leading-relaxed">{event.detail}</p>}
          </li>
        ))}
      </ol>
      {(cursor || status === "error") && (
        <div className="flex justify-center">
          <Button variant="outline" disabled={status === "loading"} onClick={() => setRequest({ after: cursor })}>
            {status === "error" ? "重试读取" : "查看更多"}
          </Button>
        </div>
      )}
    </SecurityPage>
  );
}
