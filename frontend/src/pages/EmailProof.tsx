import { useEffect, useState } from "react";
import { Button } from "@cqu-moe/ui";
import PassportStep from "../components/PassportStep";
import { securityRequest } from "../lib/security-request";

export default function EmailProof() {
  const [token] = useState(()=>new URLSearchParams(window.location.hash.slice(1)).get("token")??"");
  const [preview,setPreview] = useState<{canConfirm:boolean;targetEmail?:string}|null>(null);
  const [done,setDone] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  useEffect(()=>{
    let active = true;
    securityRequest<{data:{canConfirm:boolean;targetEmail?:string}}>("email-proofs/preview",{token}).then(result=>{
      if (active) setPreview(result.data);
    }).catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[token]);
  return <PassportStep title="确认邮箱">
    {error && <p role="alert">{error}</p>}
    {done ? <p role="status">邮箱已确认，请回到发起申请的页面继续。</p> : preview && (preview.canConfirm ? <>
      {preview.targetEmail && <p>你正在申请将登录邮箱更换为 {preview.targetEmail}。</p>}
      <Button disabled={busy} onClick={async()=>{
        setBusy(true);setError("");
        try {await securityRequest("email-proofs/confirm",{token});setDone(true);}
        catch(e){setError(e instanceof Error?e.message:"确认失败");} finally {setBusy(false);}
      }}>确认</Button></> : <p>请将邮件里的 8 位验证码填回发起注册的页面。</p>)}
  </PassportStep>;
}
