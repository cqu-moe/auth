// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import OAuthPermissions from "./OAuthPermissions";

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
});

it("explains the QuickLogin device scope without showing the raw scope name", () => {
  act(() => root.render(createElement(OAuthPermissions, {
    scopes: ["openid", "cqu:quicklogin:device"],
  })));

  expect(container.textContent).toContain("QuickLogin 浏览器设备");
  expect(container.textContent).toContain("允许当前浏览器使用 QuickLogin 保持学校账号登录");
  expect(container.textContent).not.toContain("cqu:quicklogin:device");
});

it("explains openid as an account identifier provided to the app", () => {
  act(() => root.render(createElement(OAuthPermissions, { scopes: ["openid"] })));

  expect(container.textContent).toContain("身份验证");
  expect(container.textContent).toContain("确认你的登录身份，并向应用提供用于识别你的账号 ID");
  expect(container.textContent).not.toContain("确认你已登录 CQU Moe");
});

it("shows school-specific consent text and preserves the fallback for other scopes", () => {
  act(() => root.render(createElement(OAuthPermissions, {
    scopes: ["cqu:ticket:jxpj", "cqu:ticket:library", "custom"],
  })));

  expect(container.textContent).toContain("教学评价代表你访问重庆大学教学评价系统");
  expect(container.textContent).toContain("图书馆代表你访问重庆大学图书馆系统");
  expect(container.textContent).toContain("custom");
  expect(container.textContent).toContain("请向应用提供方确认此权限的用途");
});
