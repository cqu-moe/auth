import { useCallback, useLayoutEffect, useRef, useState } from "react";

type ClipboardStatus = "idle" | "copied" | "error";

// All buttons write to one clipboard. Keep only the feedback owner, never the text.
let activeCopy: { reset: () => void } | null = null;

export function useClipboardCopy(text: string, successDuration = 2000) {
  const [status, setStatus] = useState<ClipboardStatus>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = useCallback(() => {
    clearTimeout(timer.current);
    setStatus("idle");
  }, []);

  // A live code can change in place. Invalidate its write before painting the
  // replacement, without remounting the focused button.
  useLayoutEffect(() => () => {
    if (activeCopy?.reset !== reset) return;
    activeCopy = null;
    reset();
  }, [reset, text]);

  const copy = async () => {
    activeCopy?.reset();
    const attempt = { reset };
    activeCopy = attempt;
    let success = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // A late permission denial must not overwrite a newer copy or a closed dialog.
      if (attempt !== activeCopy) return;
      success = copyWithFallback(text);
    }
    if (attempt !== activeCopy) return;
    setStatus(success ? "copied" : "error");
    timer.current = setTimeout(() => {
      if (attempt !== activeCopy) return;
      activeCopy = null;
      setStatus("idle");
    }, success ? successDuration : 3500);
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
