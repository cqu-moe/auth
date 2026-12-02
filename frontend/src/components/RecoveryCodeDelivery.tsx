import { subscribeToCodeDelivery, type Delivery } from "../lib/save-issued-codes";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";
import { authClient } from "../lib/auth-client";
import { refreshLoginSession } from "../lib/refresh-login-session";

export default function RecoveryCodeDelivery() {
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const pendingLogins = useRef<Delivery[]>([]);
  const [loginReadId, setLoginReadId] = useState<number | null>(null);
  const { data: session, isPending } = authClient.useSession();
  const userId = session?.user.id;
  const latest = useRef<Pick<Delivery, "id" | "recoveryCodeOwnerId"> | null>(null);
  const waiting = useRef(new Set<Delivery["done"]>());
  const settle = useCallback((saved: boolean) => {
    for (const done of waiting.current) done(saved);
    waiting.current.clear();
  }, []);
  const finish = () => { settle(true); setDelivery(null); };
  const accept = (next: Delivery) => {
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
  };
  const receiveDelivery = useEffectEvent((next: Delivery) => {
    if (next.source === "settings") return accept(next);
    pendingLogins.current.push(next);
    setLoginReadId(next.id);
  });
  useLayoutEffect(() => {
    const pending = pendingLogins.current;
    const unsubscribe = subscribeToCodeDelivery(next => receiveDelivery(next));
    return () => {
      unsubscribe();
      for (const item of pending.splice(0)) item.done(false);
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
  return <>
    {loginReadId !== null && <ConfirmLoginSession key={loginReadId} onResult={owner => {
      // A newer login can change the cookie while this read is in flight.
      const receipts = pendingLogins.current;
      if (receipts[receipts.length - 1]?.id !== loginReadId) return;
      setLoginReadId(null);
      for (const pending of receipts.splice(0)) {
        if (owner === pending.recoveryCodeOwnerId) accept(pending);
        else pending.done(false);
      }
    }} />}
    {delivery && !otherAccount && (
      <Dialog open>
        <DialogContent
          showCloseButton={false}
          className="max-h-[90dvh] overflow-y-auto"
          onPointerDownOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <DialogTitle>账号恢复码</DialogTitle>
          <DialogDescription>请先保存恢复码，再继续当前操作。</DialogDescription>
          <BackupCodes key={delivery.id} codes={delivery.backupCodes} onComplete={finish} />
        </DialogContent>
      </Dialog>
    )}
  </>;
}

function ConfirmLoginSession({ onResult }: { onResult: (owner: string | undefined) => void }) {
  const [attempt, setAttempt] = useState(0);
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);
  const finish = useEffectEvent(onResult);
  useEffect(() => {
    let active = true;
    void refreshLoginSession().then(session => {
      if (active) finish(session?.user.id);
    }, () => {
      if (active) setFailedAttempt(attempt);
    });
    return () => { active = false; };
  }, [attempt]);
  if (failedAttempt === null) return null;
  const checking = failedAttempt !== attempt;
  return <Dialog open>
    <DialogContent showCloseButton={false}>
      <DialogTitle>确认登录状态</DialogTitle>
      <DialogDescription>恢复码已生成。请保持此页面打开，重新检查登录状态后即可保存。</DialogDescription>
      <Button disabled={checking} onClick={() => setAttempt(n => n + 1)}>
        {checking ? "正在检查…" : "重新检查登录状态"}
      </Button>
    </DialogContent>
  </Dialog>;
}
