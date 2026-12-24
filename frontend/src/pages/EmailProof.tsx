import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";
import { useEffect, useState } from "react";
import { Button } from "@cqu-moe/ui";
import { CircleCheck } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import PassportStep from "../components/PassportStep";
import { SecurityRequestError, securityRequest } from "../lib/security-request";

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
  const [attempt, setAttempt] = useState(0);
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
        if (active) setError(e instanceof SecurityRequestError ? e.message : "网络连接失败，请检查网络后重试。");
      });
    return () => {
      active = false;
    };
  }, [token, attempt]);
  if (!token) return <PassportStep title="确认邮箱">
    <p className="text-sm">请打开邮件中的确认链接。</p>
    <Link className="text-link mt-3 text-sm" to="/login">返回登录</Link>
  </PassportStep>;

  if (!preview) return <PassportStep title={error ? "无法确认邮箱" : "确认邮箱"}>
    {error ? <div className="grid gap-4">
      <p role="alert" className="field-error">{error}</p>
      <Button onClick={() => { setError(""); setAttempt(n => n + 1); }}>重新检查链接</Button>
      <p className="field-hint">如果链接已失效，请回到申请页面重新发送邮件。</p>
    </div>
      : <p role="status" className="text-sm text-muted-foreground">正在检查确认链接…</p>}
  </PassportStep>;

  const id = encodeURIComponent(done?.flowId ?? "");
  const task = {
    registration: { title: "确认注册邮箱", label: "返回注册页面", to: "/login?registration=" + id },
    legacy_login: { title: "验证登录邮箱", label: "返回登录页面", to: "/login" },
    change_email: { title: "确认更换登录邮箱", label: "返回账号设置", to: "/settings/security/email?flow=" + id },
    passkey_recovery: { title: "确认找回 Passkey", label: "返回找回页面", to: "/recover?method=passkey&flow=" + id },
  }[preview.purpose];

  if (done) return <PassportStep title={task.title}>
    <div className="flex items-start gap-2">
      <CircleCheck aria-hidden="true" size={20} className="text-success" />
      <p role="status" className="text-sm">邮箱已确认。请回到发起申请的页面继续。</p>
    </div>
    {done.flowId && <Button asChild className="mt-4 w-full">
      <Link to={withRedirectParam(task.to, sanitizePostLoginRedirect(done.returnTo))}
        state={preview.purpose === "legacy_login" ? { legacyVerification: { flowId: done.flowId } } : undefined}>
        {task.label}
      </Link>
    </Button>}
  </PassportStep>;

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const { data } = await securityRequest<{ data: { flowId?: string; returnTo?: string } }>("email-proofs/confirm", { token });
      setDone(data);
    } catch (cause) {
      setError(cause instanceof SecurityRequestError ? cause.message : "确认失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  return <PassportStep title={task.title}>
    {preview.canConfirm ? <div className="grid gap-4">
      <p className="text-sm">{preview.targetEmail
        ? <>新登录邮箱为 <strong className="font-medium">{preview.targetEmail}</strong>。请确认这是你的邮箱。</>
        : "如果是你发起的申请，请确认。确认后回到原浏览器继续。"}</p>
      {error && <p role="alert" className="field-error">{error}</p>}
      <Button className="w-full" disabled={busy} aria-busy={busy} onClick={confirm}>{busy ? "正在确认…" : "确认"}</Button>
    </div> : <p className="text-sm">请将邮件里的 8 位验证码填回发起注册的页面。</p>}
  </PassportStep>;
}
