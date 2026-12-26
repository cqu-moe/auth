import { expect, it, vi } from "vitest";
import { loadAdmin, loadSchool, loadSecurity, preloadInitialRoute } from "./route-loaders";

vi.mock("../components/AdminAuthentication", () => ({}));
vi.mock("../pages/AccountSecurity", () => ({}));
vi.mock("../pages/Settings", () => { throw new Error("stylesheet failed"); });

it("shares pending imports with the guarded page and its placeholders", async () => {
  for (const [path, load] of [
    ["/settings/security/devices", loadSecurity],
    ["/admin/users", loadAdmin],
  ] as const) {
    const preload = preloadInitialRoute(path);
    expect(load()).toBe(preload);
    await preload;
  }
  expect(preloadInitialRoute("/login")).toBeUndefined();
});

it("keeps a failed stylesheet preload visible to the eventual lazy render", async () => {
  const preload = preloadInitialRoute("/settings/cqu");
  await expect(preload).rejects.toThrow();
  expect(loadSchool()).toBe(preload);
});
