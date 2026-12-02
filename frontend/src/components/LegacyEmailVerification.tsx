import { useAccountFlowStatus } from "../lib/use-account-flow-status";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { useLoginCompletion } from "../lib/use-login-completion";
import { withRedirectParam } from "../lib/post-login-redirect";
import { useState } from "react";
import { Alert, AlertDescription, Button } from "@cqu-moe/ui";
import { MailCheck } from "lucide-react";
import PassportStep from "./PassportStep";
import ResendFlowEmail, { FlowEmailStatus } from "./ResendFlowEmail";
import type { LegacyLoginFlow } from "../lib/legacy-login-flow";
import { securityRequest } from "../lib/security-request";
import type { paths } from "../../../shared/api-types.generated";

type Completion = paths["/api/v1/auth/flows/{flowId}/complete-login"]["post"]["responses"][200]["content"]["application/json"]["data"];
type MailStep = Pick<LegacyLoginFlow, "flowId" | "stage" | "resendAt" | "emailSent">;

export default function LegacyEmailVerification({
  flow,
  email,
  redirect,
  onRestart,
}: {
  flow: LegacyLoginFlow;
  email?: string;
  redirect: string | null;
  onRestart: () => void;
}) {
  const [error, setError] = useState("");
  const handoff = useAuthHandoff();
  const beginLogin = useLoginCompletion(handoff, redirect);
  const { flow: mail, onResent, readProblem } = useAccountFlowStatus<MailStep>(flow.flowId, (status, signal) => {
    if (status.stage === "awaiting_email") return;
    if (status.stage !== "email_verified") {
      setError("申请已失效，请重新登录");
      return;
    }
    const path = "flows/" + encodeURIComponent(flow.flowId) + "/complete-login";
    const finish = beginLogin();
    void securityRequest<{ data: Completion }>(path, {})
      .then(({ data }) => {
        if (data.next !== "password_reset_required") return finish(data);
        handoff.go(withRedirectParam("/recover", redirect), {
          email, resetResendAt: Date.now() + (data.retryAfter ?? 60) * 1000,
          resetReason: data.reason === "short" ? "当前密码少于 15 个字符" : "当前密码已出现在泄露库中",
        });
      })
      .catch(cause => {
        if (!signal.aborted) setError(cause instanceof Error && !(cause instanceof TypeError) ? cause.message : "暂时无法完成验证，请返回登录后重新尝试");
      });
  }, flow);
  return (
    <PassportStep title="验证登录邮箱">
      <div className="space-y-4">
        {!error && !readProblem?.terminal && mail && (mail.stage === "email_verified" ? (
          <p role="status" className="text-sm">邮箱已确认，正在继续登录…</p>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <MailCheck aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" size={20} />
              <FlowEmailStatus sent={mail.emailSent}>
                请打开 <span className="font-medium text-foreground">{email || "你的登记邮箱"}</span>
                 收到的确认邮件。确认后，此浏览器会继续登录。
              </FlowEmailStatus>
            </div>
            <ResendFlowEmail flowId={flow.flowId} resendAt={mail.resendAt} onResent={onResent} />
          </>
        ))}
        {readProblem && (
          <Alert variant="destructive">
            <AlertDescription>{readProblem.message}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </div>
      <Button type="button" variant="outline" className="mt-4 w-full" onClick={onRestart}>
        返回登录
      </Button>
    </PassportStep>
  );
}
