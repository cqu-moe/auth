import { Check, Copy, CircleAlert } from "lucide-react";
import { Button } from "@cqu-moe/ui";
import { useClipboardCopy } from "./clipboard";

export default function CopyButton({
  text,
  value,
  label: idleLabel,
  compact = false,
  iconOnly = false,
}: {
  text?: string;
  value?: string;
  label?: string;
  compact?: boolean;
  iconOnly?: boolean;
}) {
  const content = text ?? value ?? "";
  const { status, copy } = useClipboardCopy(compact ? 1500 : 2000);

  const label = status === "error" ? "复制失败" : status === "copied" ? "已复制" : idleLabel ?? "复制";
  return (
    <Button
      type="button"
      variant={iconOnly ? "ghost" : "outline"}
      size={iconOnly ? "icon" : compact ? "xs" : "sm"}
      className={iconOnly ? "size-11 shrink-0" : undefined}
      aria-label={status === "idle" ? idleLabel ?? "复制到剪贴板" : label}
      title={iconOnly ? label : undefined}
      onClick={() => void copy(content)}
    >
      {status === "error" ? (
        <CircleAlert aria-hidden="true" className="text-destructive" />
      ) : status === "copied" ? (
        <Check aria-hidden="true" className="text-success" />
      ) : (
        <Copy aria-hidden="true" />
      )}
      <span className={iconOnly ? "sr-only" : undefined} aria-live="polite">{label}</span>
    </Button>
  );
}
