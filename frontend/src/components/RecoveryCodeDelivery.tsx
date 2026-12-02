import type { Delivery } from "../lib/save-issued-codes";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";
import { authClient } from "../lib/auth-client";

export default function RecoveryCodeDelivery() {
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const { data: session, isPending } = authClient.useSession();
  const userId = session?.user.id;
  const latest = useRef<Pick<Delivery, "id" | "recoveryCodeOwnerId"> | null>(null);
  const waiting = useRef(new Set<Delivery["done"]>());
  const settle = useCallback((saved: boolean) => {
    for (const done of waiting.current) done(saved);
    waiting.current.clear();
  }, []);
  const finish = () => { settle(true); setDelivery(null); };
  const receiveDelivery = useEffectEvent((next: Delivery) => {
    // A login refetch can publish to the store before React commits its render.
    const current = authClient.$store.atoms.session.get();
    const currentOwner = current.data?.user.id;
    if (!next.recoveryCodeOwnerId || (next.recoveryCodeOwnerId !== currentOwner && (currentOwner || !current.isPending))) {
      next.done(false);
      return;
    }
    const previous = latest.current;
    if (previous && next.id < previous.id) {
      if (previous.recoveryCodeOwnerId === next.recoveryCodeOwnerId && waiting.current.size) waiting.current.add(next.done);
      else next.done(false);
      return;
    }
    if (previous && previous.recoveryCodeOwnerId !== next.recoveryCodeOwnerId) settle(false);
    latest.current = { id: next.id, recoveryCodeOwnerId: next.recoveryCodeOwnerId };
    waiting.current.add(next.done);
    setDelivery(next);
  });
  useEffect(() => {
    const receive = (event: Event) => receiveDelivery((event as CustomEvent<Delivery>).detail);
    window.addEventListener("auth:save-recovery-codes", receive);
    return () => {
      window.removeEventListener("auth:save-recovery-codes", receive);
      settle(false);
    };
  }, [settle]);
  const otherAccount = delivery !== null && delivery.recoveryCodeOwnerId !== userId;
  useEffect(() => {
    if (otherAccount && !isPending && latest.current?.id === delivery?.id) {
      settle(false);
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
          codes={delivery.backupCodes}
          onComplete={finish}
        />
      </DialogContent>
    </Dialog>
  );
}
