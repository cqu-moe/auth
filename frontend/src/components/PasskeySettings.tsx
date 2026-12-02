import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ActionButton, Alert, AlertDescription, Button, Dialog, DialogContent,
  DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Label, toast,
} from "@cqu-moe/ui";
import { KeyRound, Plus } from "lucide-react";
import { authClient } from "../lib/auth-client";
import { beginCodeDelivery, type MayIssueCodes } from "../lib/save-issued-codes";
import { securityRequest } from "../lib/security-request";
import { PasskeySkeleton } from "./SettingsSkeletons";
import SettingsCard from "./SettingsCard";

type Key = { id: string; name?: string | null; deleteDisabledReason?: string | null };
type Editor = { kind: "add" } | { kind: "rename" | "delete"; key: Key };

export default function PasskeySettings() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [nameError, setNameError] = useState("");
  const busyRef = useRef(false);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);

  const load = async () => {
    setLoading(true);
    setLoadError("");
    try {
      const { data, error } = await authClient.passkey.listUserPasskeys();
      if (error) setLoadError("无法读取 Passkey，请重新加载。");
      else setKeys(data ?? []);
    } catch { setLoadError("无法读取 Passkey，请检查网络后重新加载。"); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);

  const openEditor = (next: Editor, trigger: HTMLButtonElement) => {
    returnFocus.current = trigger;
    setName(next.kind === "rename" ? next.key.name ?? "" : "");
    setError("");
    setNameError("");
    setEditor(next);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editor || busyRef.current) return;
    const trimmedName = name.trim();
    if (editor.kind !== "delete" && !trimmedName) {
      setNameError("请输入一个方便辨认的名称。");
      nameInput.current?.focus();
      return;
    }
    if (editor.kind === "rename" && trimmedName === editor.key.name) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    const deliver = beginCodeDelivery();
    try {
      const result = editor.kind === "add"
        ? await authClient.passkey.addPasskey({ name: trimmedName })
        : editor.kind === "rename"
          ? await authClient.passkey.updatePasskey({ id: editor.key.id, name: trimmedName })
          : { error:null, data:await securityRequest("passkey/delete-passkey",{id:editor.key.id,confirm:true}) };
      if (result.error) {
        setError("操作未完成，请确认设备验证后重试。");
        return;
      }
      // Once the write succeeds, a failed refresh must not invite a duplicate write.
      const data = result.data as (MayIssueCodes & { sessionRotated?: boolean }) | null;
      setEditor(null);
      if (data?.backupCodes && !await deliver(data)) return;
      if (data?.sessionRotated) window.dispatchEvent(new Event("auth:sudo-ended"));
      else await load();
      toast.success(editor.kind === "add" ? "Passkey 已添加" : editor.kind === "rename" ? "名称已更新" : "Passkey 已删除");
    } catch { setError("Passkey 操作未完成，请重试。"); }
    finally { busyRef.current = false; setBusy(false); }
  };

  const deleting = editor?.kind === "delete";
  const title = deleting ? "删除 Passkey" : editor?.kind === "rename" ? "重命名 Passkey" : "添加 Passkey";

  return <>
    <SettingsCard title="Passkey" description="使用指纹、面容或设备 PIN 登录和验证身份。" action={
      <Button ref={addButton} type="button" variant="outline" className="min-h-11" disabled={busy || loading} onClick={event => openEditor({ kind: "add" }, event.currentTarget)}>
        <Plus aria-hidden="true" />添加 Passkey
      </Button>
    }>
      <div className="grid gap-3" aria-busy={loading}>
        {loadError && <Alert variant="destructive">
          <AlertDescription>
            <p>{loadError}</p>
            <Button type="button" variant="outline" size="sm" className="mt-3 min-h-11" onClick={() => void load()}>重新加载</Button>
          </AlertDescription>
        </Alert>}
        {loading && keys.length === 0 && <PasskeySkeleton />}
        {!loading && !loadError && keys.length === 0 && <p className="field-hint">尚未添加 Passkey。</p>}
        {keys.length > 0 && <ul aria-label="已添加的 Passkey" className="divide-y divide-border">
          {keys.map(key => <li key={key.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-3 max-sm:grid-cols-1">
            <div className="flex min-w-0 items-center gap-3">
              <KeyRound size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 break-all">{key.name || "未命名 Passkey"}</span>
            </div>
            <div className="flex items-center gap-1">
              <Button type="button" variant="ghost" size="sm" className="min-h-11" disabled={busy || loading} aria-label={`重命名 ${key.name || "未命名 Passkey"}`} onClick={event => openEditor({ kind: "rename", key }, event.currentTarget)}>重命名</Button>
              <Button type="button" variant="destructive" size="sm" className="min-h-11" disabled={busy || loading || !!key.deleteDisabledReason} aria-label={`删除 ${key.name || "未命名 Passkey"}`} onClick={event => openEditor({ kind: "delete", key }, event.currentTarget)}>删除</Button>
            </div>
            {key.deleteDisabledReason && <p className="col-span-full">{key.deleteDisabledReason}</p>}
          </li>)}
        </ul>}
      </div>
    </SettingsCard>
    <Dialog open={editor !== null} onOpenChange={open => { if (!open && !busyRef.current) setEditor(null); }}>
      <DialogContent className="max-w-sm" showCloseButton={!busy}
        onOpenAutoFocus={event => {
          if (window.matchMedia?.("(pointer: coarse)").matches) {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const target = returnFocus.current;
          (target?.isConnected && !target.disabled ? target : addButton.current)?.focus();
        }}
        onEscapeKeyDown={event => { if (busyRef.current) event.preventDefault(); }}
        onPointerDownOutside={event => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {deleting ? "删除后，将无法使用此 Passkey 登录。如果这是最后一种二次验证方式，移除后仅凭密码即可登录，所有恢复码都会失效。"
              : editor?.kind === "rename" ? "修改显示名称，方便区分不同设备。"
                : "为这个 Passkey 起个名称，再按照设备提示完成验证。"}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={event => void save(event)} className="space-y-4" noValidate>
          {deleting ? <p className="break-all text-sm font-medium">{editor.key.name || "未命名 Passkey"}</p> : <div className="space-y-2">
            <Label htmlFor="passkey-name">名称</Label>
            <Input ref={nameInput} id="passkey-name" value={name} onChange={event => {
              setName(event.target.value);
              if (nameError && event.target.value.trim()) setNameError("");
              setError("");
            }} placeholder="例如：我的手机" maxLength={100} disabled={busy} autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true"
              required aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "passkey-name-error" : undefined} />
            {nameError && <p id="passkey-name-error" role="alert" className="field-error">{nameError}</p>}
          </div>}
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setEditor(null)}>取消</Button>
            <ActionButton type="submit" className="min-h-11" variant={deleting ? "destructive" : "default"}
              state={busy ? "loading" : error ? "error" : "idle"}
              disabled={editor?.kind === "rename" && name.trim() === editor.key.name}
              labels={{ idle: deleting ? "确认删除" : editor?.kind === "rename" ? "保存名称" : "添加并保存", loading: "正在验证…", success: "已完成", error: "重试" }} />
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>;
}
