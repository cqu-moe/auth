import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import TwoFactorSettings, { BackupCodes } from "./TwoFactorSettings";
import { completeTotpEnrollment, shouldShowEnrollmentBackupCodes } from "../lib/two-factor";

// ThemeProvider 监听系统主题偏好，node/jsdom 测试环境没有 matchMedia。
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
}));

describe("two-factor settings page", () => {
  it("reveals issued backup codes before a failed session refresh", async () => {
    const events: string[] = [];

    await expect(completeTotpEnrollment({
      verifyTotp: async () => {
        events.push("verified");
        return { error: null };
      },
      revealBackupCodes: () => events.push("backup-codes"),
      refetchSession: async () => {
        events.push("refresh");
        throw new Error("session refresh refused");
      },
    })).resolves.toBeNull();

    expect(events).toEqual(["verified", "backup-codes", "refresh"]);
  });

  it("keeps newly issued backup codes visible even after session refresh marks 2FA enabled", () => {
    expect(shouldShowEnrollmentBackupCodes("backup-codes", true)).toBe(true);
    expect(shouldShowEnrollmentBackupCodes("scan", true)).toBe(false);
  });

  it("relies on the parent sudo gate and keeps recovery codes hidden until they are issued", () => {
    const html = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: ["/settings/security/two-factor"] },
          createElement(TwoFactorSettings)
        )
      )
    );

    expect(html).toContain("设置二次验证");
    expect(html).toContain("绑定身份验证器");
    expect(html).not.toContain("当前密码");
    expect(html).not.toContain("备用恢复码");
  });

  it("reserves the QR target while generation is pending and keeps the manual-key fallback available", () => {
    const html = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: ["/settings/two-factor"] },
          createElement(TwoFactorSettings, {
            initialEnrollment: {
              totpURI: "otpauth://totp/CQU%20Auth:user@example.com?secret=ABCDEFGH&issuer=CQU%20Auth",
              backupCodes: ["recovery-fallback-x"],
            },
          })
        )
      )
    );

    expect(html).toContain("正在生成二维码…");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('alt="二次验证二维码"');
    expect(html).toContain("手动输入密钥");
    expect(html).toContain("ABCDEFGH");
    expect(html).not.toContain("recovery-fallback-x");
  });

  it("offers recovery codes as a downloadable file while keeping copy available", () => {
    const html = renderToStaticMarkup(
      createElement(BackupCodes, {
        codes: ["recovery-alpha", "recovery-beta"],
        onComplete: () => undefined,
      })
    );

    expect(html).toContain("下载恢复码");
    expect(html).toContain("复制全部");
    expect(html).toContain("完成设置");
    expect(html).toContain("disabled");
  });
});
