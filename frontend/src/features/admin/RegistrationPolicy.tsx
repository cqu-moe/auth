import { useEffect, useState } from "react";
import { Button } from "@cqu-moe/ui";
import { adminErrorMessage, adminFetch } from "../../lib/api/admin";
import { RegistrationPolicySkeleton } from "./AdminSkeletons";
import { Toggle } from "./ui";

const path = "/admin/registration-settings";

type Policy =
  | { phase: "loading" }
  | { phase: "unavailable" }
  | { phase: "ready" | "saving"; required: boolean; error?: string };

export function RegistrationPolicy() {
  const [policy, setPolicy] = useState<Policy>({ phase: "loading" });

  useEffect(() => {
    if (policy.phase !== "loading") return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const response = await adminFetch(path, { signal });
        const body = response.ok ? await response.json() : null;
        const required = body?.data?.invitationRequired;
        if (signal.aborted) return;
        setPolicy(typeof required === "boolean" ? { phase: "ready", required } : { phase: "unavailable" });
      } catch {
        if (!signal.aborted) setPolicy({ phase: "unavailable" });
      }
    }
    void read();
    return () => controller.abort();
  }, [policy.phase]);

  if (policy.phase === "loading") return <RegistrationPolicySkeleton />;
  if (policy.phase === "unavailable") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-5">
        <p role="alert" className="text-sm text-destructive">无法读取注册政策，请重新查询。</p>
        <Button variant="outline" onClick={() => setPolicy({ phase: "loading" })}>重新查询</Button>
      </div>
    );
  }

  const save = async (required: boolean) => {
    const previous = policy.required;
    setPolicy({ phase: "saving", required: previous });
    try {
      const res = await adminFetch(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationRequired: required }),
      });
      if (res.ok) {
        setPolicy({ phase: "ready", required });
      } else {
        const error = res.status === 403 ? "需要 superAdmin 权限" : await adminErrorMessage(res, "保存注册政策失败");
        setPolicy({ phase: "ready", required: previous, error });
      }
    } catch {
      setPolicy({ phase: "ready", required: previous, error: "网络错误，请稍后重试" });
    }
  };

  return (
    <div className="border-b border-border pb-5">
      <Toggle
        checked={policy.required}
        disabled={policy.phase === "saving"}
        onChange={save}
        label="强制邀请码注册"
        hint={policy.required
          ? "注册时必须填写有效的邀请码。"
          : "开放注册，未填邀请码时使用默认权益。"}
      />
      {policy.phase === "saving" && <p role="status" className="mt-1 text-xs text-muted-foreground">保存中…</p>}
      {policy.error && <p role="alert" className="mt-1 text-sm text-destructive">{policy.error}</p>}
    </div>
  );
}
