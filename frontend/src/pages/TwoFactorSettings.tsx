import { FormEvent, useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, Button, Label, Skeleton } from "@cqu-moe/ui";
import SettingsCard from "../components/SettingsCard";
import { SecurityPage } from "./AccountSecurity";
import { VerificationCodeInput } from "../components/VerificationCodeInput";
import PasskeySettings from "../components/PasskeySettings";
import RecoveryCodeSettings from "../components/RecoveryCodeSettings";
import { beginCodeDelivery, type MayIssueCodes } from "../lib/save-issued-codes";
import { securityRequest } from "../lib/security-request";
import { normalizeOtp } from "../lib/two-factor";
import { authClient } from "../lib/auth-client";
export { BackupCodes } from "../components/BackupCodes";

interface Enrollment { totpURI: string; enrollmentId?: string; backupCodes?: string[] }
const loadEncoder = () => import("qrcode");

export default function TwoFactorSettings({ initialEnrollment }: { initialEnrollment?: Enrollment }) {
  const [secret, setSecret] = useState<Enrollment | null>(initialEnrollment ?? null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [qrFailed, setQrFailed] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const errorId = "two-factor-settings-error";
  const session = authClient.useSession();
  const enabled = (session.data?.user as { twoFactorEnabled?: boolean } | undefined)?.twoFactorEnabled;
  const manualSecret = useMemo(() => {
    if (!secret) return "";
    try {
      return new URL(secret.totpURI).searchParams.get("secret") ?? "";
    } catch {
      return "";
    }
  }, [secret]);

  useEffect(() => {
    if (!secret) return;
    let current = true;
    setQrFailed(false);
    setQrDataUrl("");
    // Keep the encoder's four-module quiet zone and integer pixels per module.
    void loadEncoder().then(({ default: QRCode }) => QRCode.toDataURL(secret.totpURI)).then((dataUrl) => {
      if (current) setQrDataUrl(dataUrl);
    }).catch(() => {
      if (current) setQrFailed(true);
    });
    return () => { current = false; };
  }, [secret]);

  async function run(action: () => Promise<void>) {
    setLoading(true);
    setError("");
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); }
    finally { setLoading(false); }
  }
  async function verifyTotp(event: FormEvent) {
    event.preventDefault();
    const code = normalizeOtp(totpCode);
    if (code.length !== 6) {
      setError("请输入 6 位验证码");
      return;
    }
    await run(async () => {
      const deliver = beginCodeDelivery();
      const result = await securityRequest<MayIssueCodes & { sessionRotated?: boolean }>("two-factor/verify-totp", { code, enrollmentId: secret?.enrollmentId });
      setSecret(null);
      setTotpCode("");
      if (result.backupCodes && !await deliver(result)) return;
      if (result.sessionRotated) window.dispatchEvent(new Event("auth:sudo-ended"));
      await session.refetch();
    });
  }
  return <SecurityPage title="设置二次验证" description="密码登录后，可使用身份验证器或 Passkey 确认身份。">
    <SettingsCard title="身份验证器">
      {error && <Alert variant="destructive" className="mb-4"><AlertDescription id={errorId} role="alert">{error}</AlertDescription></Alert>}
      {secret ? <div className="grid gap-4">
        <div>
          <h3 className="font-medium">扫描二维码</h3>
          <p className="mt-1 text-sm text-muted-foreground">在验证器中添加账号，再输入应用生成的 6 位验证码。</p>
        </div>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-6 max-sm:grid-cols-1">
          {qrDataUrl ? <img src={qrDataUrl} alt="二次验证二维码" width={232} height={232} className="security-qr" /> : (
            <div className="security-qr grid place-items-center text-sm" role="status" aria-busy={!qrFailed}>
              {qrFailed ? "请改用手动密钥" : <>
                <Skeleton className="size-full rounded-md" aria-hidden="true" />
                <span className="sr-only">正在生成二维码…</span>
              </>}
            </div>
          )}
          <form onSubmit={verifyTotp} className="grid min-w-0 gap-4" noValidate>
            <details open={qrFailed || undefined}>
              <summary className="cursor-pointer py-2 text-sm text-link">手动输入密钥</summary>
              <code className="block select-all break-all rounded-md bg-muted p-3 text-sm">{manualSecret}</code>
            </details>
            <div className="field items-start">
              <Label htmlFor="two-factor-totp">身份验证器验证码</Label>
              <VerificationCodeInput id="two-factor-totp" value={totpCode}
                onChange={value => { setTotpCode(value); setError(""); }}
                disabled={loading} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} />
            </div>
            <div><Button type="submit" disabled={loading} aria-busy={loading}>
              {loading ? "验证中…" : "验证并继续"}
            </Button></div>
          </form>
        </div>
      </div> : <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{enabled ? "已绑定身份验证器。" : "使用验证器应用生成 6 位验证码。"}</p>
        <Button disabled={loading} onClick={() => run(async () => {
          // Load in parallel with enrollment. The effect also supports manual entry on failure.
          void loadEncoder().catch(() => {});
          setSecret(await securityRequest<Enrollment>("two-factor/enable", {}));
        })}>
          {enabled ? "更换身份验证器" : "绑定身份验证器"}
        </Button>
      </div>}
      {enabled && !secret && <div className="mt-4 grid gap-3 border-t border-border pt-4">
        {confirm && <p className="text-sm" role="alert">如果这是最后一种二次验证方式，移除后仅凭密码即可登录，所有恢复码都会失效。</p>}
        <div className="flex flex-wrap gap-2">
          {confirm ? <>
            <Button variant="outline" disabled={loading} onClick={() => setConfirm(false)}>取消</Button>
            <Button variant="destructive" disabled={loading} onClick={() => run(async () => {
              await securityRequest("two-factor/disable", { confirm: true });
              window.dispatchEvent(new Event("auth:sudo-ended"));
              await session.refetch();
            })}>确认移除</Button>
          </> : <Button variant="outline" disabled={loading} onClick={() => setConfirm(true)}>移除身份验证器</Button>}
        </div>
      </div>}
    </SettingsCard>
    <PasskeySettings />
    <RecoveryCodeSettings />
  </SecurityPage>;
}
