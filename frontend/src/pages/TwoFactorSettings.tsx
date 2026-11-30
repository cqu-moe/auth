import { FormEvent, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { ActionButton, Button, Label, Skeleton } from "@cqu-moe/ui";
import { SecurityPage } from "./AccountSecurity";
import { VerificationCodeInput } from "../components/VerificationCodeInput";
import PasskeySettings from "../components/PasskeySettings";
import { saveIssuedCodes } from "../components/RecoveryCodeDelivery";
import { securityRequest } from "../lib/security-request";
import { normalizeOtp } from "../lib/two-factor";
import { authClient } from "../lib/auth-client";
export { BackupCodes } from "../components/BackupCodes";

interface Enrollment { totpURI:string; enrollmentId?:string; backupCodes?:string[] }
export default function TwoFactorSettings({initialEnrollment}: {initialEnrollment?:Enrollment}) {
  const [secret,setSecret] = useState<Enrollment|null>(initialEnrollment??null);
  const [error,setError] = useState("");
  const [loading,setLoading] = useState(false);
  const [confirm,setConfirm] = useState(false);
  const [qrDataUrl,setQrDataUrl] = useState("");
  const [qrFailed,setQrFailed] = useState(false);
  const [totpCode,setTotpCode] = useState("");
  const errorId = "two-factor-settings-error";
  const session = authClient.useSession();
  const enabled = (session.data?.user as {twoFactorEnabled?:boolean} | undefined)?.twoFactorEnabled;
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
    void QRCode.toDataURL(secret.totpURI, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 224,
    }).then((dataUrl) => {
      if (current) setQrDataUrl(dataUrl);
    }).catch(() => {
      if (current) {
        setQrFailed(true);
        setError("二维码生成失败，请使用手动密钥设置身份验证器");
      }
    });
    return () => { current = false; };
  }, [secret]);


  async function run(action:()=>Promise<void>) {
    setLoading(true);setError("");
    try { await action(); } catch (e) {setError(e instanceof Error?e.message:"操作失败，请重试");}
    finally {setLoading(false);}
  }
  async function verifyTotp(event: FormEvent) {
    event.preventDefault();
    const code = normalizeOtp(totpCode);
    if (code.length !== 6) {setError("请输入 6 位验证码");return;}
    await run(async () => {
      const result = await securityRequest<{backupCodes?:string[];sessionRotated?:boolean}>("two-factor/verify-totp",{code,enrollmentId:secret?.enrollmentId});
      setSecret(null);setTotpCode("");
      if (result.backupCodes) await saveIssuedCodes(result.backupCodes);
      if (result.sessionRotated) window.dispatchEvent(new Event("auth:sudo-ended"));
      await session.refetch();
    });
  }
  return <SecurityPage title="设置二次验证"><div className="content-panel space-y-4">
    {error && <p role="alert" id={errorId}>{error}</p>}
    <h2>身份验证器</h2>
    {!secret && <Button disabled={loading} onClick={()=>run(async()=>setSecret(await securityRequest<Enrollment>("two-factor/enable",{})))}>
      {enabled?"更换身份验证器":"绑定身份验证器"}</Button>}
    {secret && (
          <section aria-labelledby="scan-authenticator-heading">
            <h2 id="scan-authenticator-heading" className="text-base font-semibold text-foreground">扫描二维码</h2>
            <p className="mt-1 text-sm text-muted-foreground">在身份验证器中添加账户后，输入生成的 6 位验证码。</p>
            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt="二次验证二维码"
                width={224}
                height={224}
                className="mt-4 rounded-lg border border-border bg-surface p-2"
              />
            ) : (
              <div
                className="mt-4 flex size-56 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-surface p-2 text-center"
                role={qrFailed ? "alert" : "status"}
                aria-busy={!qrFailed}
              >
                {qrFailed ? (
                  <p className="text-xs text-destructive">二维码生成失败</p>
                ) : (
                  <>
                    <Skeleton className="size-full rounded-md" aria-hidden="true" />
                    <span className="sr-only">正在生成二维码…</span>
                  </>
                )}
              </div>
            )}
            <div className="mt-4 rounded-lg border border-border bg-muted p-3">
              <p className="text-xs font-medium text-muted-foreground">手动输入密钥</p>
              <code className="mt-1 block break-all text-sm text-foreground">{manualSecret}</code>
            </div>
            <form onSubmit={verifyTotp} className="mt-4 space-y-4" noValidate>
              <div className="field">
                <Label htmlFor="two-factor-totp">身份验证器验证码</Label>
                <VerificationCodeInput
                  id="two-factor-totp"
                  value={totpCode}
                  onChange={(value) => {
                    setTotpCode(value);
                    setError("");
                  }}
                  disabled={loading}
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? errorId : undefined}
                />
              </div>
              <ActionButton
                type="submit"
                disabled={loading}
                state={loading ? "loading" : "idle"}
                labels={{ idle: "验证并继续", loading: "验证中…", success: "已验证", error: "重试验证" }}
              />
            </form>
          </section>
        )}


    {enabled && !secret && <Button variant="destructive" disabled={loading} onClick={()=>setConfirm(true)}>移除身份验证器</Button>}
    {confirm && <section><p>如果这是最后一种二次验证方式，移除后仅凭密码即可登录，所有恢复码都会失效。</p>
      <Button variant="outline" onClick={()=>setConfirm(false)}>取消</Button>
      <Button variant="destructive" disabled={loading} onClick={()=>run(async()=>{
        await securityRequest("two-factor/disable",{confirm:true});
        window.dispatchEvent(new Event("auth:sudo-ended"));
        await session.refetch();
      })}>确认移除</Button>
    </section>}
    </div><PasskeySettings /></SecurityPage>;
}
