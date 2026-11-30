import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";

type Delivery = { codes: string[]; done: () => void };
export function saveIssuedCodes(codes: string[]): Promise<void> {
  return new Promise(done => window.dispatchEvent(new CustomEvent<Delivery>("auth:save-recovery-codes",{ detail:{codes,done} })));
}

export default function RecoveryCodeDelivery() {
  const [delivery,setDelivery] = useState<Delivery | null>(null);
  useEffect(() => {
    const receive = (event:Event) => setDelivery((event as CustomEvent<Delivery>).detail);
    window.addEventListener("auth:save-recovery-codes",receive);
    return () => window.removeEventListener("auth:save-recovery-codes",receive);
  },[]);
  if (!delivery) return null;
  return <Dialog open><DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto"
    onPointerDownOutside={e=>e.preventDefault()} onEscapeKeyDown={e=>e.preventDefault()}>
    <DialogTitle>账号恢复码</DialogTitle>
    <BackupCodes codes={delivery.codes} onComplete={() => {setDelivery(null);delivery.done();}} />
  </DialogContent></Dialog>;
}
