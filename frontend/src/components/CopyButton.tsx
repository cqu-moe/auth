import { useEffect, useRef, useState } from "react";
import { Check, Copy, CircleAlert } from "lucide-react";
import { Button } from "@cqu-moe/ui";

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
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const notify = (success: boolean) => {
    setStatus(success ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus("idle"), !success ? 3500 : compact ? 1500 : 2000);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      notify(true);
    } catch {
      if (compact) return notify(false);
      const previous = document.activeElement;
      const textarea = document.createElement("textarea");
      textarea.value = content;
      textarea.readOnly = true;
      textarea.className = "sr-only";
      document.body.appendChild(textarea);
      try {
        textarea.select();
        notify(document.execCommand("copy"));
      } catch {
        notify(false);
      } finally {
        textarea.remove();
        if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
      }
    }
  };

  const label = status === "failed" ? "复制失败" : status === "copied" ? "已复制" : idleLabel ?? "复制";
  return (
    <Button
      type="button"
      variant={iconOnly ? "ghost" : "outline"}
      size={iconOnly ? "icon" : compact ? "xs" : "sm"}
      className={iconOnly ? "size-11 shrink-0" : undefined}
      aria-label={status === "idle" ? idleLabel ?? "复制到剪贴板" : label}
      title={iconOnly ? label : undefined}
      onClick={() => void copy()}
    >
      {status === "failed" ? (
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
