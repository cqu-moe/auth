import { useEffect, useRef, useState } from "react";

type ClipboardStatus = "idle" | "copied" | "error";

export function useClipboardCopy(successDuration = 2000) {
  const [status, setStatus] = useState<ClipboardStatus>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(0);

  useEffect(() => () => {
    latest.current++;
    clearTimeout(timer.current);
  }, []);

  const copy = async (text: string) => {
    const attempt = ++latest.current;
    clearTimeout(timer.current);
    setStatus("idle");
    let success = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // A late permission denial must not overwrite a newer copy or a closed dialog.
      if (attempt !== latest.current) return;
      success = copyWithFallback(text);
    }
    if (attempt !== latest.current) return;
    setStatus(success ? "copied" : "error");
    timer.current = setTimeout(() => setStatus("idle"), success ? successDuration : 3500);
  };

  return { status, copy };
}

function copyWithFallback(text: string): boolean {
  const previousFocus = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.className = "sr-only";
  const container = previousFocus?.closest('[role="dialog"]') ?? document.body;
  container.appendChild(textarea);

  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    restoreFocus(previousFocus);
  }
}

function restoreFocus(element: Element | null): void {
  if (!(element instanceof HTMLElement)) return;
  try {
    element.focus({ preventScroll: true });
  } catch {
    return;
  }
}
