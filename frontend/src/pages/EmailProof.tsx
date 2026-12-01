import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";
import { useEffect, useState } from "react";
import { Button } from "@cqu-moe/ui";
import { Link, useLocation } from "react-router-dom";
import PassportStep from "../components/PassportStep";
import { securityRequest } from "../lib/security-request";

export default function EmailProof() {
  const { hash } = useLocation();
  const token = new URLSearchParams(hash.slice(1)).get("token");
  return <ConfirmEmail key={token} token={token} />;
}

function ConfirmEmail({ token }: { token: string | null }) {
  type Preview = {
    purpose: "registration" | "legacy_login" | "change_email" | "passkey_recovery";
    canConfirm: boolean;
    targetEmail?: string;
  };
  const [preview, setPreview] = useState<Preview | null>(null);
  const [done, setDone] = useState<{ flowId?: string; returnTo?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!token) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    let active = true;
    securityRequest<{ data: Preview }>("email-proofs/preview", { token })
      .then((result) => {
        if (active) setPreview(result.data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [token]);
  const titles = {
    registration: "确认注册邮箱",
    legacy_login: "验证登录邮箱",
    change_email: "确认更换登录邮箱",
    passkey_recovery: "确认找回 Passkey",
  };
  const id = done?.flowId && encodeURIComponent(done.flowId);
  const returnPath = id && preview && {
    registration: "/login?registration=" + id,
    legacy_login: "/login",
    change_email: "/settings/security/email?flow=" + id,
    passkey_recovery: "/recover?method=passkey&flow=" + id,
  }[preview.purpose];
  return (
    <PassportStep title={preview ? titles[preview.purpose] : "确认邮箱"}>
      {!token && (
        <p>
          请从邮件打开确认链接，或
          <Link to="/login" className="text-link">
            返回登录
          </Link>
          。
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {done ? (
        <><p role="status">邮箱已确认，请回到发起申请的页面继续。</p>
          {returnPath && <Link className="text-link" to={withRedirectParam(returnPath, sanitizePostLoginRedirect(done.returnTo))} state={preview?.purpose === "legacy_login"
            ? { legacyVerification: { flowId: done.flowId } } : undefined}>返回原任务</Link>}</>
      ) : (
        preview &&
        (preview.canConfirm ? (
          <>
            {preview.targetEmail && <p>你正在申请将登录邮箱更换为 {preview.targetEmail}。</p>}
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  const result = await securityRequest<{ data: { flowId?: string; returnTo?: string } }>("email-proofs/confirm", { token });
                  setDone(result.data);
                } catch (e) {
                  setError(e instanceof Error ? e.message : "确认失败");
                } finally {
                  setBusy(false);
                }
              }}
            >
              确认
            </Button>
          </>
        ) : (
          <p>请将邮件里的 8 位验证码填回发起注册的页面。</p>
        ))
      )}
    </PassportStep>
  );
}
