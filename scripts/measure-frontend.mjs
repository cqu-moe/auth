// Run from the repo root after a production build. Optionally pass two build
// directories to interleave before/after runs. No account or external API needed.
// ROUNDS=5 node scripts/measure-frontend.mjs frontend/dist > measurements.json
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright-core";

const routes = {
  home: "/",
  login: "/login",
  oauth: "/oauth/authorize?client_id=fixture&scope=openid",
  account: "/settings",
};
const conditions = { rounds: Number(process.env.ROUNDS ?? 5), latency: 120, bytesPerSecond: 200000, slowdown: 4, apiDelay: 220 };
assert(Number.isInteger(conditions.rounds) && conditions.rounds > 0);

function loadBuild(dir) {
  const files = new Map();
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
  for (const folder of ["assets", "brand"]) {
    for (const file of readdirSync(join(dir, folder), { withFileTypes: true })) {
      if (file.isFile() && Object.hasOwn(types, extname(file.name))) {
        files.set("/" + folder + "/" + file.name, gzipSync(readFileSync(join(dir, folder, file.name))));
      }
    }
  }
  const html = readFileSync(join(dir, "index.html"), "utf8");
  files.set("/index.html", gzipSync(html));
  // Vite emits script tags and modulepreload links for the static entry graph.
  const scripts = new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map(m => m[1]));
  assert(scripts.size, "Expected a production build in " + dir);
  const entryGzip = [...scripts].reduce((total, url) => total + files.get(url).length, 0);
  return { dir, entryGzip, files, types };
}

const dirs = process.argv.slice(2);
const builds = (dirs.length ? dirs : ["frontend/dist"]).map(loadBuild);
const fixture = {
  session: { id: "sample", userId: "local", expiresAt: new Date(Date.now() + 3600000).toISOString() },
  user: { id: "local", name: "Local", email: "test@example.invalid", emailVerified: true, role: "user" },
};
let current;
const server = createServer(async (req, res) => {
  const { build, route, calls } = current;
  const path = new URL(req.url, "http://localhost").pathname;
  if (path.startsWith("/api/")) calls.push(path);
  const session = path === "/api/v1/auth/get-session";
  if (session || path === "/api/v1/auth/oauth2/public-client") {
    const signedIn = route === "oauth" || route === "account";
    const data = session ? (signedIn ? fixture : null) : { client_id: "fixture", name: "Perf App" };
    await wait(conditions.apiDelay);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
    return;
  }
  const file = Object.values(routes).includes(req.url) ? "/index.html" : path;
  const body = build.files.get(file);
  if (!body) { res.writeHead(404).end(); return; }
  res.writeHead(200, {
    "Content-Type": build.types[extname(file)], "Content-Encoding": "gzip", "Content-Length": body.length,
    "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:; connect-src 'self'",
  });
  res.end(body);
});

// Runs inside the page. Mark real controls or fixture data, never a route skeleton.
function observe(route) {
  const result = window.measurements = { lcp: 0, longTasks: [], longFrames: [], layoutShifts: [] };
  for (const type of ["largest-contentful-paint", "longtask", "long-animation-frame", "layout-shift"]) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        if (type === "largest-contentful-paint") result.lcp = Math.round(e.startTime);
        if (type === "longtask") result.longTasks.push(Math.round(e.duration));
        if (type === "layout-shift" && !e.hadRecentInput) result.layoutShifts.push(e.value);
        if (type === "long-animation-frame") result.longFrames.push({
          ms: Math.round(e.duration),
          scripts: e.scripts.map(s => [s.sourceURL.split("/").pop().split("?")[0], Math.round(s.duration)]),
        });
      }
    }).observe({ type, buffered: true });
  }
  new MutationObserver((_, observer) => {
    if (!document.body) return;
    const found = {
      home: () => document.querySelector('.hero-actions a[href="/login"]'),
      login: () => document.querySelector('input[type="email"]:enabled'),
      oauth: () => document.body.textContent.includes("Perf App"),
      account: () => document.body.textContent.includes("test@example.invalid"),
    }[route]();
    if (!found) return;
    observer.disconnect();
    result.content = Math.round(performance.now());
  }).observe(document, { childList: true, subtree: true, attributes: true });
}

async function measure(browser, build, route) {
  const calls = [];
  current = { build, route, calls };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  try {
    const errors = [];
    page.on("pageerror", error => errors.push(error.name));
    page.on("requestfailed", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/assets/")) errors.push(`${pathname} failed`);
    });
    page.on("response", response => {
      const { pathname } = new URL(response.url());
      if (pathname.startsWith("/assets/") && !response.ok()) errors.push(`${pathname} ${response.status()}`);
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: conditions.latency, downloadThroughput: conditions.bytesPerSecond, uploadThroughput: 100000,
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: conditions.slowdown });
    await page.addInitScript(observe, route);
    await page.goto("http://127.0.0.1:" + server.address().port + routes[route], { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.measurements.content, undefined, { timeout: 10000 });
    await wait(1400); // Include deferred SDK work in the trace, separately from first paint.
    const trace = await page.evaluate(() => ({
      ...window.measurements,
      fcp: Math.round(performance.getEntriesByName("first-contentful-paint")[0].startTime),
      resources: performance.getEntriesByType("resource").filter(r => r.name.startsWith(location.origin + "/")).map(r => ({
        path: new URL(r.name).pathname, start: Math.round(r.startTime), end: Math.round(r.responseEnd), bytes: r.encodedBodySize,
      })),
    }));
    assert.deepEqual(errors, [], "Page or asset error during measurement");
    const expected = ["/api/v1/auth/get-session"];
    if (route === "oauth") expected.push("/api/v1/auth/oauth2/public-client");
    assert.deepEqual(calls, expected, "Unexpected API requests during measurement");
    const session = trace.resources.find(r => r.path.endsWith("/get-session"));
    const client = trace.resources.find(r => r.path.endsWith("/public-client"));
    assert(session?.end > 0, "Session request did not finish during measurement");
    if (route === "oauth") {
      assert(client?.end > 0, "Missing OAuth client response");
      assert(client.start >= session.end, "Client metadata requested before authentication");
    }
    return { build: build.dir, route, calls, ...trace };
  } finally {
    await page.close();
  }
}

const results = [];
const browser = await chromium.launch();
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  for (let i = 0; i < conditions.rounds; i++) {
    for (const route of Object.keys(routes)) {
      for (const build of i % 2 ? [...builds].reverse() : builds) {
        const row = await measure(browser, build, route);
        results.push(row);
        console.error(i + 1, build.dir, route, "FCP", row.fcp, "content", row.content);
      }
    }
  }
  const sizes = builds.map(({ dir, entryGzip }) => ({ dir, entryGzip }));
  console.log(JSON.stringify({ browser: browser.version(), conditions, sizes, results }, null, 2));
} finally {
  server.close();
  await browser.close();
}
