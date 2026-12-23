import type { Env } from '../../types';
import { QuickloginAccountClient } from './account-client';
import { QuickloginDeviceClient, type SnapshotUpdate, type SnapshotResult } from './device-client';
import { QuickloginLoginBrokerClient } from './login-broker-client';
import { type DeviceV3Store, V3Error } from './device-v3-store';
import { derivePresentation, type DeviceSnapshot, type BindingFacts, type ReasonCode } from '../../../shared/quicklogin-protocol-v3';
import { quickloginDeviceModeEnabled } from './mode';
import { quickloginSessionUsableUntil } from './maintenance';
export const unknownBinding: BindingFacts = { state: 'unknown', credentialsState: 'unknown', evidenceAt: null, evidenceKind: 'none', evidenceCredentialRevision: null, bindingTransitionId: null };
export async function snapshotV3(env: Env, userId: string, deviceId: string): Promise<DeviceSnapshot> {
 return (await new QuickloginDeviceClient(env).snapshotV3(userId, deviceId)).snapshot;
}

// Run inside the device DO. Only return the public snapshot, never the stored browser state.
export async function deviceSnapshot(env: Env, store: DeviceV3Store, userId: string, deviceId: string,
 update?: SnapshotUpdate): Promise<SnapshotResult> {
 const accounts = new QuickloginAccountClient(env), broker = new QuickloginLoginBrokerClient(env);
 let ack: SnapshotResult['ack'] = null;
 for (let attempt = 0; attempt < 2; attempt++) {
  const write = attempt === 0 ? update : undefined;
  const authority = write?.authority ?? await accounts.deviceV3(userId, deviceId);
  if (authority.reason === 'DEVICE_REVOKED' || (update && authority.grantId !== update.authority.grantId)) throw new V3Error('DEVICE_REVOKED');
  const binding = await broker.getBindingSnapshot(userId).catch(() => null);
  // Apply the report only once. A racing change only needs a fresh read.
  const data = await store.readCurrent(authority, binding, write?.input);
  if (write) ack = data.ack;
  const afterBinding = await broker.getBindingSnapshot(userId).catch(() => null);
  const heartbeat = write && 'ip' in write;
  const live = heartbeat
   ? await accounts.heartbeatV3(userId, deviceId, write.authority.grantId, { protocolVersion: 2, appliedVersion: null,
      observedGeneration: write.input.observed?.generation ?? authority.generation, browserVersion: write.input.client.browserVersion }, write.ip)
   : await accounts.deviceV3(userId, deviceId, data.changed);
  if (live.reason === 'DEVICE_REVOKED' || (update && live.grantId !== update.authority.grantId)) throw new V3Error('DEVICE_REVOKED');
  const stable = live.revision === authority.revision + (heartbeat || data.changed ? 1 : 0) &&
   live.generation === authority.generation && live.allowed === authority.allowed && live.grantId === authority.grantId &&
   binding !== null && afterBinding !== null && binding.bindingRevision === afterBinding.bindingRevision &&
   binding.bindingEpoch === afterBinding.bindingEpoch && binding.bindingTransitionId === afterBinding.bindingTransitionId &&
   binding.credentialRevision === afterBinding.credentialRevision && binding.state === afterBinding.state;
  if (!stable && attempt === 0) continue;
  const now = Date.now(), session = data.session;
  const aligned = stable && session.generation === live.generation && session.bindingEpoch === binding!.bindingEpoch && (session.credentialRevision ?? session.bindingEpoch) === binding!.credentialRevision;
  const usableUntil = quickloginSessionUsableUntil(session);
  const usable = aligned && usableUntil !== null && usableUntil > now;
  const policy = !quickloginDeviceModeEnabled(env) ? 'service_paused' : !live.masterEnabled ? 'master_off' : live.disabledReason === 'quota_reduced' || live.reason === 'NO_DEVICE_CAPACITY' ? 'quota_blocked' : !live.enabled ? 'device_off' : 'enabled';
  const state = session.state === 'ready' ? 'ready' : session.state === 'preparing' ? data.operation?.state === 'running' ? 'logging_in' : 'queued' : session.state === 'needs_reauth' ? usable ? 'ready' : 'blocked' : session.state === 'temporary_unavailable' ? 'retry_wait' : session.state === 'disabled' ? 'paused' : session.state;
  const reason = !aligned ? binding === null || afterBinding === null ? 'INTERNAL_STATE_UNAVAILABLE' : 'RECONCILING' : session.reasonCode ?? (session.state === 'needs_reauth' ? 'BLOCKED_UNKNOWN' : null);
  const canAttempt = aligned && live.allowed && binding?.state === 'bound' && binding.credentialsState !== 'rejected' && binding.credentialsState !== 'interaction_required' && session.reasonCode !== 'INTERACTION_REQUIRED';
  const snapshot: DeviceSnapshot = {
   snapshotId: crypto.randomUUID(), serverTime: now, observedAt: now, freshUntil: now + 5 * 60_000,
   identity: { deviceId, installationId: data.client?.installationId ?? null, deviceName: live.deviceName ?? null },
   presence: { lastSeenAt: live.lastSeenAt, lastIp: live.lastIp ?? null },
   versions: { generation: live.generation, bindingEpoch: binding?.bindingEpoch ?? null, credentialRevision: binding?.credentialRevision ?? null, sessionVersion: session.sessionVersion, accountRevision: live.revision, deviceRevision: session.deviceRevision ?? 0, bindingRevision: binding?.bindingRevision ?? null },
   authorization: { state: live.reason === 'FORBIDDEN' ? 'reconnect_required' : 'authorized', policy, masterEnabled: live.masterEnabled, deviceEnabled: live.enabled, disabledReason: live.disabledReason ?? null, deviceLimit: live.deviceLimit, used: live.used },
   binding: binding ?? unknownBinding,
   cloud: { state: aligned ? state : 'queued', operationId: data.operation?.operationId ?? null, stage: data.operation?.stage ?? null, loginAt: session.loginAt, lastValidatedAt: session.lastKeepAliveAt, usableUntil: usable ? usableUntil : null, retryAt: session.nextAttemptAt, reasonCode: reason as ReasonCode | null, deadlineAt: data.operation?.deadlineAt ?? null },
   reportedLocal: data.report, observation: stable ? 'fresh' : 'checking',
   presentation: { statusCode: 'unknown', title: '状态暂时无法确认', detail: null, reasonCode: null, actionCode: 'reconcile', actionTarget: null, nextCheckAt: now + 5000, freshUntil: now + 5 * 60_000 },
   capabilities: { canEnsure: canAttempt, canRetry: canAttempt && (session.nextAttemptAt === null || session.nextAttemptAt <= now), canExport: usable && live.allowed && binding?.state === 'bound', canEnable: !live.enabled && live.masterEnabled && live.used < live.deviceLimit, canUseExistingSession: usable && live.allowed },
  };
  snapshot.presentation = derivePresentation(snapshot, {}, now);
  return { snapshot, ack };
 }
 throw new V3Error('RECONCILING');
}
