import { subscribeToCodeDelivery, type Delivery } from "../lib/save-issued-codes";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";
import { authClient } from "../lib/auth-client";
import { refreshLoginSession } from "../lib/refresh-login-session";

export default function RecoveryCodeDelivery() {
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const pendingLogins = useRef(new Set<Delivery>());
  const sessionRead = useRef<symbol | null>(null);
  const [confirmation, setConfirmation] = useState<"idle" | "failed" | "retrying">("idle");
  const { data: session, isPending } = authClient.useSession();
  const userId = session?.user.id;
  const latestByOwner = useRef(new Map<string, number>());
  const saving = useRef<{ batch: Delivery; callbacks: Set<Delivery["done"]> } | null>(null);
  const settle = useCallback((saved: boolean) => {
    if (!saving.current) return;
    for (const done of saving.current.callbacks) done(saved);
    saving.current = null;
  }, []);
  const finish = () => { settle(true); setDelivery(null); };
  function followReplacement(next: Delivery) {
    const owner = next.recoveryCodeOwnerId;
    if (next.id >= (latestByOwner.current.get(owner) ?? 0)) return false;
    if (saving.current?.batch.recoveryCodeOwnerId === owner) saving.current.callbacks.add(next.done);
    else next.done(false);
    return true;
  }
  const accept = (next: Delivery) => {
    // A login refetch can publish to the store before React commits its render.
    const current = authClient.$store.atoms.session.get();
    const currentOwner = current.data?.user.id;
    if (!next.recoveryCodeOwnerId || (next.recoveryCodeOwnerId !== currentOwner && (currentOwner || !current.isPending))) {
      next.done(false);
      return;
    }
    if (followReplacement(next)) return;
    const owner = next.recoveryCodeOwnerId;
    latestByOwner.current.set(owner, next.id);
    if (saving.current && saving.current.batch.recoveryCodeOwnerId !== owner) settle(false);
    const callbacks = saving.current?.callbacks ?? new Set<Delivery["done"]>();
    callbacks.add(next.done);
    saving.current = { batch: next, callbacks };
    setDelivery(next);
  };
  async function confirmLoginSession() {
    const read = Symbol();
    sessionRead.current = read;
    setConfirmation(state => state === "idle" ? "idle" : "retrying");
    let owner;
    try {
      owner = (await refreshLoginSession())?.user.id;
    } catch {
      if (read === sessionRead.current) setConfirmation(pendingLogins.current.size ? "failed" : "idle");
      return;
    }
    // A later login response may have changed the cookie during this read.
    if (read !== sessionRead.current) return;
    setConfirmation("idle");
    for (const receipt of pendingLogins.current) {
      if (receipt.recoveryCodeOwnerId === owner) accept(receipt);
      else receipt.done(false);
    }
    pendingLogins.current.clear();
  }
  const receiveDelivery = useEffectEvent((next: Delivery) => {
    const pending = pendingLogins.current;
    if (next.source === "login") {
      if (!followReplacement(next)) pending.add(next);
      void confirmLoginSession();
      return;
    }
    accept(next);
    for (const receipt of pending) {
      if (followReplacement(receipt)) pending.delete(receipt);
    }
    if (!pending.size) setConfirmation("idle");
  });
  useLayoutEffect(() => {
    const pending = pendingLogins.current;
    const unsubscribe = subscribeToCodeDelivery(next => receiveDelivery(next));
    return () => {
      unsubscribe();
      sessionRead.current = null;
      for (const item of pending) item.done(false);
      pending.clear();
      settle(false);
    };
  }, [settle]);
  const otherAccount = delivery !== null && delivery.recoveryCodeOwnerId !== userId;
  useEffect(() => {
    if (otherAccount && !isPending && saving.current?.batch === delivery) {
      settle(false);
      setDelivery(null);
    }
  }, [otherAccount, isPending, delivery, settle]);
  return <>
    {confirmation !== "idle" && <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogTitle>确认登录状态</DialogTitle>
        <DialogDescription>恢复码已生成。请保持此页面打开，重新检查登录状态后即可保存。</DialogDescription>
        <Button disabled={confirmation === "retrying"} onClick={() => void confirmLoginSession()}>
          {confirmation === "retrying" ? "正在检查…" : "重新检查登录状态"}
        </Button>
      </DialogContent>
    </Dialog>}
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
