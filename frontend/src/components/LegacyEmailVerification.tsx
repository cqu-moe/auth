import { useEffect, useEffectEvent, useState } from "react";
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
  const finish = useEffectEvent(onComplete);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const path = "flows/" + encodeURIComponent(flow.flowId);
    async function refresh() {
      try {
        const { data } = await securityRequest<{ data: { stage: string } }>(path);
        if (!active) return;
        if (data.stage === "awaiting_email") {
          timer = setTimeout(refresh, 2000);
          return;
        }
        if (data.stage !== "email_verified") throw new Error("申请已失效，请重新登录");
        setConfirmed(true);
        const result = await securityRequest<{ data: Completion }>(path + "/complete-login", {});
        if (active) await finish(result.data);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : "暂时无法完成验证，请重新登录");
      }
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [flow.flowId]);
  return (
    <PassportStep title="验证登录邮箱">
      <p>请打开{email || "登记邮箱"}，点击邮件中的确认按钮。验证后此页面会继续登录。</p>
      {confirmed ? (
        <p role="status">邮箱已确认，正在继续登录…</p>
      ) : (
        <ResendFlowEmail flowId={flow.flowId} resendAt={flow.resendAt} />
      )}
      {error && <p role="alert">{error}</p>}
      <Button variant="outline" onClick={onRestart}>
        返回登录
      </Button>
    </PassportStep>
  );
}
