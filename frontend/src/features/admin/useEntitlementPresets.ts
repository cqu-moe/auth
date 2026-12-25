import { useCallback, useEffect, useRef, useState } from "react";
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

type PresetList =
  | { phase: "loading" | "error"; presets: EntitlementPreset[] | null }
  | { phase: "ready"; presets: EntitlementPreset[] };

export function useEntitlementPresets() {
  const [list, setList] = useState<PresetList>({ phase: "loading", presets: null });
  const request = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setList(current => ({ phase: "loading", presets: current.presets }));
    try {
      const response = await adminFetch("/admin/entitlement-presets", { signal });
      const body = response.ok ? await response.json() as { data?: unknown } | null : null;
      if (!body || !Array.isArray(body.data) || !body.data.every(isEntitlementPreset)) {
        throw new TypeError("Invalid entitlement presets response");
      }
      if (!signal.aborted) setList({ phase: "ready", presets: body.data });
    } catch {
      if (!signal.aborted) setList(current => ({ phase: "error", presets: current.presets }));
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => request.current?.abort();
  }, [reload]);

  const options = (list.presets ?? []).map(preset => ({
    value: preset.name,
    label: preset.name,
    hint: `${preset.items.length} 项能力`,
  }));
  return { ...list, options, reload };
}
