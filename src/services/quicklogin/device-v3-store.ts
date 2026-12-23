import type { Env } from '../../types';
import type { DeviceAuthority, StoredDeviceSession } from './contracts';
import type { BindingSnapshot } from './binding-snapshot';
import { QuickloginAccountClient } from './account-client';
import { QuickloginLoginBrokerClient } from './login-broker-client';
import { quickloginSessionUsableUntil } from './maintenance';
import { extractSsoCookies } from './cookie-envelope';
import { BROWSER_INVOCATION_BUDGET_MS, BROWSER_CLEANUP_MARGIN_MS } from '../cqu-browser-budget';
import { parseOperationRequest, parseReceiptRequest, parseReconcileRequest, sameTuple, type Operation, type ReconcileRequest, type ReceiptAck, type ReasonCode, type ReportedLocal, type VersionTuple, type ExportEnvelope, type ReceiptRequest, type ClientMetadata } from '../../../shared/quicklogin-protocol-v3';
export class V3Error extends Error { constructor(readonly code: ReasonCode, readonly retryAt: number | null = null) { super(code); } }
export interface DeviceV3Read { session: StoredDeviceSession; report: ReportedLocal | null; operation: Operation | null; client: ClientMetadata | null }
type DeviceRef = Pick<DeviceAuthority, 'ownerUserId' | 'deviceId' | 'grantId'>;
type Ack = Omit<ReceiptAck, 'snapshot'>;
interface StoredOperation { operation: Operation; leaseToken: string; grantId: string; fingerprint: string; expiresAt: number }
interface IssuedExport { tuple: VersionTuple; grantId: string; createdAt: number; applyBefore: number; expiresAt: number }
interface ReportEpoch { epoch: string; grantId: string }
const SESSION = 'session', ACTIVE = 'v3:active', REPORT = 'v3:report', EPOCH = 'v3:reportEpoch';
export function sessionTuple(session: StoredDeviceSession): VersionTuple {
 return { deviceId: session.deviceId, generation: session.generation, bindingEpoch: session.bindingEpoch, credentialRevision: session.credentialRevision ?? session.bindingEpoch, sessionVersion: session.sessionVersion };
}
export async function settleV3Operation(tx: DurableObjectTransaction, session: StoredDeviceSession): Promise<void> {
 if (!session.operationId) return;
 const stored = await tx.get<StoredOperation>(ACTIVE);
 const current = await tx.get<StoredDeviceSession>(SESSION);
 if (!stored || stored.operation.operationId !== session.operationId || stored.leaseToken !== session.leaseToken || current?.operationId !== session.operationId || current.leaseToken !== session.leaseToken || !['queued', 'running'].includes(stored.operation.state)) return;
 stored.operation = { ...stored.operation, state: session.state === 'ready' ? 'succeeded' : session.state === 'needs_reauth' ? 'blocked' : 'retry_wait', stage: null, completedAt: Date.now(), retryAt: session.nextAttemptAt, resultCode: session.reasonCode ?? null };
 delete current.operationId;
 delete current.leaseToken;
 await tx.put({ [ACTIVE]: stored, [`v3:operation:${stored.operation.operationId}`]: stored, [SESSION]: current });
}
export class DeviceV3Store {
 constructor(private readonly storage: DurableObjectStorage, private readonly env: Env,
   private readonly notify: (a: DeviceAuthority) => Promise<void>) {}
 private async binding(a: DeviceAuthority) { return new QuickloginLoginBrokerClient(this.env).getBindingSnapshot(a.ownerUserId); }
 private async authority(a: DeviceRef) {
  const live = await new QuickloginAccountClient(this.env).getDeviceAuthority(a.ownerUserId, a.deviceId);
  if (live.grantId !== a.grantId || live.reason === 'DEVICE_REVOKED') throw new V3Error('DEVICE_REVOKED');
  return live;
 }
 private assertAllowed(a: DeviceAuthority) {
  if (!a.allowed) throw new V3Error(a.reason === 'MASTER_DISABLED' ? 'MASTER_DISABLED' : a.reason === 'DEVICE_DISABLED' ? 'DEVICE_DISABLED' : a.reason === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : 'QUOTA_BLOCKED');
 }
 private assertBinding(b: BindingSnapshot) {
  if (b.state !== 'bound') throw new V3Error(b.state === 'updating' ? 'BINDING_UPDATING' : b.state === 'unbound' ? 'BINDING_UNBOUND' : 'INTERNAL_STATE_UNAVAILABLE');
 }
 async read(a: DeviceAuthority): Promise<DeviceV3Read> {
  const live = await this.authority(a);
  return this.readCurrent(live, await this.binding(live).catch(() => null));
 }
 async readCurrent(live: DeviceAuthority, binding: BindingSnapshot | null, input?: ReconcileRequest | ReceiptRequest) {
  if (((await this.storage.get<number>('v3:lastPrune')) ?? 0) + 60 * 60_000 < Date.now()) {
   const now = Date.now();
   await this.storage.transaction(async tx => {
    for (const prefix of ['v3:operation:', 'v3:export:']) {
     const entries = await tx.list<{ expiresAt: number }>({ prefix });
     const expired = [...entries].filter(([, value]) => value.expiresAt <= now).map(([key]) => key);
     if (expired.length) await tx.delete(expired);
    }
    const keys = await tx.list<{ operationId: string }>({ prefix: 'v3:key:' });
    for (const [key, value] of keys) if (!(await tx.get(`v3:operation:${value.operationId}`))) await tx.delete(key);
    await tx.put('v3:lastPrune', now);
   });
  }
  let session = await this.storage.get<StoredDeviceSession>(SESSION);
  if (!session || session.generation !== live.generation || (!live.allowed && !['paused','disabled','revoked'].includes(session.state))) {
   await this.notify(live); session = await this.storage.get<StoredDeviceSession>(SESSION);
  }
  if (!session) throw new V3Error('INTERNAL_STATE_UNAVAILABLE');
  // An older bearer request must not cancel a newer generation's operation.
  if (session.generation > live.generation) throw new V3Error('STALE_SNAPSHOT');
  if (binding) {
   const changed = session.bindingEpoch !== binding.bindingEpoch || (session.credentialRevision ?? session.bindingEpoch) !== binding.credentialRevision;
   const recoverableLegacyReason = session.reasonCode == null || session.reasonCode === 'BLOCKED_UNKNOWN' || session.reasonCode === 'BINDING_UNBOUND';
   const legacy = live.allowed && recoverableLegacyReason && session.state === 'needs_reauth' && binding.state === 'bound' && binding.credentialsState !== 'rejected' && binding.credentialsState !== 'interaction_required' && session.legacyRecoveryEpoch !== binding.bindingEpoch;
   if (changed || legacy) {
    await this.storage.transaction(async tx => {
     const current = await tx.get<StoredDeviceSession>(SESSION);
     if (!current || current.generation !== live.generation) return;
     session = { ...current, bindingEpoch: binding!.bindingEpoch, credentialRevision: binding!.credentialRevision,
       // Keep disabled/paused devices aligned without starting a school session.
       state: !live.allowed ? current.state : binding!.state === 'bound' ? 'preparing' : 'needs_reauth',
       reasonCode: !live.allowed ? current.reasonCode : binding!.state === 'bound' ? null : binding!.state === 'updating' ? 'BINDING_UPDATING' : 'BINDING_UNBOUND',
       storageState: changed ? null : current.storageState, exportDigest: changed ? null : current.exportDigest,
       legacyRecoveryEpoch: binding!.bindingEpoch, deviceRevision: (current.deviceRevision ?? 0) + 1, nextAttemptAt: null };
     delete session.operationId; delete session.leaseToken;
     await tx.put(SESSION, session); await tx.delete(REPORT);
     if (live.allowed && binding!.state === 'bound') await tx.setAlarm(Date.now());
    });
   }
  }
  let active = await this.storage.get<StoredOperation>(ACTIVE);
  if (active && ['running','queued'].includes(active.operation.state)) {
   const invalid = !live.allowed || !sameTuple(active.operation.versions, sessionTuple(session));
   const timedOut = active.operation.deadlineAt !== null && active.operation.deadlineAt + BROWSER_CLEANUP_MARGIN_MS < Date.now();
   if (invalid || timedOut) {
    await this.storage.transaction(async tx => {
     const current = await tx.get<StoredOperation>(ACTIVE);
     if (!current || current.operation.operationId !== active!.operation.operationId) return;
     current.operation.state = invalid ? 'cancelled' : 'retry_wait';
     current.operation.cancelReason = invalid ? 'STALE_SNAPSHOT' : null;
     current.operation.resultCode = invalid ? 'STALE_SNAPSHOT' : 'OPERATION_TIMEOUT';
     current.operation.completedAt = Date.now(); current.operation.retryAt = timedOut ? Date.now() + 60_000 : null;
     await tx.put({ [ACTIVE]: current, [`v3:operation:${current.operation.operationId}`]: current });
     const value = await tx.get<StoredDeviceSession>(SESSION);
     if (value?.operationId === current.operation.operationId) {
      delete value.operationId; delete value.leaseToken;
      if (timedOut && live.allowed) { value.state = 'temporary_unavailable'; value.reasonCode = 'OPERATION_TIMEOUT'; value.nextAttemptAt = current.operation.retryAt; await tx.setAlarm(value.nextAttemptAt!); }
      await tx.put(SESSION, value); session = value;
     }
     active = current;
    });
   }
  }
  if (session.state === 'preparing' && live.allowed && binding?.state === 'bound' && binding.credentialsState !== 'rejected' && binding.credentialsState !== 'interaction_required') {
   await this.storage.transaction(async tx => {
    const current = await tx.get<StoredDeviceSession>(SESSION);
    const operation = await tx.get<StoredOperation>(ACTIVE);
    if (!current || current.generation !== live.generation || current.bindingEpoch !== binding!.bindingEpoch ||
        (current.credentialRevision ?? current.bindingEpoch) !== binding!.credentialRevision ||
        current.state !== 'preparing' || current.storageState || current.operationId ||
        current.reasonCode === 'INTERACTION_REQUIRED' ||
        (operation && ['queued', 'running'].includes(operation.operation.state)) ||
        (!(input && 'client' in input) && !(await tx.get('v3:client'))) || (await tx.getAlarm()) !== null) return;
    await tx.setAlarm(Math.max(Date.now(), current.nextAttemptAt ?? 0));
   });
  }
  const result = input ? await this.record(live, binding, input) : { ack: null, changed: false };
  if (input) session = (await this.storage.get<StoredDeviceSession>(SESSION)) ?? session;
  return { ...result, session, report: (await this.storage.get<ReportedLocal>(REPORT)) ?? null, operation: active?.operation ?? null, client: (await this.storage.get<ClientMetadata>('v3:client')) ?? null };
 }
 async operation(a: DeviceAuthority, raw: unknown): Promise<Operation> {
  const input = parseOperationRequest(raw), live = await this.authority(a);
  const fingerprint = JSON.stringify({ command: input.command, expected: input.expected, enabled: input.enabled ?? null });
  const key = `v3:key:${a.grantId}:${input.idempotencyKey}`;
  const previousKey = await this.storage.get<{ operationId: string; fingerprint: string }>(key);
  const previousId = previousKey?.operationId;
  if (previousId) {
   const previous = await this.storage.get<StoredOperation>(`v3:operation:${previousId}`);
   if (previous && previous.expiresAt > Date.now()) {
    if (previousKey!.fingerprint !== fingerprint) throw new V3Error('IDEMPOTENCY_CONFLICT');
    if (previous.operation.command === 'set_enabled' && previous.operation.state === 'queued') return this.completeEnabled(live, previous.operation, input.enabled!);
    return previous.operation;
   }
  }
  const binding = await this.binding(live), read = await this.readCurrent(live, binding);
  if (!sameTuple(input.expected, sessionTuple(read.session)) || live.generation !== input.expected.generation || input.expected.bindingEpoch !== binding.bindingEpoch || input.expected.credentialRevision !== binding.credentialRevision) throw new V3Error('STALE_SNAPSHOT');
  if (input.command !== 'set_enabled') {
   this.assertAllowed(live); this.assertBinding(binding);
   if (binding.credentialsState === 'rejected' && binding.evidenceCredentialRevision === binding.credentialRevision) throw new V3Error('CREDENTIALS_REJECTED');
   if (binding.credentialsState === 'interaction_required' || read.session.reasonCode === 'INTERACTION_REQUIRED') throw new V3Error('INTERACTION_REQUIRED');
   if (read.session.nextAttemptAt !== null && read.session.nextAttemptAt > Date.now()) throw new V3Error('VERIFICATION_COOLDOWN', read.session.nextAttemptAt);
  }
  const now = Date.now(); let result!: Operation;
  await this.storage.transaction(async tx => {
   const session = await tx.get<StoredDeviceSession>(SESSION);
   if (!session || !sameTuple(input.expected, sessionTuple(session))) throw new V3Error('STALE_SNAPSHOT');
   if (input.command !== 'set_enabled' && session.reasonCode === 'INTERACTION_REQUIRED') throw new V3Error('INTERACTION_REQUIRED');
   const active = await tx.get<StoredOperation>(ACTIVE);
   if (input.command !== 'set_enabled' && active && ['running','queued'].includes(active.operation.state) && sameTuple(active.operation.versions, input.expected)) { result = active.operation; await tx.put(key, { operationId: result.operationId, fingerprint }); return; }
   const operation: Operation = { operationId: crypto.randomUUID(), command: input.command, versions: input.expected, state: 'queued', stage: 'waiting_capacity', attempt: 0, createdAt: now, startedAt: null, deadlineAt: now + BROWSER_INVOCATION_BUDGET_MS, completedAt: null, retryAt: null, resultCode: null, cancelReason: null };
   if (input.command === 'ensure_session' && session.state === 'ready' && session.storageState) { operation.state = 'succeeded'; operation.stage = null; operation.completedAt = now; }
   const stored: StoredOperation = { operation, fingerprint, grantId: a.grantId, leaseToken: crypto.randomUUID(), expiresAt: now + 24 * 60 * 60_000 };
   await tx.put({ [ACTIVE]: stored, [`v3:operation:${operation.operationId}`]: stored, [key]: { operationId: operation.operationId, fingerprint } });
   if (operation.state === 'queued' && input.command !== 'set_enabled') {
    delete session.pendingKeepaliveMint;
    await tx.delete('pendingKeepaliveState');
    session.operationId = operation.operationId; session.leaseToken = stored.leaseToken; session.reasonCode = null; session.state = session.storageState ? 'refreshing' : 'preparing'; session.nextAttemptAt = null; session.deviceRevision = (session.deviceRevision ?? 0) + 1;
    await tx.put(SESSION, session); await tx.setAlarm(now);
   }
   result = operation;
  });
  if (input.command === 'set_enabled') return this.completeEnabled(live, result, input.enabled!);
  return result;
 }
 private async completeEnabled(a: DeviceAuthority, operation: Operation, enabled: boolean): Promise<Operation> {
  const accounts = new QuickloginAccountClient(this.env);
  let live = await this.authority(a);
  if (live.enabled !== enabled) {
   if (live.generation !== operation.versions.generation) throw new V3Error('STALE_SNAPSHOT');
   live = await accounts.setDeviceEnabled(a.ownerUserId, a.deviceId, enabled, operation.versions.generation);
  }
  await this.notify(live);
  const result: Operation = { ...operation, state: 'succeeded', stage: null, completedAt: Date.now() };
  await this.storage.transaction(async tx => {
   const key = `v3:operation:${operation.operationId}`, stored = await tx.get<StoredOperation>(key);
   if (!stored) throw new V3Error('INTERNAL_STATE_UNAVAILABLE');
   stored.operation = result; await tx.put(key, stored);
   if ((await tx.get<StoredOperation>(ACTIVE))?.operation.operationId === operation.operationId) await tx.put(ACTIVE, stored);
  });
  return result;
 }
 async getOperation(a: DeviceAuthority, id: string): Promise<Operation> {
  await this.read(a);
  const stored = await this.storage.get<StoredOperation>(`v3:operation:${id}`);
  if (!stored || stored.expiresAt <= Date.now() || stored.grantId !== a.grantId) throw new V3Error('FORBIDDEN');
  return stored.operation;
 }
 async markRunning(session: StoredDeviceSession, authority?: DeviceAuthority): Promise<StoredDeviceSession | null> {
  return this.storage.transaction(async tx => {
   const current = await tx.get<StoredDeviceSession>(SESSION);
   if (!current || !sameTuple(sessionTuple(current), sessionTuple(session)) || current.operationId !== session.operationId || current.leaseToken !== session.leaseToken || ['disabled', 'revoked', 'paused'].includes(current.state)) return null;
   let stored = await tx.get<StoredOperation>(ACTIVE);
   const now = Date.now();
   if (current.operationId && stored?.operation.operationId === current.operationId && stored.leaseToken === current.leaseToken && ['queued', 'running'].includes(stored.operation.state)) {
    if (stored.operation.state !== 'queued' || !sameTuple(stored.operation.versions, sessionTuple(current)) || stored.operation.deadlineAt === null || stored.operation.deadlineAt <= now) return null;
    stored.operation = { ...stored.operation, state: 'running', stage: 'authenticating', attempt: stored.operation.attempt + 1, startedAt: now, completedAt: null };
   } else {
    // Terminal history remains queryable, but cannot own another browser attempt.
    if (!authority) return current.operationId ? null : current;
    if (!stored && !(await tx.get('v3:client'))) return current;
    const operation: Operation = { operationId: crypto.randomUUID(), command: current.storageState ? 'retry_session' : 'ensure_session', versions: sessionTuple(current), state: 'running', stage: 'authenticating', attempt: 1, createdAt: now, startedAt: now, deadlineAt: now + BROWSER_INVOCATION_BUDGET_MS, completedAt: null, retryAt: null, resultCode: null, cancelReason: null };
    stored = { operation, leaseToken: crypto.randomUUID(), grantId: authority.grantId, fingerprint: `automatic:${operation.operationId}`, expiresAt: now + 24 * 60 * 60_000 };
    current.operationId = operation.operationId;
    current.leaseToken = stored.leaseToken;
   }
   delete current.pendingKeepaliveMint;
   await tx.delete('pendingKeepaliveState');
   current.deviceRevision = (current.deviceRevision ?? 0) + 1;
   await tx.put({ [ACTIVE]: stored, [`v3:operation:${stored.operation.operationId}`]: stored, [SESSION]: current });
   await tx.setAlarm(stored.operation.deadlineAt! + BROWSER_CLEANUP_MARGIN_MS);
   return current;
  });
 }
 async finish(session: StoredDeviceSession): Promise<void> {
  await this.storage.transaction(tx => settleV3Operation(tx, session));
 }
 async export(a: DeviceRef, expected: VersionTuple): Promise<ExportEnvelope> {
  const live = await this.authority(a); this.assertAllowed(live);
  const binding = await this.binding(live); this.assertBinding(binding);
  if (binding.bindingEpoch !== expected.bindingEpoch || binding.credentialRevision !== expected.credentialRevision || live.generation !== expected.generation) throw new V3Error('STALE_SNAPSHOT');
  function currentState(session: StoredDeviceSession | undefined) {
   if (!session || !sameTuple(expected, sessionTuple(session)) || !session.storageState ||
       !['ready','refreshing','temporary_unavailable','needs_reauth'].includes(session.state) ||
       (quickloginSessionUsableUntil(session) ?? 0) <= Date.now()) throw new V3Error('SESSION_CHANGED');
   return session.storageState;
  }
  const envelope = await this.storage.transaction(async tx => {
   const storageState = currentState(await tx.get<StoredDeviceSession>(SESSION));
   const now = Date.now(), exportId = crypto.randomUUID();
   const envelope: ExportEnvelope = { ...expected, protocolVersion: 3, exportId, createdAt: now, applyBefore: now + 30_000, cookies: extractSsoCookies(storageState, now) };
   await tx.put(`v3:export:${exportId}`, { tuple: expected, grantId: a.grantId, createdAt: now, applyBefore: envelope.applyBefore, expiresAt: now + 24 * 60 * 60_000 } satisfies IssuedExport);
   return envelope;
  });
  // The envelope stays inside this DO until both authorities have confirmed it again.
  const latest = await this.binding(live);
  const after = await this.authority(live);
  currentState(await this.storage.get<StoredDeviceSession>(SESSION));
  if (!after.allowed || after.generation !== live.generation || latest.state !== 'bound' ||
      latest.bindingRevision !== binding.bindingRevision || latest.bindingTransitionId !== binding.bindingTransitionId ||
      latest.bindingEpoch !== expected.bindingEpoch || latest.credentialRevision !== expected.credentialRevision ||
      Date.now() >= envelope.applyBefore) throw new V3Error('STALE_SNAPSHOT');
  return envelope;
 }

 async receipt(a: DeviceAuthority, raw: unknown): Promise<Ack> {
  const input = parseReceiptRequest(raw), live = await this.authority(a);
  return (await this.record(live, await this.binding(live), input)).ack!;
 }
 async report(a: DeviceAuthority, raw: unknown): Promise<void> {
  const input = parseReconcileRequest(raw), live = await this.authority(a);
  await this.record(live, await this.binding(live), input);
 }

 /** A fresh integrity observation need not issue another acknowledgement. */
 private async record(live: DeviceAuthority, binding: BindingSnapshot | null, input: ReceiptRequest | ReconcileRequest) {
  const { reportEpoch, clientReportSeq } = input;
  const local = 'local' in input ? input.local : null;
  const receipt = 'receipt' in input ? input.receipt : input.local.receipt;
  return this.storage.transaction(async tx => {
   const now = Date.now();
   const ack: Ack | null = receipt ? { accepted: false, receivedAt: now, reasonCode: 'STALE_SNAPSHOT',
    acceptedTuple: null, exportId: receipt.exportId, reportEpoch, clientReportSeq } : null;
   const unchanged = { ack, changed: false };
   const session = await tx.get<StoredDeviceSession>(SESSION);
   if (!session || session.generation !== live.generation) return unchanged;
   const epoch = await tx.get<ReportEpoch>(EPOCH);
   if (epoch?.grantId === live.grantId && epoch.epoch !== reportEpoch) {
    if (local) throw new V3Error('INVALID_REQUEST');
    if (ack) ack.reasonCode = 'INVALID_REQUEST';
    return unchanged;
   }
   const prior = epoch?.grantId === live.grantId ? await tx.get<ReportedLocal>(REPORT) : null;
   const sameSequence = prior?.clientReportSeq === clientReportSeq;
   if (prior && (prior.clientReportSeq > clientReportSeq ||
       (sameSequence && JSON.stringify(prior.receipt) !== JSON.stringify(receipt)))) return unchanged;

   let acknowledgedAt: number | null = null;
   let returnAck = true;
   if (receipt && ack) {
    if (!live.allowed || binding?.state !== 'bound' || receipt.bindingEpoch !== binding.bindingEpoch ||
        receipt.credentialRevision !== binding.credentialRevision || !sameTuple(receipt, sessionTuple(session))) return unchanged;
    const previous = prior?.receipt;
    const confirmed = prior?.reportEpoch === reportEpoch && prior.acknowledgedAt !== null &&
      previous?.result === receipt.result && previous.exportId === receipt.exportId && sameTuple(previous, receipt);
    if (receipt.result === 'applied') {
     // A changed verifiedAt only reports a local read. Resolve a lost response with the original ACK.
     if (receipt.verifiedAt === null || receipt.verifiedAt > now + 60_000 ||
         (confirmed && previous.verifiedAt !== null && receipt.verifiedAt < previous.verifiedAt)) {
      ack.reasonCode = 'INVALID_REQUEST';
      return unchanged;
     }
     if (!confirmed) {
      const issued = await tx.get<IssuedExport>(`v3:export:${receipt.exportId}`);
      if (!issued || issued.grantId !== live.grantId || !sameTuple(issued.tuple, receipt) ||
          issued.expiresAt <= now || receipt.verifiedAt < issued.createdAt - 60_000) {
       ack.reasonCode = 'INVALID_REQUEST';
       return unchanged;
      }
     }
    }
    // An up-to-date client has seen this ACK. A client behind the device revision
    // may have lost the response and can recover it in this same round trip.
    returnAck = !confirmed || !('observed' in input) || input.observed?.deviceRevision !== session.deviceRevision;
    acknowledgedAt = confirmed ? prior.acknowledgedAt! : now;
    ack.accepted = true; ack.reasonCode = null; ack.acceptedTuple = sessionTuple(session);
    ack.receivedAt = acknowledgedAt;
    if (confirmed && sameSequence) return unchanged;
   } else if (sameSequence) return unchanged;

   const client = 'client' in input ? input.client : (await tx.get<ClientMetadata>('v3:client')) ?? null;
   const report: ReportedLocal = {
    reportEpoch, clientReportSeq, receipt, client, acknowledgedAt, receivedAt: now,
    verificationAge: receipt?.verifiedAt == null ? null : Math.max(0, now - receipt.verifiedAt),
    cookieState: local?.cookieState ?? receipt!.result,
    enabledIntent: local?.enabledIntent ?? prior?.enabledIntent ?? true,
    mode: local?.mode ?? (receipt?.result === 'manual' ? 'manual' : prior?.mode ?? 'automatic'),
    schoolAccess: local ? local.schoolAccess ?? 'unverified' : prior?.schoolAccess ?? 'unverified',
   };
   session.deviceRevision = (session.deviceRevision ?? 0) + 1;
   await tx.put({ [REPORT]: report, [SESSION]: session,
    ...(epoch?.grantId === live.grantId ? {} : { [EPOCH]: { epoch: reportEpoch, grantId: live.grantId } }),
    ...('client' in input && JSON.stringify(prior?.client) !== JSON.stringify(client) ? { 'v3:client': client } : {}),
   });
   return { ack: returnAck ? ack : null, changed: true };
  });
 }
}
