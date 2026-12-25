import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@cqu-moe/ui";
import MenuSelect from "../../components/MenuSelect";
import { adminFetch } from "../../lib/api/admin";
import type { EntitlementPreset } from "../../lib/api/types";

function isEntitlementPreset(value: unknown): value is EntitlementPreset {
  if (typeof value !== "object" || value === null) return false;
  const preset = value as Record<string, unknown>;
  if (
    typeof preset.name !== "string"
    || typeof preset.updatedAt !== "string"
    || !Array.isArray(preset.items)
  ) return false;
  return preset.items.every(item => {
    if (typeof item !== "object" || item === null) return false;
    const entitlement = item as Record<string, unknown>;
    return typeof entitlement.subsystem === "string"
      && typeof entitlement.capability === "string"
      && typeof entitlement.value === "string";
  });
}

export function InvitationPresetSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [presets, setPresets] = useState<EntitlementPreset[]>([]);
  const [error, setError] = useState("");
  const request = useRef(0);

  const loadPresets = useCallback(async () => {
    const currentRequest = ++request.current;
    setError("");
    try {
      const response = await adminFetch("/admin/entitlement-presets");
      if (!response.ok) throw new Error("Failed to load entitlement presets");
      const body = await response.json() as { data?: unknown } | null;
      if (!body || !Array.isArray(body.data) || !body.data.every(isEntitlementPreset)) {
        throw new TypeError("Invalid entitlement presets response");
      }
      if (currentRequest === request.current) setPresets(body.data);
    } catch {
      if (currentRequest === request.current) {
        setError("无法读取权益预设，仍可使用默认权益生成邀请。");
      }
    }
  }, []);

  useEffect(() => {
    void loadPresets();
    return () => {
      request.current += 1;
    };
  }, [loadPresets]);

  return (
    <>
      <MenuSelect
        value={value}
        onChange={onChange}
        options={[
          { value: "", label: "跟随默认权益" },
          ...presets.map(preset => ({
            value: preset.name,
            label: preset.name,
            hint: `${preset.items.length} 项能力`,
          })),
        ]}
        aria-label="新邀请的权益预设"
        className="w-full"
      />
      {error && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void loadPresets()}>
            重新加载预设
          </Button>
        </div>
      )}
    </>
  );
}
