// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import CopyButton from "./CopyButton";
import { deferred } from "../lib/api/quicklogin.testbots";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(document, "execCommand");
  document.body.innerHTML = "";
});

describe("CopyButton", () => {
  it.each(["copied", "late success", "late failure"])(
    "resets the same button when its code changes after %s", async timing => {
      vi.useFakeTimers();
      const first = deferred<void>();
      const writeText = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
      const fallback = vi.fn(() => true);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      const render = (text: string) => act(async () => root.render(createElement(CopyButton, { text })));
      await render("111111");
      const button = container.querySelector("button")!;
      button.focus();
      act(() => vi.advanceTimersByTime(0));
      await act(async () => button.click());
      if (timing === "copied") await act(async () => first.resolve());
      await render("222222");
      if (timing === "late success") await act(async () => first.resolve());
      if (timing === "late failure") await act(async () => first.reject(new Error("denied")));
      expect(fallback).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
      expect(button.getAttribute("aria-label")).toBe("复制到剪贴板");
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => button.click());
      expect(writeText).toHaveBeenLastCalledWith("222222");
      expect(button.textContent).toBe("已复制");
      act(() => root.unmount());
    }
  );

  it.each([false, true])("reports clipboard failure without leaving a temporary field (compact=%s)", async compact => {
    const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => { throw new Error("unsupported"); });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(CopyButton, { text: "local-code", compact })));
    const button = container.querySelector("button")!;
    button.focus();
    await act(async () => button.click());
    expect(button.getAttribute("aria-label")).toBe("复制失败");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(execCommand).toHaveBeenCalledWith("copy");
    act(() => root.unmount());
  });

  it.each([false, true])("uses the fallback and restores focus after clipboard API failure (compact=%s)", async compact => {
    const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(CopyButton, { text: "local-code", compact })));
    const button = container.querySelector("button")!;
    button.focus();
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith("local-code");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(button.getAttribute("aria-label")).toBe("已复制");
    expect(button.textContent).toContain("已复制");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
    act(() => root.unmount());
  });

  it("does not run the fallback after a successful clipboard write", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => { throw new Error("fallback must not run"); });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(CopyButton, { text: "local-code" })));
    const button = container.querySelector("button")!;
    await act(async () => button.click());
    expect(button.getAttribute("aria-label")).toBe("已复制");
    expect(execCommand).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("restarts the feedback timer when copying again", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(CopyButton, { text: "local-code" })));
    const button = container.querySelector("button")!;
    await act(async () => button.click());
    act(() => vi.advanceTimersByTime(1500));
    expect(button.textContent).toContain("已复制");

    await act(async () => button.click());
    act(() => vi.advanceTimersByTime(1500));
    expect(button.textContent).toContain("已复制");
    act(() => vi.advanceTimersByTime(500));
    expect(button.textContent).toContain("复制");
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("copies with iconOnly=%s, resets its label, and clears its timer on unmount", async (iconOnly) => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(CopyButton, { text: "local-code", iconOnly })));
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("复制到剪贴板");
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith("local-code");
    expect(button.textContent).toContain("已复制");
    expect(button.getAttribute("aria-label")).toBe("已复制");
    act(() => vi.advanceTimersByTime(2000));
    expect(button.textContent).toContain("复制");
    expect(button.getAttribute("aria-label")).toBe("复制到剪贴板");
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});
