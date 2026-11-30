import { randomBytes } from 'node:crypto';
import { turnstileHeaders } from './turnstile.mjs';

/** Prepare a verified synthetic identity through real signup/verification, not INSERT user/session. */
export async function prepareAccount(runtime, { email, password, name = 'Synthetic Consumer' }) {
  if (!/^[a-z0-9._+-]+@example\.test$/i.test(email)) throw new Error('Only synthetic example.test identities are allowed');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = [...randomBytes(8)].map(byte => alphabet[byte % alphabet.length]).join('');
  await runtime.db.prepare('INSERT INTO registration_invitation(code,created_by,expires_at) VALUES (?,?,?)')
    .bind(code, 'synthetic-consumer', '2099-01-01T00:00:00.000Z').run();
  const cookies = new Map();
  async function post(path, body) {
    const response = await fetch(runtime.origin + '/api/v1' + path, {
      signal: AbortSignal.timeout(10000), method: 'POST',
      headers: { origin: runtime.origin, 'content-type': 'application/json', ...turnstileHeaders(path, runtime.origin),
        cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; ') },
      body: JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0];
      const split = pair.indexOf('=');
      cookies.set(pair.slice(0, split), pair.slice(split + 1));
    }
    const result = await response.json();
    if (!response.ok) throw new Error(`Synthetic registration failed at ${path} (${response.status}, ${result.code})`);
    return result;
  }
  const { data: { flowId } } = await post('/auth/registration/requests', { email, invitationCode:code });
  const delivered = await fetch(`${runtime.controlOrigin}/mail?email=${encodeURIComponent(email)}`, {signal:AbortSignal.timeout(10000)});
  const { otp } = await delivered.json();
  if (!/^[A-Z0-9]{8}$/.test(otp)) throw new Error('Missing registration proof');
  await post('/auth/email-proofs/confirm', {flowId, code:otp});
  await post('/auth/sign-up/email', {flowId, email, password, name});
  const user = await runtime.db.prepare('SELECT id,emailVerified FROM user WHERE email = ?').bind(email).first();
  if (!user?.emailVerified) throw new Error('Verified identity readback failed');
  return { email, password, userId: user.id };
}
