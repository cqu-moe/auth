// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupCodes } from "./BackupCodes";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(document, "execCommand");
  vi.useRealTimers();
});

function getCopyAllButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button"))
    .find((candidate) => candidate.textContent?.includes("复制全部"));
  if (!button) throw new Error("Copy all button not found");
  return button;
}

it("copies all recovery codes through the fallback and restores focus", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const execCommand = vi.fn(() => true);
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  act(() => root.render(createElement(BackupCodes, {
    codes: ["recovery-alpha", "recovery-beta"],
    onComplete: () => undefined,
  })));
  const button = getCopyAllButton();
  button.focus();

  await act(async () => button.click());

  expect(writeText).toHaveBeenCalledWith("recovery-alpha\nrecovery-beta");
  expect(execCommand).toHaveBeenCalledWith("copy");
  expect(button.textContent).toContain("已复制");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("clears the recovery-code failure alert on the shared timer", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const execCommand = vi.fn(() => false);
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  act(() => root.render(createElement(BackupCodes, {
    codes: ["recovery-alpha"],
    onComplete: () => undefined,
  })));
  const button = getCopyAllButton();

  await act(async () => button.click());
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("复制失败，请下载恢复码或手动保存。");

  act(() => vi.advanceTimersByTime(3500));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the recovery-specific failure alert when the fallback throws", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const execCommand = vi.fn(() => { throw new Error("unsupported"); });
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  act(() => root.render(createElement(BackupCodes, {
    codes: ["recovery-alpha"],
    onComplete: () => undefined,
  })));
  const button = getCopyAllButton();
  button.focus();

  await act(async () => button.click());

  expect(button.textContent).toContain("复制全部");
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("复制失败，请下载恢复码或手动保存。");
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(button);
});
