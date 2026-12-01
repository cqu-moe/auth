import { useAccountFlowStatus } from "../lib/use-account-flow-status";
import { useState } from "react";
import { Button } from "@cqu-moe/ui";
import PassportStep from "./PassportStep";
import ResendFlowEmail from "./ResendFlowEmail";
import type { LegacyLoginFlow } from "../lib/legacy-login-flow";
import { securityRequest } from "../lib/security-request";

type Completion = {
  next: "session" | "password_reset_required" | "replace_factor";
  reason?: "short" | "exposed";
  retryAfter?: number;
  backupCodes?: string[];
};

export default function LegacyEmailVerification({
  flow,
  email,
  onComplete,
  onRestart,
}: {
  flow: LegacyLoginFlow;
  email?: string;
  onComplete: (result: Completion) => Promise<void>;
  onRestart: () => void;
}) {
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const readProblem = useAccountFlowStatus(flow.flowId, (status, signal) => {
    if (status.stage === "awaiting_email") return;
    if (status.stage !== "email_verified") {
      setError("申请已失效，请重新登录");
      return;
    }
    setConfirmed(true);
    const path = "flows/" + encodeURIComponent(flow.flowId) + "/complete-login";
    void securityRequest<{ data: Completion }>(path, {})
      .then(result => { if (!signal.aborted) return onComplete(result.data); })
      .catch(cause => {
        if (!signal.aborted) setError(cause instanceof Error && !(cause instanceof TypeError) ? cause.message : "暂时无法完成验证，请返回登录后重新尝试");
      });
  });
  return (
    <PassportStep title="验证登录邮箱">
      <p>请打开{email || "登记邮箱"}，点击邮件中的确认按钮。验证后此页面会继续登录。</p>
      {!error && !readProblem?.terminal && (confirmed ? (
        <p role="status">邮箱已确认，正在继续登录…</p>
      ) : (
        <ResendFlowEmail flowId={flow.flowId} resendAt={flow.resendAt} />
      ))}
      {readProblem && <p role="alert">{readProblem.message}</p>}
      {error && <p role="alert">{error}</p>}
      <Button variant="outline" onClick={onRestart}>
        返回登录
      </Button>
    </PassportStep>
  );
}
