import type { Delivery } from "../lib/save-issued-codes";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";

export default function RecoveryCodeDelivery() {
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  useEffect(() => {
    const receive = (event: Event) => setDelivery((event as CustomEvent<Delivery>).detail);
    window.addEventListener("auth:save-recovery-codes", receive);
    return () => window.removeEventListener("auth:save-recovery-codes", receive);
  }, []);
  if (!delivery) return null;
  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        className="max-h-[90dvh] overflow-y-auto"
        onPointerDownOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
      >
        <DialogTitle>账号恢复码</DialogTitle>
        <DialogDescription>请先保存恢复码，再继续当前操作。</DialogDescription>
        <BackupCodes
          codes={delivery.codes}
          onComplete={() => {
            setDelivery(null);
            delivery.done();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
