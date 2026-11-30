import { useEffect, useState, type FormEvent } from "react";
import { Button, Input, Label } from "@cqu-moe/ui";
import { useLocation, useNavigate } from "react-router-dom";
import { securityRequest } from "../lib/security-request";
import { SecurityPage } from "./AccountSecurity";
import ResendFlowEmail from "../components/ResendFlowEmail";

type Flow = { flowId: string; stage: string; expiresAt: string; resendAt?: string; targetEmail?: string };
export default function ChangeEmail() {
  const location = useLocation();
  const navigate = useNavigate();
  const id = new URLSearchParams(location.search).get("flow");
  const [flow, setFlow] = useState<Flow | null>(null);
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = flow?.stage !== "ready_to_commit";
  useEffect(() => {
    if (!id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await securityRequest<{ data: Flow }>("flows/" + encodeURIComponent(id!));
        if (!active) return;
        setFlow(result.data);
        if (result.data.stage !== "ready_to_commit") timer = setTimeout(refresh, 3000);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "无法读取申请");
      }
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { data } = await securityRequest<{ data: Flow }>("security/email-changes", { newEmail: email });
      setFlow(data);
      navigate("?flow=" + encodeURIComponent(data.flowId), { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法提交");
    } finally {
      setBusy(false);
    }
  }
  return (
    <SecurityPage title="登录邮箱">
      {error && <p role="alert">{error}</p>}
      {flow && flow.flowId === id && (
        <section className="space-y-4">
          <p>
            {flow.stage === "awaiting_old_email"
              ? "请打开旧邮箱中的邮件，确认新地址。"
              : pending
                ? "请打开新邮箱中的邮件并确认。"
                : "新旧邮箱都已确认，可以提交换绑。"}
          </p>
          <p>
            {flow.targetEmail && <>拟换入邮箱 {flow.targetEmail} · </>}申请有效至{" "}
            {new Date(flow.expiresAt).toLocaleTimeString()}
          </p>
          {pending && (
            <ResendFlowEmail key={flow.flowId + flow.stage} flowId={flow.flowId} resendAt={flow.resendAt} />
          )}
          {!pending && (
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await securityRequest("security/email-changes/" + flow.flowId + "/commit", {});
                  navigate("/settings/security/email", { replace: true });
                  window.dispatchEvent(new Event("auth:sudo-ended"));
                } catch (e) {
                  setError(e instanceof Error ? e.message : "提交失败");
                } finally {
                  setBusy(false);
                }
              }}
            >
              提交换绑
            </Button>
          )}
        </section>
      )}
      <form onSubmit={submit} className="space-y-4">
        <Label htmlFor="new-email">新邮箱</Label>
        <Input
          id="new-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Button disabled={busy}>{id ? "重新发起换绑" : "发起换绑"}</Button>
      </form>
      <p className="mt-4">
        无法使用旧邮箱？联系 <a href="mailto:support@cqu.moe">support@cqu.moe</a> 申诉。
      </p>
    </SecurityPage>
  );
}
