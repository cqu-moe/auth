// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi } from "../../lib/api/quicklogin.testbots";
import { adminFetch } from "../../lib/api/admin";
import { InvitationsSection } from "./InvitationsSection";

vi.mock("../../lib/api/admin", async (original) => ({
  ...(await original<typeof import("../../lib/api/admin")>()),
  adminFetch: vi.fn(),
}));

const invite = {
  code: "TESTCODE", status: "active", expiresAt: "2030-06-01T00:00:00Z",
  preset: "学生", registrationUrl: "https://example.org/register?code=TESTCODE",
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await cleanupUi();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function setup(
  deleteStatus: number,
  refreshStatus: number,
  createdStatus = "active",
  revokeCode = invite.code,
) {
  let created = false;
  let deleted = false;
  vi.mocked(adminFetch).mockImplementation(async (path, init) => {
    if (path === "/admin/registration-settings") return Response.json({ data: {} });
    if (path === "/admin/entitlement-presets") return Response.json({ data: [] });
    if (path === `/admin/registration-invitations/${revokeCode}` && init?.method === "DELETE") {
      deleted = deleteStatus === 204;
      return new Response(null, { status: deleteStatus });
    }
    if (path !== "/admin/registration-invitations") throw new Error(path);
    if (init?.method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    // A stale replica may return the old active snapshot even on a successful read.
    const data = created ? [
      { ...invite, status: deleted ? createdStatus : "active" },
      {
        ...invite,
        code: "OTHER",
        status: revokeCode === "OTHER" && deleted ? "revoked" : "active",
      },
    ] : [];
    return Response.json({ data }, { status: deleted ? refreshStatus : 200 });
  });
  const root = await renderUi(createElement(InvitationsSection));
  const generate = [...root.querySelectorAll("button")].find(el => el.textContent === "生成邀请");
  if (!generate) throw new Error("Missing create invitation action");
  await click(generate);
  expect(root.querySelector('[aria-label="注册链接"]')).toBeTruthy();
  const [row, other] = root.querySelectorAll("tbody tr");
  const target = revokeCode === invite.code ? row : other;
  const revoke = [...target.querySelectorAll("button")].find(el => el.textContent === "撤销");
  if (!revoke) throw new Error("Missing revoke action");
  await click(revoke);
  return { root, row, other };
}

it.each([503, 200])("keeps a confirmed revocation when refresh returns %i with stale data", async status => {
  const { root, row, other } = await setup(204, status);
  expect(root.querySelector('[aria-label="注册链接"]')).toBeNull();
  expect(row.textContent).toContain("已撤销");
  expect(row.querySelector("button")).toBeNull();
  expect(other.textContent).toContain("可使用");
  expect(other.querySelector('[aria-label="复制链接"]')).toBeTruthy();
  if (status === 503) expect(root.textContent).toContain("加载注册邀请失败");
});

it("keeps the link and allows retry when DELETE itself fails", async () => {
  const { root, row } = await setup(503, 200);
  expect(root.textContent).toContain("撤销邀请码失败");
  expect(root.querySelector('[aria-label="注册链接"]')).toBeTruthy();
  expect(row.textContent).toContain("可使用");
  expect(row.querySelector('[aria-label="复制链接"]')).toBeTruthy();
  expect(row.textContent).toContain("撤销");
});

it.each(["revoked", "used", "expired"] as const)(
  "removes created copy actions when refreshing after another revocation returns A as %s",
  async status => {
    const { root, row, other } = await setup(204, 200, status, "OTHER");
    const statusLabel = { revoked: "已撤销", used: "已使用", expired: "已过期" };

    expect(root.textContent).not.toContain("注册链接已生成");
    expect(root.querySelector('[aria-label="复制邀请码"]')).toBeNull();
    expect(root.querySelector('[aria-label="复制链接"]')).toBeNull();
    expect(row.textContent).toContain(statusLabel[status]);
    expect(row.querySelector('[aria-label="复制链接"]')).toBeNull();
    expect(row.querySelectorAll("button")).toHaveLength(status === "expired" ? 1 : 0);
    expect(other.textContent).toContain("已撤销");
    expect(other.querySelector("button")).toBeNull();
  },
);

it("keeps the created link when the first list refresh fails", async () => {
  let created = false;
  vi.mocked(adminFetch).mockImplementation(async (path, init) => {
    if (path === "/admin/registration-settings") return Response.json({ data: {} });
    if (path === "/admin/entitlement-presets") return Response.json({ data: [] });
    if (path !== "/admin/registration-invitations") throw new Error(path);
    if (init?.method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    return Response.json({ data: [] }, { status: created ? 503 : 200 });
  });
  const root = await renderUi(createElement(InvitationsSection));
  const generate = [...root.querySelectorAll("button")].find(el => el.textContent === "生成邀请");
  if (!generate) throw new Error("Missing create invitation action");
  await click(generate);

  expect(root.textContent).toContain("加载注册邀请失败");
  expect(root.querySelector<HTMLInputElement>('[aria-label="注册链接"]')?.value).toBe(invite.registrationUrl);
  expect(root.querySelector('[aria-label="复制邀请码"]')).toBeTruthy();
  expect(root.querySelector('[aria-label="复制链接"]')).toBeTruthy();
});
