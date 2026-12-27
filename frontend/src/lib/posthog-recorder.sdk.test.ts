// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://auth.cqu.moe/"}
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";

// posthog-js keeps the fetch reference from its first module evaluation.
const fetchConfig = vi.fn<() => Promise<Response>>();

afterEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  { enabled: true, linkedFlag: null, delayed: false, snapshots: 1 },
  { enabled: true, linkedFlag: "pending", delayed: false, snapshots: 2 },
  { enabled: true, linkedFlag: "pending", delayed: true, snapshots: 2 },
  { enabled: false, linkedFlag: null, delayed: false, snapshots: 0 },
])("respects replay configuration across routes (enabled $enabled, flag $linkedFlag, delayed $delayed)", async ({ enabled, linkedFlag, delayed, snapshots }) => {
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc-local-test");
  vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
  vi.stubEnv("VITE_POSTHOG_HOST", "https://telemetry.invalid");
  let releaseConfig!: () => void;
  const config = new Promise<void>(resolve => { releaseConfig = resolve; });
  vi.stubGlobal("fetch", fetchConfig.mockImplementation(async () => {
    if (delayed) await config;
    return Response.json({
      supportedCompression: ["gzip-js"],
      // The app doesn't load feature flags. A pending flag must not hold replay.
      sessionRecording: enabled ? { endpoint: "/s/", sampleRate: 0.1, linkedFlag } : false,
    });
  }));

  const appStyle = document.createElement("style");
  appStyle.textContent = ".auth-layout { display: grid; }";
  document.head.append(appStyle);
  // jsdom doesn't fetch linked CSS. Give the recorder a loaded sheet
  // larger than our synchronous snapshot budget.
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/assets/app.css";
  const sheet = new CSSStyleSheet();
  for (let i = 0; i < 65; i++) sheet.insertRule(`.row-${i} { display: grid; }`);
  const readRule = vi.spyOn(sheet.cssRules[64], "cssText", "get");
  Object.defineProperty(link, "sheet", { value: sheet });
  document.head.append(link);
  const idle: IdleRequestCallback[] = [];
  vi.stubGlobal("requestIdleCallback", (job: IdleRequestCallback) => idle.push(job));
  document.body.innerHTML = '<div id="root"><main>private text</main></div><div id="overlay"></div>';
  const shadow = document.querySelector("#overlay")!.attachShadow({ mode: "open" });
  shadow.innerHTML = '<style>.extension-font { font-family: injected; }</style>';

  const { initPostHog, posthog, syncPostHogReplay } = await import("./posthog");
  const documents: string[] = [];
  try {
    expect(initPostHog()).toBe(true);
    posthog.on("eventCaptured", event => {
      if (event.event !== "$snapshot") return;
      for (const item of event.properties.$snapshot_data) {
        if (item.type !== 2) continue;
        documents.push(typeof item.data === "string"
          ? gunzipSync(Buffer.from(item.data, "latin1")).toString()
          : JSON.stringify(item.data));
      }
    });
    await syncPostHogReplay("/login");
    if (delayed) {
      expect(posthog.sessionRecordingStarted()).toBe(false);
      releaseConfig();
    }
    if (!enabled) {
      await syncPostHogReplay("/settings");
      window.dispatchEvent(new Event("beforeunload"));
      expect(posthog.sessionRecordingStarted()).toBe(false);
      expect(documents).toHaveLength(0);
      return;
    }
    await vi.waitFor(() => expect(posthog.sessionRecordingStarted()).toBe(true));
    expect(readRule).not.toHaveBeenCalled();
    for (const job of idle.splice(0)) job({ didTimeout: false, timeRemaining: () => 50 });
    expect(readRule).toHaveBeenCalled();
    await syncPostHogReplay("/settings");
    window.dispatchEvent(new Event("beforeunload"));
    // rrweb's initial document plus at most one linked-flag override.
    expect(documents).toHaveLength(snapshots);
    expect(documents[0]).toContain("auth-layout");
    expect(documents[0]).toContain('"tagName":"main"');
    expect(documents.join("")).not.toContain("private text");
    expect(documents.join("")).not.toContain("extension-font");
  } finally {
    await posthog.shutdown();
    appStyle.remove();
    link.remove();
  }
});
