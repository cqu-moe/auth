import type { Delivery } from "../lib/save-issued-codes";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";
import { authClient } from "../lib/auth-client";

export default function RecoveryCodeDelivery() {
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const { data: session, isPending } = authClient.useSession();
  const userId = session?.user.id;
  const latestId = useRef(0);
  const waiting = useRef(new Set<() => void>());
  const settle = useCallback(() => {
    for (const done of waiting.current) done();
    waiting.current.clear();
  }, []);
  const finish = () => { settle(); setDelivery(null); };
  const receiveDelivery = useEffectEvent((next: Delivery) => {
    if (next.ownerId && next.ownerId !== userId && (userId || !isPending)) {
      next.done();
      return;
    }
    if (next.id < latestId.current) {
      if (waiting.current.size) waiting.current.add(next.done);
      else next.done();
      return;
    }
    latestId.current = next.id;
    waiting.current.add(next.done);
    setDelivery(next);
  });
  useEffect(() => {
    const receive = (event: Event) => receiveDelivery((event as CustomEvent<Delivery>).detail);
    window.addEventListener("auth:save-recovery-codes", receive);
    return () => {
      window.removeEventListener("auth:save-recovery-codes", receive);
      settle();
    };
  }, [settle]);
  const otherAccount = Boolean(delivery?.ownerId && delivery.ownerId !== userId);
  useEffect(() => {
    if (otherAccount && !isPending && latestId.current === delivery?.id) {
      settle();
      setDelivery(null);
    }
  }, [otherAccount, isPending, delivery, settle]);
  if (!delivery || otherAccount) return null;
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
          key={delivery.id}
          codes={delivery.codes}
          onComplete={finish}
        />
      </DialogContent>
    </Dialog>
  );
}
