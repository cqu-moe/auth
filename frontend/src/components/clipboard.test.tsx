// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../lib/api/quicklogin.testbots";
import { useClipboardCopy } from "./clipboard";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function ClipboardProbe({ text = "probe" }: { text?: string }) {
  const { status, copy } = useClipboardCopy();
  return createElement("button", { onClick: () => void copy(text) }, status);
}

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(document, "execCommand");
  document.body.innerHTML = "";
});

it.each(["late rejection", "late success", "already copied"])(
  "only the most recent button may copy or show success after %s", async timing => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const writeText = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const fallback = vi.fn(() => true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement("div", null,
      createElement(ClipboardProbe, { text: "link A" }),
      createElement(ClipboardProbe, { text: "link B" }),
    )));
    const [a, b] = container.querySelectorAll("button");
    await act(async () => a.click());
    if (timing === "already copied") {
      await act(async () => first.resolve());
      expect(a.textContent).toBe("copied");
    }
    await act(async () => b.click());
    if (timing === "late rejection") await act(async () => first.reject(new Error("denied")));
    if (timing === "late success") await act(async () => first.resolve());
    expect(writeText.mock.calls).toEqual([["link A"], ["link B"]]);
    expect(fallback).not.toHaveBeenCalled();
    expect(a.textContent).toBe("idle");
    expect(b.textContent).toBe("copied");
    expect(vi.getTimerCount()).toBe(1);
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["newer click", "unmount"])("ignores a late clipboard rejection after %s", async reason => {
  vi.useFakeTimers();
  let reject!: (error: Error) => void;
  const delayed = new Promise<void>((_, fail) => { reject = fail; });
  const writeText = vi.fn().mockReturnValueOnce(delayed).mockResolvedValue(undefined);
  const fallback = vi.fn(() => true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(createElement(ClipboardProbe)));
  const button = container.querySelector("button")!;

  await act(async () => button.click());
  if (reason === "unmount") act(() => root.unmount());
  else await act(async () => button.click());
  await act(async () => reject(new Error("permission denied")));
  expect(fallback).not.toHaveBeenCalled();
  if (reason === "newer click") {
    expect(button.textContent).toBe("copied");
    expect(vi.getTimerCount()).toBe(1);
    act(() => root.unmount());
  }
  expect(vi.getTimerCount()).toBe(0);
});
