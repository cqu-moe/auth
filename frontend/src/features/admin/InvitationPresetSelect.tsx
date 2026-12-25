import { Button } from "@cqu-moe/ui";
import MenuSelect from "../../components/MenuSelect";
import { useEntitlementPresets } from "./useEntitlementPresets";

export function InvitationPresetSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { options, phase, reload } = useEntitlementPresets();

  return (
    <>
      <MenuSelect
        value={value}
        onChange={onChange}
        options={[{ value: "", label: "跟随默认权益" }, ...options]}
        aria-label="新邀请的权益预设"
        className="w-full"
      />
      {phase === "error" && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">无法读取权益预设，仍可使用默认权益生成邀请。</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>
            重新加载预设
          </Button>
        </div>
      )}
    </>
  );
}
