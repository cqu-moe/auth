import { CquQuickloginAccountDO } from '../../src/durable-objects/cqu-quicklogin-account';
import { CquQuickloginDeviceDO } from '../../src/durable-objects/cqu-quicklogin-device';
import { CquSessionDO } from '../../src/durable-objects/cqu-session';
import { seedSession, seedCredentials, validStorageState } from './helpers';
import { parseApiResponse, parseReconcileResponse, parseReceiptAck, parseExportEnvelope, tupleForSnapshot, type Receipt } from '../../shared/quicklogin-protocol-v3';

import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickloginAccountClient } from "../../src/services/quicklogin/account-client";
import {
  authorizeOfficialInstall,
  createOAuthFixture,
} from "./quicklogin-oauth-fixture";

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of [
    "oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient",
    "session", "account", "user", "jwks",
  ]) await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
  env.QUICKLOGIN_DEVICE_MODE = "on";
  vi.restoreAllMocks();
});

function extensionHeaders(authorization: string, origin = env.QUICKLOGIN_EXTENSION_ORIGIN): Headers {
  return new Headers({
    authorization,
    origin,
    "content-type": "application/json",
  });
}

async function flushProjection(userId: string) {
  const stub = env.CQU_QUICKLOGIN_ACCOUNT.get(
    env.CQU_QUICKLOGIN_ACCOUNT.idFromName(userId)
  );
  await runInDurableObject(stub, async (instance) => {
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
  });
}

describe("quicklogin device HTTP", () => {
  it("serves v2 device payloads on the canonical API and reconciles stale status", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, {
      websiteSession: fixture.websiteSession,
    });
    const authorization = install.request().headers.get("authorization")!;
    const registered = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices",
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({
          deviceName: "Route Test Chrome",
          browserFamily: "chrome",
          browserVersion: "140",
        }),
      }
    );
    expect(registered.status).toBe(200);
    expect(registered.headers.get("cache-control")).toBe("no-store");
    expect(registered.headers.get("access-control-allow-origin"))
      .toBe(env.QUICKLOGIN_EXTENSION_ORIGIN);
    const device = await registered.json<{ deviceId: string; generation: number }>();

    const websiteHeaders = new Headers(fixture.websiteSession.headers);
    websiteHeaders.set("origin", new URL(env.BETTER_AUTH_URL).origin);
    await flushProjection(fixture.websiteSession.userId);
    // 自助注册只落 0/0 投影行:正信号缺失,准入门保持关闭。
    const bootstrapped = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices",
      { headers: websiteHeaders }
    );
    expect(bootstrapped.status).toBe(403);

    const accounts = new QuickloginAccountClient(env);
    const preview = await accounts.previewQuota(fixture.websiteSession.userId, 1, Date.now());
    await accounts.applyQuota(fixture.websiteSession.userId,
      { token: preview.token, newLimit: 1 }, Date.now());
    await accounts.setMasterEnabled(fixture.websiteSession.userId, true);
    await flushProjection(fixture.websiteSession.userId);

    const canonicalList = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices",
      { headers: websiteHeaders }
    );
    expect(canonicalList.status).toBe(200);
    await expect(canonicalList.json()).resolves.toMatchObject({
      used: 0,
      devices: [expect.objectContaining({ deviceId: device.deviceId })],
    });

    const root = await SELF.fetch("http://localhost:8787/api/v1/cqu/quicklogin", {
      headers: fixture.websiteSession.headers,
    });
    expect(root.status).toBe(200);
    await expect(root.json()).resolves.toEqual({
      data: { eligible: true, masterEnabled: true, deviceLimit: 1, used: 0 },
    });

    const enabled = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}`,
      {
        method: "PUT",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({ enabled: true }),
      }
    );
    expect(enabled.status).toBe(200);
    const enabledBody = await enabled.json<{ generation: number; state: string }>();
    expect(enabledBody.state).toBe("preparing");

    const status = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}/status`,
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({
          protocolVersion: 2,
          observedGeneration: enabledBody.generation,
          appliedVersion: null,
          browserVersion: "141",
        }),
      }
    );
    expect(status.status).toBe(200);

    await accounts.setMasterEnabled(fixture.websiteSession.userId, false);
    await accounts.setMasterEnabled(fixture.websiteSession.userId, true);
    const reconciled = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}/status`,
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({
          protocolVersion: 2,
          observedGeneration: enabledBody.generation,
          appliedVersion: null,
          browserVersion: "141",
        }),
      }
    );
    expect(reconciled.status).toBe(200);
    const reconciledBody = await reconciled.json<{
      generation: number;
      lastSeenAt: number | null;
    }>();
    expect(reconciledBody.generation).toBe(enabledBody.generation + 2);
    expect(reconciledBody.lastSeenAt).not.toBeNull();

    const refresh = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}/refresh`,
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({ protocolVersion: 2, generation: reconciledBody.generation }),
      }
    );
    expect(refresh.status).toBe(202);

    const exported = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}/export`,
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({
          protocolVersion: 2,
          generation: reconciledBody.generation,
          sessionVersion: 0,
        }),
      }
    );
    expect(exported.status).toBe(409);
    await expect(exported.json()).resolves.toMatchObject({ error: { code: "PREPARING" } });

    const deleted = await SELF.fetch(
      `http://localhost:8787/api/v1/cqu/quicklogin/devices/${device.deviceId}`,
      { method: "DELETE", headers: websiteHeaders }
    );
    expect(deleted.status).toBe(204);
  });

  it("does not let self-service registration bootstrap the device-mode admission gate", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, {
      websiteSession: fixture.websiteSession,
    });
    const authorization = install.request().headers.get("authorization")!;
    const registered = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices",
      {
        method: "POST",
        headers: extensionHeaders(authorization),
        body: JSON.stringify({
          deviceName: "Self Bootstrap Chrome",
          browserFamily: "chrome",
          browserVersion: "140",
        }),
      }
    );
    expect(registered.status).toBe(200);

    await flushProjection(fixture.websiteSession.userId);
    const row = await env.DATABASE.prepare(
      "SELECT device_limit, master_enabled FROM quicklogin_account_projection WHERE user_id = ?"
    )
      .bind(fixture.websiteSession.userId)
      .first<{ device_limit: number; master_enabled: number }>();
    expect(row).toEqual({ device_limit: 0, master_enabled: 0 });

    const root = await SELF.fetch("http://localhost:8787/api/v1/cqu/quicklogin", {
      headers: fixture.websiteSession.headers,
    });
    expect(root.status).toBe(200);
    await expect(root.json()).resolves.toEqual({ data: { eligible: false } });

    const websiteHeaders = new Headers(fixture.websiteSession.headers);
    websiteHeaders.set("origin", new URL(env.BETTER_AUTH_URL).origin);
    const list = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices",
      { headers: websiteHeaders }
    );
    expect(list.status).toBe(403);

    const accounts = new QuickloginAccountClient(env);
    const preview = await accounts.previewQuota(fixture.websiteSession.userId, 1, Date.now());
    await accounts.applyQuota(fixture.websiteSession.userId,
      { token: preview.token, newLimit: 1 }, Date.now());
    await flushProjection(fixture.websiteSession.userId);
    const opened = await SELF.fetch("http://localhost:8787/api/v1/cqu/quicklogin", {
      headers: fixture.websiteSession.headers,
    });
    expect(opened.status).toBe(200);
    await expect(opened.json()).resolves.toEqual({
      data: { eligible: true, masterEnabled: false, deviceLimit: 1, used: 0 },
    });
  });

  it("keeps session and device principals separate without bearer fallback", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, {
      websiteSession: fixture.websiteSession,
    });
    const bearer = install.request().headers.get("authorization")!;

    const websiteOnDevice = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "POST",
        headers: new Headers({
          cookie: fixture.websiteSession.headers.get("cookie")!,
          origin: env.QUICKLOGIN_EXTENSION_ORIGIN,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ deviceName: "Chrome", browserFamily: "chrome", browserVersion: "140" }),
      });
    expect(websiteOnDevice.status).toBe(401);

    const badBearerWithSession = new Headers(fixture.websiteSession.headers);
    badBearerWithSession.set("authorization", "Bearer invalid");
    badBearerWithSession.set("origin", new URL(env.BETTER_AUTH_URL).origin);
    const root = await SELF.fetch("http://localhost:8787/api/v1/cqu/quicklogin", {
      headers: badBearerWithSession,
    });
    expect(root.status).toBe(401);

    const bearerOnRoot = await SELF.fetch("http://localhost:8787/api/v1/cqu/quicklogin", {
      headers: { authorization: bearer },
    });
    expect(bearerOnRoot.status).toBe(401);
  });

  it("returns fixed CORS, JSON 404/405, and mode-off 503", async () => {
    const allowed = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "OPTIONS",
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN,
          "access-control-request-method": "POST" },
      });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin"))
      .toBe(env.QUICKLOGIN_EXTENSION_ORIGIN);
    expect(allowed.headers.get("access-control-allow-methods")).toBe("GET, POST");
    const itemPreflight = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices/device-a", {
        method: "OPTIONS",
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN,
          "access-control-request-method": "DELETE" },
      });
    expect(itemPreflight.status).toBe(204);
    expect(itemPreflight.headers.get("access-control-allow-methods")).toBe("PUT, DELETE");
    const statusPreflight = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices/device-a/status", {
        method: "OPTIONS",
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN,
          "access-control-request-method": "POST" },
      });
    expect(statusPreflight.status).toBe(204);
    expect(statusPreflight.headers.get("access-control-allow-methods")).toBe("POST");
    const denied = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "OPTIONS",
        headers: { origin: "https://attacker.example",
          "access-control-request-method": "POST" },
      });
    expect(denied.status).toBe(403);

    const wrongMethod = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", { method: "PATCH" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toContain("POST");
    const unknown = await SELF.fetch(
      "http://localhost:8787/api/cqu/quicklogin/devices/private/raw/path");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("json");
    const retired = await SELF.fetch(
      "http://localhost:8787/api/cqu/quicklogin/devices");
    expect(retired.status).toBe(404);

    env.QUICKLOGIN_DEVICE_MODE = "off";
    const unavailable = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "POST",
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN },
      });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("access-control-allow-origin"))
      .toBe(env.QUICKLOGIN_EXTENSION_ORIGIN);
    await expect(unavailable.json()).resolves.toMatchObject({
      error: { code: "TEMPORARY_UNAVAILABLE" },
    });

    const offPreflight = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "OPTIONS",
        headers: {
          origin: env.QUICKLOGIN_EXTENSION_ORIGIN,
          "access-control-request-method": "POST",
        },
      });
    expect(offPreflight.status).toBe(204);
    expect(offPreflight.headers.get("access-control-allow-origin"))
      .toBe(env.QUICKLOGIN_EXTENSION_ORIGIN);

    const offWrongMethod = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices", {
        method: "PATCH",
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN },
      });
    expect(offWrongMethod.status).toBe(405);
    expect(offWrongMethod.headers.get("allow")).toContain("POST");

    const offUnknown = await SELF.fetch(
      "http://localhost:8787/api/v1/cqu/quicklogin/devices/private/raw/path", {
        headers: { origin: env.QUICKLOGIN_EXTENSION_ORIGIN },
      });
    expect(offUnknown.status).toBe(404);
    expect(offUnknown.headers.get("content-type")).toContain("json");
  });
});

describe('QuickLogin v3 HTTP contracts', () => {
 it.each([env.QUICKLOGIN_EXTENSION_ORIGIN, 'chrome-extension://ainapeknaclcpoioimonkodmoakhacjd'])('serves capabilities and registers the existing bearer device with a parsed v3 snapshot for %s', async origin => {
  const { parseApiResponse, parseCapabilities, parseRegistrationResponse, parseReconcileResponse } = await import('../../shared/quicklogin-protocol-v3');
  const capabilities = await SELF.fetch('http://localhost:8787/api/v1/cqu/quicklogin/capabilities', { headers: { Origin: origin } });
  expect(capabilities.status).toBe(200);
  expect(parseApiResponse(await capabilities.json(), parseCapabilities).data.supportedProtocolVersions).toEqual([2,3]);
  const fixture = await createOAuthFixture(env), install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const authorization = install.request().headers.get('authorization')!;
  const client = { installationId:'http-install', extensionVersion:'0.2.0', buildId:'test', browserVersion:'152' };
  const request = { protocolVersion:3, requestId:'http-r', registrationId:'http-reg', client, deviceName:'HTTP Chrome' };
  const registered = await SELF.fetch('http://localhost:8787/api/v1/cqu/quicklogin/registrations',{method:'POST',headers:extensionHeaders(authorization, origin),body:JSON.stringify(request)});
  expect(registered.status).toBe(200);
  const data = parseApiResponse(await registered.json(),parseRegistrationResponse).data;
  expect(data.centralUserId).toBe(fixture.websiteSession.userId);
  const replay = await SELF.fetch('http://localhost:8787/api/v1/cqu/quicklogin/registrations',{method:'POST',headers:extensionHeaders(authorization, origin),body:JSON.stringify(request)});
  expect(parseApiResponse(await replay.json(),parseRegistrationResponse).data.deviceId).toBe(data.deviceId);
  const reconciled=await SELF.fetch(`http://localhost:8787/api/v1/cqu/quicklogin/devices/${data.deviceId}/reconcile`,{method:'POST',headers:extensionHeaders(authorization, origin),body:JSON.stringify({protocolVersion:3,requestId:'http-sync',client,observed:null,reportEpoch:'http-epoch',clientReportSeq:1,local:{enabledIntent:true,mode:'automatic',cookieState:'missing',receipt:null}})});
  expect(reconciled.status).toBe(200);
  const reconciledData = parseApiResponse(await reconciled.json(),parseReconcileResponse).data;
  expect(reconciledData.snapshot.identity.installationId).toBe('http-install');
  expect(reconciledData.centralUserId).toBe(fixture.websiteSession.userId);
 });
 it('enforces Origin on v3 routes and exposes structured protocol failures',async()=>{
  const response=await SELF.fetch('http://localhost:8787/api/v1/cqu/quicklogin/registrations',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/json'},body:'{}'});
  expect(response.status).toBe(403); expect(await response.json()).toMatchObject({code:'FORBIDDEN',action:'reconcile',retryAt:null});
  const ticket=await SELF.fetch('http://localhost:8787/api/v1/cqu/quicklogin/devices/any/resume-ticket',{method:'POST',headers:{Origin:env.QUICKLOGIN_EXTENSION_ORIGIN}});
  expect(ticket.status).toBe(403);
  expect(ticket.headers.get('access-control-allow-origin')).toBeNull();
 });
});

async function syncFixture() {
  vi.spyOn(CquQuickloginAccountDO.prototype, 'alarm').mockResolvedValue();
  vi.spyOn(CquQuickloginDeviceDO.prototype, 'alarm').mockResolvedValue();
  vi.spyOn(CquSessionDO.prototype, 'alarm').mockResolvedValue();
  const fixture = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const userId = fixture.websiteSession.userId;
  const authorization = install.request().headers.get('authorization')!;
  const accounts = new QuickloginAccountClient(env);
  await accounts.initializeQuickloginPolicy(userId, { migrationId: userId, deviceLimit: 2, masterEnabled: true });
  const client = { installationId:'http-install', extensionVersion:'0.5.12', buildId:'test', browserVersion:'152' };
  const root = 'http://localhost:8787/api/v1/cqu/quicklogin';
  const post = (path: string, data: object) => SELF.fetch(root + path, {
    method:'POST', headers:extensionHeaders(authorization),
    body:JSON.stringify({ protocolVersion:3, requestId:crypto.randomUUID(), ...data }),
  });
  const registered = await post('/registrations', { registrationId:'http-reg', client, deviceName:'HTTP Chrome' });
  const { data: { deviceId } } = await registered.json<{data: {deviceId: string}}>();
  const authority = await accounts.setDeviceEnabled(userId, deviceId, true);
  const session = env.CQU_SESSION.get(env.CQU_SESSION.idFromName(userId));
  await seedSession(session, { userId });
  await seedCredentials(session);
  const device = env.CQU_QUICKLOGIN_DEVICE.get(env.CQU_QUICKLOGIN_DEVICE.idFromName(userId + ':' + deviceId));
  await runInDurableObject(device, async (_, state) => {
    const cookies = validStorageState().cookies.map(c => ({...c, secure:true, httpOnly:true, sameSite:'Lax', expires:-1}));
    await state.storage.put('session', {...(await state.storage.get<object>('session')), generation:authority.generation,
      state:'ready', sessionVersion:1, loginAt:Date.now(), lastKeepAliveAt:Date.now(), storageState:JSON.stringify({cookies,origins:[]})});
  });
  const send = (name: string, data: object) => post('/devices/' + deviceId + '/' + name, data);
  const reconcile = (clientReportSeq: number, receipt: Receipt | null, observed: object | null = null) => send('reconcile', {
    client, observed, reportEpoch:'http-epoch', clientReportSeq,
    local:{enabledIntent:true, mode:'automatic', cookieState:receipt ? 'applied' : 'missing',receipt},
  });
  return { send, reconcile, device, session, accounts, userId, deviceId };
}

it('counts QuickLogin sync calls through HTTP including nested DO fetches', async () => {
  const f = await syncFixture();
  const counters = [vi.spyOn(CquQuickloginAccountDO.prototype,'fetch'), vi.spyOn(CquQuickloginDeviceDO.prototype,'fetch'), vi.spyOn(CquSessionDO.prototype,'fetch')];
  function measure(label: string) {
    const counts = counters.map(counter => counter.mock.calls.length);
    for (const counter of counters) counter.mockClear();
    expect(counts, label).toEqual(label === 'export' ? [3, 1, 2] : [2, 1, 2]);
  }
  const first = parseApiResponse(await (await f.reconcile(1,null)).json(),parseReconcileResponse).data;
  measure('first');
  expect(first.snapshot.capabilities.canExport).toBe(true);
  const expected = tupleForSnapshot(first.snapshot)!;
  const exported = parseApiResponse(await (await f.send('exports',{expected})).json(),parseExportEnvelope).data;
  measure('export');
  const receipt: Receipt = {...expected, exportId:exported.exportId, result:'applied', verifiedAt:Date.now()};
  const ack = parseApiResponse(await (await f.send('receipts',{receipt,reportEpoch:'http-epoch',clientReportSeq:2})).json(),parseReceiptAck).data;
  measure('receipt');
  expect(ack.accepted).toBe(true);
  const { generation, bindingEpoch, credentialRevision, sessionVersion, deviceRevision } = ack.snapshot.versions;
  const observed = { generation, bindingEpoch, credentialRevision, sessionVersion, deviceRevision };
  const issued = () => runInDurableObject(f.device, async (_, state) => state.storage.get('v3:export:' + exported.exportId));
  const before = await issued();
  const verifiedAt = Date.now();
  const poll = parseApiResponse(await (await f.reconcile(3, {...receipt,verifiedAt},observed)).json(),parseReconcileResponse).data;
  measure('intact');
  expect(poll.receiptAck).toBeNull();
  expect(poll.snapshot.reportedLocal).toMatchObject({clientReportSeq:3, acknowledgedAt:ack.receivedAt, receipt:{verifiedAt}});
  expect(poll.snapshot.presentation.statusCode).toBe('ready');
  expect(poll.snapshot.versions.accountRevision).toBe(ack.snapshot.versions.accountRevision + 1);
  expect(await issued()).toEqual(before);
  // A cloud rotation with the previous receipt still present exercises the full three-request path.
  await runInDurableObject(f.device, async (_, state) => {
    await state.storage.put('session', { ...await state.storage.get<object>('session'), sessionVersion:2 });
  });
  const rotated = parseApiResponse(await (await f.reconcile(4,receipt,observed)).json(),parseReconcileResponse).data;
  measure('rotated');
  expect(rotated.receiptAck?.accepted).toBe(false);
  const next = tupleForSnapshot(rotated.snapshot)!;
  expect(next.sessionVersion).toBe(2);
  const updated = parseApiResponse(await (await f.send('exports',{expected:next})).json(),parseExportEnvelope).data;
  measure('export');
  const applied: Receipt = {...next,exportId:updated.exportId,result:'applied',verifiedAt:Date.now()};
  const accepted = parseApiResponse(await (await f.send('receipts',{receipt:applied,reportEpoch:'http-epoch',clientReportSeq:5})).json(),parseReceiptAck).data;
  measure('new receipt');
  expect(accepted.accepted).toBe(true);
  const account = env.CQU_QUICKLOGIN_ACCOUNT.get(env.CQU_QUICKLOGIN_ACCOUNT.idFromName(f.userId));
  await runInDurableObject(account, async (_,state) => {
    expect(await state.storage.get('v3:projection:' + f.deviceId)).toBeUndefined();
  });
});

it('recovers an undelivered receipt and a lost ACK, without another export or sequence rollback', async () => {
  const f = await syncFixture();
  const first = parseApiResponse(await (await f.reconcile(1,null)).json(),parseReconcileResponse).data;
  const expected = tupleForSnapshot(first.snapshot)!;
  const { exportId } = parseApiResponse(await (await f.send('exports',{expected})).json(),parseExportEnvelope).data;
  const receipt: Receipt = {...expected, exportId, result:'applied', verifiedAt:Date.now()};
  const calls = vi.spyOn(CquQuickloginDeviceDO.prototype,'fetch');
  const saved = parseApiResponse(await (await f.reconcile(2,receipt)).json(),parseReconcileResponse).data;
  expect(saved.receiptAck?.accepted).toBe(true);
  const retry = parseApiResponse(await (await f.reconcile(3, {...receipt,verifiedAt:Date.now()})).json(),parseReconcileResponse).data;
  expect(retry.receiptAck).toMatchObject({accepted:true,exportId,clientReportSeq:3,receivedAt:saved.receiptAck!.receivedAt});
  const late = parseApiResponse(await (await f.reconcile(2,null)).json(),parseReconcileResponse).data;
  expect(late.snapshot.reportedLocal).toMatchObject({clientReportSeq:3, receipt:{exportId}});
  expect(calls).toHaveBeenCalledTimes(3);
});

it.each(['revocation','unbind','credential change','session rotation'] as const)('withholds the export on concurrent %s',async change => {
  const f = await syncFixture();
  const first = parseApiResponse(await (await f.reconcile(1,null)).json(),parseReconcileResponse).data;
  const expected = tupleForSnapshot(first.snapshot)!;
  const { QuickloginLoginBrokerClient } = await import('../../src/services/quicklogin/login-broker-client');
  const original = QuickloginLoginBrokerClient.prototype.getBindingSnapshot;
  const snapshots = vi.spyOn(QuickloginLoginBrokerClient.prototype,'getBindingSnapshot')
    .mockImplementationOnce(async function(this: InstanceType<typeof QuickloginLoginBrokerClient>, userId) {
      const before = await original.call(this,userId);
      if (change === 'revocation') await f.accounts.revokeDevice(f.userId,f.deviceId,Date.now());
      return before;
    }).mockImplementationOnce(async function(this: InstanceType<typeof QuickloginLoginBrokerClient>, userId) {
      const latest = await original.call(this,userId);
      if (change === 'session rotation') {
        const id = env.CQU_QUICKLOGIN_DEVICE.idFromName(userId + ':' + f.deviceId);
        await runInDurableObject(env.CQU_QUICKLOGIN_DEVICE.get(id), async (_, state) => {
          await state.storage.put('session', { ...await state.storage.get<object>('session'), sessionVersion:2 });
        });
      }
      if (change === 'unbind') return {...latest,state:'unbound' as const};
      if (change === 'credential change') return {...latest,credentialRevision:latest.credentialRevision+1};
      return latest;
    });
  const response = await f.send('exports',{expected});
  expect([403,409]).toContain(response.status);
  expect(await response.json()).toMatchObject({code:change === 'revocation' ? 'DEVICE_REVOKED' : change === 'session rotation' ? 'SESSION_CHANGED' : 'STALE_SNAPSHOT'});
  expect(snapshots).toHaveBeenCalledTimes(2);
});
