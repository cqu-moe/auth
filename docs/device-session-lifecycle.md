# Device lifetime and consumer authority

Ordinary interactive OAuth credentials belong to the central session identified by `sid`.
A valid JWT signature alone is insufficient: Auth requires a live, unexpired
session belonging to the subject, an existing unbanned user, and an enabled
issuing client. JWT access tokens need no persistent access-token row.
Sessionless legacy credentials require a fresh login. Official QuickLogin device
grants are the explicit exception: `offline_access`, `cqu:quicklogin:device`,
the configured client and its `quickloginOfficial` metadata, and a current
owner-bound `ql_grant` in the Account DO permit native tokens without `sid`.
An old token that still contains an ended `sid` must refresh; it is not revived.

## Consumer check

A confidential application calls `POST /api/v1/auth/oauth2/introspect` using its
own client authentication (`client_secret_basic` is supported), with a form body
`token=<access token>&token_type_hint=access_token`. The native endpoint validates
signature, issuer, audience and the caller's permission to introspect that token.
Auth additionally validates current session (or the QuickLogin grant), user and client state.

Require `active: true`, the expected `client_id` and `sub`, a nonempty `sid`, and
an unexpired `exp`. Missing or invalid authority returns `{ "active": false }`.
Non-200 responses, malformed results and unavailable authority fail closed.
Positive caching must have a hard maximum of 60 seconds; security-sensitive and
school-access requests require fresh authority. Do not renew cached authority
from a stale response or use refresh success as a substitute for introspection.

Only an administrator-approved client with `skipConsent: true` and a recognized
`metadata.subsystem` receives current `caps` for that subsystem and
`cquBindStatus`. Introspection removes stale copies of these fields from the
JWT. It does not add profile or role information: fetch profile/email through
native `/oauth2/userinfo`, which honors the token's scopes.

Use the native `/oauth2/token` endpoint to rotate refresh credentials. Auth
requires the stored refresh credential's live session even with `offline_access`
for ordinary clients. Official QuickLogin refresh rows with both device and
offline scopes instead require their live Account DO grant. Better Auth 1.7.29
handles PKCE, rotation, sender binding and removal of ended `sid` claims. Access
tokens retain the native one-hour TTL; each refresh rotation starts another
30-day refresh lifetime. Continuous use does not require opening the Auth website;
30 days without successful renewal requires reconnect. Expired or revoked
credentials are never revived.
QuickLogin device requests additionally retain their existing current grant and
device checks. QuickLogin alone may retry a rotated refresh credential for up to
60 seconds and receive the same encrypted, cached token response; no new token
family is issued. This covers a 15-second request timeout followed by the
extension's first 24–36-second retry. Replay requires an unbanned user, an approved
client, a live QuickLogin grant and an unrevoked refresh family.
The provider verifies client, scope, resource and sender binding again. Explicit
revocation and retries outside the window remain rejected; a delayed browser
wake-up or prolonged outage may still require reconnect. A cached response may
still contain an ended `sid`; the extension uses its returned refresh token to
renew again, with at most two forced refreshes per API request. Other OAuth clients
retain strict rotation without response replay.

DPoP proof validation is handled separately at the resource request;
introspection is an authenticated server-to-server authority check.

## Introspection reads

Auth creates a fresh adapter and revision snapshot for each HTTP request.
The introspection route reads the ordered table, view and index definitions
alongside that revision. A binding can reuse a successful Better Auth schema
check only for identical definitions in the same isolate. During a cold
check each metadata batch also checks its own snapshot against the initial
definitions. Failed checks and concurrent migrations cannot certify a new
layout. The D1 rate-limit write still includes the revision guard.

By default, the provider also checks
the configured issuer resource on every adapter. With one D1 binding per
Worker isolate, `resourceSeedScope: "process"` lets the provider remember
successful insert-only initialization across adapters. A cold isolate
checks the row and inserts it if missing. A warm isolate does not recreate
a deleted row. JWT audience validation still looks up the resource in D1.

Within one endpoint call, only complete client and session rows read by the
same unique key are reused. The provider verifies the caller's credentials
and the caller's right to introspect the token. The issuing client's approval
and subsystem govern disclosure, even when the caller is a different client.
The provider checks session expiry. Auth also checks strict expiry and that
the session belongs to the subject. Auth reads the current user for the ban
and role checks and still asks the Account DO to validate QuickLogin grants.
No result of these checks carries over to another request.

Opaque introspection skips rebuilding the capabilities that the response
hook discards. For approved ordinary clients, one D1 batch reads the user
again through the adapter, the two binding statuses and the issuing
subsystem's entitlement rows. This catches a ban committed between the
provider read and the final batch. QuickLogin checks the grant before
reading claims separately. Credentials take precedence over the address,
followed by the unbound default.

The [HTTP regression](../test/do/device-lifecycle.do.test.ts) counts D1
executions after resource initialization. Each batch counts once. With
Better Auth 1.7.29, an approved Calendar read takes eight calls for either
token format on a warm binding. One reads the revision and schema, two
enforce rate limiting, four validate the client and token, and one reads
the final user and claims. A fresh schema check adds three metadata calls
with the current migrations.

For a production comparison, match Schedule subrequest Ray IDs to Auth
traces and group by client and token format. Compare successful requests
against a matching pre-release sample for call count, duration of the union
of D1 intervals per request, and time to first byte. Measure error rates
over all attempts. Exclude token exchange and separate JWKS requests.

## Revocation scope

- App-local logout destroys that app's local session. It does not invoke central
  logout and must not silently log the user back in before they choose to log in.
- Website expiry, website sign-out and single website-session revocation leave
  independent QuickLogin authorization intact; ordinary clients remain session-bound.
- Revoking a QuickLogin device ends only its grant and OAuth family and advances
  its generation. Pausing a device or the master switch preserves the grant.
- Central all-device logout ends every central session and explicitly revokes all
  pending and active QuickLogin grants, including those with no registered device.
  Revoke-other-sessions also ends all independent device grants: none is implicitly
  identified with the current website session. Device trust and pending second-factor
  login records are removed.
- Changing a password requires personal sudo. The password path verifies the
  existing password and configured second factor. The Passkey path accepts a
  user-verified assertion. A successful change revokes all old central sessions
  and OAuth renewal credentials, including old QuickLogin grants, and issues a
  fresh ordinary session to the current browser. Adding or deleting a password
  has the same session effects.
- Password reset ends old sessions, OAuth renewal and device trust, while keeping
  registered MFA/Passkeys. The next login must still satisfy those factors.
- Administrator password replacement, account recovery and account ban explicitly
  revoke QuickLogin grants. Unbanning never revives them. Grant revocation and
  generation changes commit atomically in the existing Account DO; existing outbox
  delivery cleans OAuth families and notifies devices. Access denial does not wait
  for that delivery. Recovery keeps its existing atomic D1 credential replacement.

These operations do not remove private Worker RPC service credentials, school
bindings, business entitlements or background synchronization configuration.
The settings security section exposes single-device and all-device revocation.

Device grant revocation runs in Better Auth's native database `before` hooks,
after the endpoint validates credentials/permissions and before the relevant
password, ban or session write. For email password reset, the Account DO first records the link deadline without revoking any grant.
The D1 transaction that consumes the link also records the reset revision. The DO applies each committed
revision once before serving device requests, on an immediate notification, or at its durable alarm.
A failed reset leaves device grants usable. Bulk revocation also handles users with no other session rows.
One endpoint context shares one revocation result, including concurrent session
deletes; a fresh request always performs a fresh revocation.

For operations that revoke device grants before writing D1, if DO revocation fails, the security
write does not proceed. If revocation committed but its response was lost, or a
later D1 write fails, the old devices stay revoked and the security operation can
be retried; we never restore a revoked grant. Administrator recovery retains its
atomic D1 batch after grant revocation. Password changes remain unchanged when revocation fails.
Unused email-OTP password-reset routes remain disabled.
