import { useAccountFlowStatus } from "../lib/use-account-flow-status";
import { useState, type FormEvent } from "react";
import { Button, Input, Label } from "@cqu-moe/ui";
import { useLocation, useNavigate } from "react-router-dom";
import { securityRequest } from "../lib/security-request";
import { SecurityPage } from "./AccountSecurity";
import ResendFlowEmail from "../components/ResendFlowEmail";

type Flow = { flowId: string; stage: string; expiresAt: string; resendAt?: string; targetEmail?: string };
const stageMessage: Record<string, string> = {
  awaiting_old_email: "请打开旧邮箱中的邮件，确认新地址。",
  awaiting_new_email: "请打开新邮箱中的邮件并确认。",
  ready_to_commit: "新旧邮箱都已确认，可以提交换绑。",
};
export default function ChangeEmail() {
  const location = useLocation();
  const navigate = useNavigate();
  const id = new URLSearchParams(location.search).get("flow");
  const [flow, setFlow] = useState<Flow | null>(null);
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = flow?.stage !== "ready_to_commit";
  const readProblem = useAccountFlowStatus<Flow>(id, setFlow);
  const current = !readProblem?.terminal && flow?.flowId === id ? flow : null;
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
      {readProblem && <p role="alert">{readProblem.message}</p>}
      <p role="status">{current && stageMessage[current.stage]}</p>
      {current && (
        <section className="space-y-4">
          <p>
            {current.targetEmail && <>拟换入邮箱 {current.targetEmail} · </>}申请有效至{" "}
            {new Date(current.expiresAt).toLocaleTimeString()}
          </p>
          {pending && (
            <ResendFlowEmail key={current.flowId + current.stage} flowId={current.flowId} resendAt={current.resendAt} />
          )}
          {!pending && (
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await securityRequest("security/email-changes/" + current.flowId + "/commit", {});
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
