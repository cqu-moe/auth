// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, deferred, renderUi, settleUi } from "../../lib/api/quicklogin.testbots";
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
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function button(root: ParentNode, label: string) {
  const match = [...root.querySelectorAll("button")].find(el => el.textContent === label);
  if (!match) throw new Error(`Missing action: ${label}`);
  return match;
}

const otherInvite = { ...invite, code: "OTHER", registrationUrl: "https://example.org/register?code=OTHER" };

async function renderInvitations(
  request: (method: string, path: string) => Response | Promise<Response>,
  settings: (method: string) => Response | Promise<Response> = () => Response.json({ data: { invitationRequired: false } }),
  presets: () => Response | Promise<Response> = () => Response.json({ data: [] }),
) {
  vi.mocked(adminFetch).mockImplementation(async (path, init) => {
    const method = init?.method ?? "GET";
    if (path === "/admin/registration-settings") return settings(method);
    if (path === "/admin/entitlement-presets") return presets();
    if (path.startsWith("/admin/registration-invitations")) return request(method, path);
    throw new Error(path);
  });
  return renderUi(createElement(InvitationsSection));
}

it.each(["HTTP error", "malformed data", "network error"])(
  "keeps unknown policy out of the switch and retries only the policy after %s", async failure => {
    let reads = 0;
    const root = await renderInvitations(() => Response.json({ data: [invite] }), method => {
      if (method !== "GET") throw new Error("unexpected policy mutation");
      if (++reads > 1) return Response.json({ data: { invitationRequired: false } });
      if (failure === "network error") throw new Error("offline");
      if (failure === "malformed data") return Response.json({ data: { invitationRequired: "false" } });
      return new Response(null, { status: 503 });
    });
    expect(root.querySelector('[role="switch"]')).toBeNull();
    expect(root.textContent).not.toContain("注册时必须填写");
    expect(root.textContent).not.toContain("开放注册");
    expect(root.textContent).toContain("无法读取注册政策");
    expect(button(root, "生成邀请").disabled).toBe(false);
    expect(root.querySelector("tbody")?.textContent).toContain(invite.code);
    await click(button(root, "重新查询"));
    expect(root.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(root.textContent).toContain("开放注册");
    expect(vi.mocked(adminFetch).mock.calls.filter(([path]) => path !== "/admin/registration-settings")).toHaveLength(2);
  },
);

it("does not block the invitation list or expose an editable switch while policy is pending", async () => {
  const policy = deferred<Response>();
  const root = await renderInvitations(() => Response.json({ data: [invite] }), () => policy.promise);
  expect(root.querySelector('[role="switch"]')).toBeNull();
  expect(button(root, "生成邀请").disabled).toBe(false);
  policy.resolve(Response.json({ data: { invitationRequired: true } }));
  await settleUi();
  expect(root.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
});

it("loads presets in parallel with the list and keeps them mounted on list retry", async () => {
  const pendingList = deferred<Response>();
  let reads = 0;
  let presetReads = 0;
  const root = await renderInvitations(
    () => ++reads === 1 ? pendingList.promise : Response.json({ data: [invite] }),
    undefined,
    () => {
      presetReads++;
      return Response.json({ data: [] });
    },
  );
  expect(presetReads).toBe(1);
  expect(button(root, "生成邀请").disabled).toBe(false);
  pendingList.resolve(new Response(null, { status: 503 }));
  await settleUi();
  expect(button(root, "生成邀请").disabled).toBe(false);
  await click(button(root, "重试"));
  expect(root.querySelector("tbody")?.textContent).toContain(invite.code);
  expect(presetReads).toBe(1);
});

it("does not let slow presets block the list, default creation, or revocation", async () => {
  const pendingPresets = deferred<Response>();
  let created = false;
  let presetReads = 0;
  const root = await renderInvitations(method => {
    if (method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ data: created ? [invite] : [] });
  }, undefined, () => {
    presetReads++;
    return pendingPresets.promise;
  });

  expect(root.textContent).toContain("暂无注册邀请");
  expect(button(root, "生成邀请").disabled).toBe(false);
  await click(button(root, "生成邀请"));
  const createRequest = vi.mocked(adminFetch).mock.calls.find(([, init]) => init?.method === "POST");
  expect(createRequest?.[1]?.body).toBe(JSON.stringify({ preset: null }));
  expect(root.querySelector<HTMLInputElement>('[aria-label="注册链接"]')?.value).toBe(invite.registrationUrl);

  const newest = root.querySelector("tbody tr")!;
  await click(button(newest, "撤销"));
  expect(newest.textContent).toContain("已撤销");
  expect(root.textContent).not.toContain("加载注册邀请失败");
  expect(presetReads).toBe(1);

  pendingPresets.resolve(Response.json({ data: [] }));
  await settleUi();
  expect(presetReads).toBe(1);
});

it.each([
  "network error",
  "non-ok response",
  "malformed JSON",
  "missing data",
  "non-array data",
  "malformed preset",
] as const)("keeps default creation available and retries preset loading locally after %s", async failure => {
  let presetReads = 0;
  const root = await renderInvitations(method => method === "POST"
    ? Response.json({ data: invite }, { status: 201 })
    : Response.json({ data: [invite] }), undefined, () => {
    presetReads++;
    if (presetReads > 1) {
      return Response.json({ data: [{ name: "学生", items: [], updatedAt: "2030-01-01T00:00:00Z" }] });
    }
    switch (failure) {
      case "network error": throw new Error("offline");
      case "non-ok response": return new Response(null, { status: 503 });
      case "malformed JSON": return new Response("{");
      case "missing data": return Response.json({});
      case "non-array data": return Response.json({ data: {} });
      case "malformed preset": return Response.json({ data: [{ name: "学生" }] });
    }
  });

  expect(root.querySelector("tbody")?.textContent).toContain(invite.code);
  expect(root.textContent).toContain("无法读取权益预设，仍可使用默认权益生成邀请。");
  expect(root.textContent).not.toContain("加载注册邀请失败");
  expect(button(root, "生成邀请").disabled).toBe(false);

  await click(button(root, "生成邀请"));
  const createRequest = vi.mocked(adminFetch).mock.calls.find(([, init]) => init?.method === "POST");
  expect(createRequest?.[1]?.body).toBe(JSON.stringify({ preset: null }));
  expect(root.textContent).toContain("注册链接已生成");
  expect(presetReads).toBe(1);

  const listReadsBeforeRetry = vi.mocked(adminFetch).mock.calls
    .filter(([path, init]) => path === "/admin/registration-invitations" && !init?.method).length;
  await click(button(root, "重新加载预设"));
  expect(presetReads).toBe(2);
  expect(root.textContent).not.toContain("无法读取权益预设");
  expect(button(root, "生成邀请").disabled).toBe(false);
  expect(vi.mocked(adminFetch).mock.calls
    .filter(([path, init]) => path === "/admin/registration-invitations" && !init?.method)).toHaveLength(listReadsBeforeRetry);
});

it("does not reload presets when the invitation list refreshes", async () => {
  let presetReads = 0;
  let listReads = 0;
  const root = await renderInvitations(method => {
    if (method === "POST") return Response.json({ data: invite }, { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    listReads++;
    return Response.json({ data: [invite] }, { status: listReads === 2 ? 503 : 200 });
  }, undefined, () => {
    presetReads++;
    return Response.json({ data: [{ name: "学生", items: [], updatedAt: "2030-01-01T00:00:00Z" }] });
  });

  expect(presetReads).toBe(1);
  await click(button(root, "生成邀请"));
  expect(root.textContent).toContain("加载注册邀请失败");
  await click(button(root, "刷新列表"));
  expect(listReads).toBe(3);
  await click(button(root, "撤销"));
  expect(listReads).toBe(4);
  expect(presetReads).toBe(1);
});

it("does not roll back a policy save or reload presets when invitations change", async () => {
  const save = deferred<Response>();
  const stalePolicy = deferred<Response>();
  let policyReads = 0;
  let created = false;
  const root = await renderInvitations(method => {
    if (method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ data: created ? [invite] : [] });
  }, method => {
    if (method === "PUT") return save.promise;
    if (++policyReads > 1) return stalePolicy.promise;
    return Response.json({ data: { invitationRequired: false } });
  });

  const policy = () => root.querySelector('[role="switch"]')!;
  expect(policy().getAttribute("aria-checked")).toBe("false");
  await click(policy());
  await click(button(root, "生成邀请"));
  save.resolve(Response.json({ data: { invitationRequired: true } }));
  await settleUi();
  stalePolicy.resolve(Response.json({ data: { invitationRequired: false } }));
  await settleUi();
  expect(policy().getAttribute("aria-checked")).toBe("true");
  await click(button(root, "撤销"));
  expect(policy().getAttribute("aria-checked")).toBe("true");
  expect(policyReads).toBe(1);
  expect(vi.mocked(adminFetch).mock.calls.filter(([path]) => path === "/admin/entitlement-presets")).toHaveLength(1);
});

it("keeps a failed policy change visible while invitations refresh and allows a retry", async () => {
  let attempts = 0;
  const root = await renderInvitations(method => method === "POST"
    ? Response.json({ data: invite }, { status: 201 })
    : Response.json({ data: [invite] }), method => {
    if (method === "GET") return Response.json({ data: { invitationRequired: false } });
    if (++attempts === 1) return new Response(null, { status: 503 });
    return Response.json({ data: { invitationRequired: true } });
  });
  const policy = root.querySelector('[role="switch"]')!;
  await click(policy);
  await click(button(root, "生成邀请"));
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("保存注册政策失败");
  expect(policy.getAttribute("aria-checked")).toBe("false");
  await click(policy);
  expect(policy.getAttribute("aria-checked")).toBe("true");
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

it.each(["POST", "DELETE"])("preserves a failed %s when the other invitation action refreshes the list", async failed => {
  const post = deferred<Response>();
  const revoke = deferred<Response>();
  let reads = 0;
  const root = await renderInvitations(method => {
    if (method === "POST") return post.promise;
    if (method === "DELETE") return revoke.promise;
    if (++reads === 1) return Response.json({ data: [otherInvite] });
    return Response.json({ data: failed === "POST" ? [{ ...otherInvite, status: "revoked" }] : [invite, otherInvite] });
  });
  await click(button(root, "生成邀请"));
  await click(button(root, "撤销"));
  const error = failed === "POST" ? "生成邀请码失败" : "撤销邀请码失败";
  (failed === "POST" ? post : revoke).resolve(new Response(null, { status: 503 }));
  await settleUi();
  expect(root.textContent).toContain(error);
  if (failed === "POST") revoke.resolve(new Response(null, { status: 204 }));
  else post.resolve(Response.json({ data: invite }, { status: 201 }));
  await settleUi();
  expect(reads).toBe(2);
  expect(root.textContent).toContain(error);
  expect(button(root, failed === "POST" ? "生成邀请" : "撤销").disabled).toBe(false);
});

it("releases create and revoke controls as soon as writes finish, even if reads are pending", async () => {
  const afterCreate = deferred<Response>();
  const afterRevoke = deferred<Response>();
  let reads = 0;
  const root = await renderInvitations(method => {
    if (method === "POST") return Response.json({ data: invite }, { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (++reads === 1) return Response.json({ data: [otherInvite] });
    return reads === 2 ? afterCreate.promise : afterRevoke.promise;
  });
  await click(button(root, "生成邀请"));
  expect(button(root, "生成邀请").disabled).toBe(false);
  const newest = root.querySelector("tbody tr")!;
  expect(button(newest, "撤销").disabled).toBe(false);
  await click(button(newest, "撤销"));
  expect(newest.textContent).toContain("已撤销");
  expect(button(root, "撤销").disabled).toBe(false);
  afterRevoke.resolve(Response.json({ data: [{ ...invite, status: "revoked" }, otherInvite] }));
  await settleUi();
  expect(button(root, "生成邀请").disabled).toBe(false);
  afterCreate.resolve(Response.json({ data: [invite, otherInvite] }));
  await settleUi();
  expect(newest.textContent).toContain("已撤销");
});

it.each([200, 503])("ignores a late %i list response from a revocation overlapping creation", async status => {
  const post = deferred<Response>();
  const oldList = deferred<Response>();
  const revoked = { ...otherInvite, status: "revoked" };
  let reads = 0;
  const root = await renderInvitations(method => {
    if (method === "POST") return post.promise;
    if (method === "DELETE") return new Response(null, { status: 204 });
    reads++;
    if (reads === 1) return Response.json({ data: [otherInvite] });
    if (reads === 2) return oldList.promise;
    return Response.json({ data: [invite, revoked] });
  });
  await click(button(root, "生成邀请"));
  await click(button(root, "撤销"));
  expect(reads).toBe(2);
  post.resolve(Response.json({ data: invite }, { status: 201 }));
  await settleUi();
  expect(reads).toBe(3);
  expect(button(root, "撤销").disabled).toBe(false);
  oldList.resolve(Response.json({ data: [revoked] }, { status }));
  await settleUi();
  expect(root.querySelector<HTMLInputElement>('[aria-label="注册链接"]')?.value).toBe(invite.registrationUrl);
  expect(root.querySelectorAll('[aria-label="复制链接"]')).toHaveLength(2);
  expect(root.querySelector("tbody")?.textContent).toContain("已撤销");
  expect(root.textContent).not.toContain("加载注册邀请失败");
});

it.each(["completed", "pending"])("resets a %s clipboard write when a new invite replaces the first", async stage => {
  const pending = deferred<void>();
  const writeText = vi.fn(() => stage === "pending" ? pending.promise : Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const invites: typeof invite[] = [];
  const root = await renderInvitations(method => {
    if (method === "POST") {
      invites.unshift(invites.length ? otherInvite : invite);
      return Response.json({ data: invites[0] }, { status: 201 });
    }
    return Response.json({ data: invites });
  });
  await click(button(root, "生成邀请"));
  await click(button(root, "复制链接"));
  expect(writeText).toHaveBeenCalledWith(invite.registrationUrl);
  if (stage === "completed") expect(root.textContent).toContain("已复制");
  await click(button(root, "生成邀请"));
  pending.resolve();
  await settleUi();
  expect(root.querySelector<HTMLInputElement>('[aria-label="注册链接"]')?.value).toBe(otherInvite.registrationUrl);
  expect(root.textContent).not.toContain("已复制");
  await click(button(root, "复制链接"));
  expect(writeText).toHaveBeenLastCalledWith(otherInvite.registrationUrl);
});

async function setup(
  deleteStatus: number,
  refreshStatus: number,
  createdStatus = "active",
  revokeCode = invite.code,
) {
  let created = false;
  let deleted = false;
  const root = await renderInvitations((method, path) => {
    if (path === `/admin/registration-invitations/${revokeCode}` && method === "DELETE") {
      deleted = deleteStatus === 204;
      return new Response(null, { status: deleteStatus });
    }
    if (path !== "/admin/registration-invitations") throw new Error(path);
    if (method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    // A stale replica may return the old active snapshot even on a successful read.
    const data = created ? [
      { ...invite, status: deleted ? createdStatus : "active" },
      {
        ...otherInvite,
        status: revokeCode === "OTHER" && deleted ? "revoked" : "active",
      },
    ] : [];
    return Response.json({ data }, { status: deleted ? refreshStatus : 200 });
  });
  await click(button(root, "生成邀请"));
  expect(root.querySelector('[aria-label="注册链接"]')).toBeTruthy();
  const [row, other] = root.querySelectorAll("tbody tr");
  const target = revokeCode === invite.code ? row : other;
  await click(button(target, "撤销"));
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

it.each(["stale", "offline", "used"])("honors INVITATION_USED even when the next list is %s", async result => {
  let deleted = false;
  const root = await renderInvitations(method => {
    if (method === "POST") return Response.json({ data: invite }, { status: 201 });
    if (method === "DELETE") {
      deleted = true;
      return Response.json({ code: "INVITATION_USED", detail: "已使用的邀请码不能撤销" }, { status: 409 });
    }
    if (deleted && result === "offline") return new Response(null, { status: 503 });
    const row = deleted && result === "used" ? { ...invite, status: "used", usedByUserId: "student-1" } : invite;
    return Response.json({ data: [row, otherInvite] });
  });
  await click(button(root, "生成邀请"));
  await click(button(root.querySelector("tbody tr")!, "撤销"));
  const [row, other] = root.querySelectorAll("tbody tr");
  expect(root.textContent).toContain("已使用的邀请码不能撤销");
  expect(root.querySelector('[aria-label="注册链接"]')).toBeNull();
  expect(row.textContent).toContain("已使用");
  expect(row.querySelector("button")).toBeNull();
  expect(other.querySelector('[aria-label="复制链接"]')).toBeTruthy();
  if (result === "used") expect(row.textContent).toContain("student-1");
});

it("distinguishes an in-progress registration from a used invitation", async () => {
  const root = await renderInvitations(method => method === "DELETE"
    ? Response.json({ code: "INVITATION_IN_USE", detail: "注册中，暂时不能撤销" }, { status: 409 })
    : Response.json({ data: [invite] }));
  const row = root.querySelector("tbody tr")!;
  await click(button(row, "撤销"));
  expect(row.textContent).toContain("注册中");
  expect(row.textContent).not.toContain("撤销");
  expect(row.textContent).not.toContain("已使用");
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
  const root = await renderInvitations(method => {
    if (method === "POST") {
      created = true;
      return Response.json({ data: invite }, { status: 201 });
    }
    return Response.json({ data: [] }, { status: created ? 503 : 200 });
  });
  await click(button(root, "生成邀请"));

  expect(root.textContent).toContain("加载注册邀请失败");
  expect(root.querySelector<HTMLInputElement>('[aria-label="注册链接"]')?.value).toBe(invite.registrationUrl);
  expect(root.querySelector('[aria-label="复制邀请码"]')).toBeTruthy();
  expect(root.querySelector('[aria-label="复制链接"]')).toBeTruthy();
});
