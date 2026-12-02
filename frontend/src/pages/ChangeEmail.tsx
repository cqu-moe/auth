import { useAccountFlowStatus } from "../lib/use-account-flow-status";
import { useState, type FormEvent } from "react";
import { Button, Alert, AlertDescription, Input, Label } from "@cqu-moe/ui";
import { useLocation, useNavigate } from "react-router-dom";
import { securityRequest } from "../lib/security-request";
import { authClient } from "../lib/auth-client";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { SecurityPage } from "./AccountSecurity";
import ResendFlowEmail, { FlowEmailStatus } from "../components/ResendFlowEmail";

type Flow = { flowId: string; stage: keyof typeof stageMessage; expiresAt: string; resendAt?: string; targetEmail?: string; emailSent?: boolean };
const stageMessage = {
  awaiting_old_email: "请打开旧邮箱中的邮件，确认新地址。",
  awaiting_new_email: "请打开新邮箱中的邮件并确认。",
  ready_to_commit: "新旧邮箱都已确认，可以提交换绑。",
};
export default function ChangeEmail() {
  const location = useLocation();
  const navigate = useNavigate();
  const handoff = useAuthHandoff();
  const currentEmail = authClient.useSession().data?.user.email;
  const id = new URLSearchParams(location.search).get("flow");
  const [flow, setFlow] = useState<Flow | null>(null);
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const readProblem = useAccountFlowStatus<Flow>(id, setFlow);
  const current = !readProblem?.terminal && flow?.flowId === id ? flow : null;
  const pending = current?.stage !== "ready_to_commit";
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { data } = await securityRequest<{ data: Flow }>("security/email-changes", { newEmail: email });
      if (!handoff.canRetry()) return;
      setFlow(data);
      navigate("?flow=" + encodeURIComponent(data.flowId), { replace: true });
    } catch (e) {
      if (handoff.canRetry()) setError(e instanceof Error ? e.message : "无法提交");
    } finally {
      setBusy(false);
    }
  }
  const form = (
    <form onSubmit={submit} className="grid max-w-lg gap-5">
      <div className="field">
        <Label htmlFor="new-email">新邮箱</Label>
        <Input
          id="new-email"
          name="email"
          type="email"
          autoComplete="email"
          autoCapitalize="off"
          spellCheck={false}
          required
          disabled={busy}
          aria-describedby="email-help"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setError("");
          }}
        />
        <p id="email-help" className="field-hint">发起后需要分别在新旧邮箱确认。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          disabled={busy}
          aria-busy={busy}
        >{busy ? "正在提交…" : id ? "重新发起换绑" : "发起换绑"}</Button>
      </div>
    </form>
  );
  return (
    <SecurityPage title="登录邮箱" description={currentEmail ? "当前邮箱 · " + currentEmail : undefined}>
      {error && <Alert variant="destructive"><AlertDescription role="alert">{error}</AlertDescription></Alert>}
      {readProblem && <Alert variant={readProblem.terminal ? "destructive" : "default"}><AlertDescription role="alert">{readProblem.message}</AlertDescription></Alert>}
      {id && !current && !readProblem && <p className="field-hint" role="status">正在读取换绑申请…</p>}
      {current && <section className="content-panel grid gap-3">
        {pending ? <FlowEmailStatus sent={current.emailSent}>{stageMessage[current.stage]}</FlowEmailStatus>
          : <p className="field-hint" role="status">{stageMessage[current.stage]}</p>}
        <p className="field-hint">
          {current.targetEmail && <><span className="font-medium">拟换入 </span>{current.targetEmail}{" · "}</>}
          申请有效至 {new Date(current.expiresAt).toLocaleTimeString()}
        </p>
        {pending && (
          <ResendFlowEmail key={current.flowId + current.stage} flowId={current.flowId} resendAt={current.resendAt} />
        )}
        {!pending && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy}
              aria-busy={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await securityRequest("security/email-changes/" + current.flowId + "/commit", {});
                  if (handoff.canRetry()) navigate("/settings/security/email", { replace: true });
                  authClient.$store.notify("$sessionSignal");
                  window.dispatchEvent(new Event("auth:sudo-ended"));
                } catch (e) {
                  if (handoff.canRetry()) setError(e instanceof Error ? e.message : "提交失败");
                } finally {
                  setBusy(false);
                }
              }}
            >{busy ? "正在提交…" : "提交换绑"}</Button>
          </div>
        )}
      </section>}
      {current && <details className="max-w-lg">
        <summary className="cursor-pointer py-2 text-sm text-link">改用其他新邮箱</summary>
        {form}
      </details>}
      {(!id || readProblem?.code === "FLOW_EXPIRED") && form}
      <p className="field-hint">
        无法使用旧邮箱？联系 <a className="text-link underline" href="mailto:support@cqu.moe">support@cqu.moe</a> 申诉。
      </p>
    </SecurityPage>
  );
}
