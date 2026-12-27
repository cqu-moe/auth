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
  { linkedFlag: null, delayed: false, snapshots: 1 },
  { linkedFlag: "pending", delayed: false, snapshots: 2 },
  { linkedFlag: "pending", delayed: true, snapshots: 2 },
])("keeps masked replay across routes without extra snapshots or injected styles (flag $linkedFlag, delayed $delayed)", async ({ linkedFlag, delayed, snapshots }) => {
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
      sessionRecording: { endpoint: "/s/", sampleRate: 0.1, linkedFlag },
    });
  }));

  const appStyle = document.createElement("style");
  appStyle.textContent = ".auth-layout { display: grid; }";
  document.head.append(appStyle);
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
    await vi.waitFor(() => expect(posthog.sessionRecordingStarted()).toBe(true));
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
  }
});
