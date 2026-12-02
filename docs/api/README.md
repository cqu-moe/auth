# API contracts

`openapi.json` is the complete repository contract (OpenAPI 3.1.1).
`cloudflare.openapi.json` is the OpenAPI 3.0.3 projection prepared for a later API Shield import.
It is written as compact JSON to stay below the dashboard's 512 KiB upload limit;
the Cloudflare projection omits `pattern` constraints because Cloudflare does not
document its accepted regular-expression subset. The application still enforces them.
Better Auth string arrays missing an item schema are projected with string `items`;
unsupported `uniqueItems` constraints remain application-validated.
`endpoints.json` is the exact runtime method/path/operationId manifest.
`coverage.json` records, per operation, what Cloudflare can validate and what remains application-validated.
`auth-policy.json` records the exact authentication policy and evidence source for every runtime operation.
`shared/api-types.generated.ts` is generated from the complete contract and must not be edited manually.

The generated endpoint manifest classifies each operation as canonical HTTP,
WebSocket, or permanent discovery. Retired business paths have no entries. Generation
fails unless the runtime, complete OpenAPI, Cloudflare projection, endpoint manifest,
coverage manifest, and authentication policy have exactly the same operation set and operation IDs.

Custom JSON request schemas are generated from the same strict Zod definitions used by
the handlers. Better Auth operations retain the locked 1.7.29 plugin schemas; their
OpenAPI security is replaced only by the explicit policy ledger, including public,
optional-session, session-only, admin, Bearer, OAuth client, and two-factor-cookie cases.

## Central account security contract

`src/api/openapi/security-model.ts` is the single source for the issue #123
HTTP contract. Each entry declares the request body, success body, stable policy
error codes, query parameters, and the authentication gate (`x-auth-gate`) for one
operation. The base document writes these entries for Better Auth custom-plugin
endpoints, and the Better Auth merge prefers them over plugin-generated schemas
while keeping Better Auth's security replacement, operation IDs, and Turnstile
parameters. New business operations report failures as RFC 9457 Problem Details
with a documented `code` and a Better Auth compatible `message`. Better Auth
native operations keep their existing client-readable success and error bodies.
The HTTP adapter in `src/api/v1/auth.ts` applies the Problem Details conversion
only to custom business endpoints; Cloudflare does not validate responses.

New business operations wrap success in `{data}`, except `password-reset/open`,
which retains its existing flat `{status, requestId, expiresAt}` response. Security events
return `{data, nextCursor}` at the top level. Registration flows may include
`email` for restoration in the original browser. Change-email flows may include
`targetEmail`. While registration or an authenticated email change awaits mail,
`emailSent` reports whether the current application and stage have a live message.
Replacing an application can invalidate its links while the mailbox stays on its
60-second cooldown.

Any response that issues `backupCodes` also carries `recoveryCodeOwnerId`, the
account that owns that batch. The browser compares it with the authenticated
user before showing the one-time codes, including after a session rotation.

`listHttpOperations` is the only source of published paths, for the served
document, generated artifacts, runtime 404/405 fallback, and `allowedMethods`.
Contract entries whose runtime route is not mounted do not create OpenAPI paths.

Password, recovery-code, TOTP-secret and session-token fields are `writeOnly` in
both the complete contract and the Cloudflare projection. The Cloudflare
projection also drops `pattern` constraints; the application still enforces them.

## OAuth client edits

Creation and editing accept the same enumerated authentication methods, client
types, subject types, grants and response types. The `authorization_code` grant
requires the `code` response type. A client with only `client_credentials` uses
`response_types: []`.

On `PATCH /api/v1/admin/oauth-clients/{id}`, omitting `token_endpoint_auth_method`
keeps the existing method. An explicit `null` resets it to `client_secret_basic`.
The resulting configuration must be valid for the client type. To convert a
public client to confidential, send `type: "web"` with the new method. The
successful response returns the newly issued secret once.

Client edits and secret rotations compare the stored credentials, application type,
grants, response types and redirect URIs at commit. If one of these fields has
changed, the stale request returns `409 OAUTH_CLIENT_CHANGED` and writes nothing. Refresh the client
before retrying. Repeating a completed conversion preserves the issued secret.

## QuickLogin contract boundaries

The Worker and SPA import the v3 wire contract directly from
`shared/quicklogin-protocol-v3.ts`. The API generation and check commands derive
the local OpenAPI schemas from this file. For a separately checked out extension,
`node scripts/generate-quicklogin-protocol.mjs --extension-root <checkout> --check`
compares its standalone contract and digest byte for byte. Omit `--check` to
regenerate the extension copy.

- `GET` device list and device `DELETE` use the Auth website Cookie and require the
  configured website origin at runtime where applicable.
- Register, device `PUT`, status, refresh, and export use Bearer authentication and
  one of the exact configured canary/store extension origins. OPTIONS is registered only for the five
  exact device resources and advertises only that resource's methods.
- Device success and error responses are native QuickLogin DTOs, including
  `QuickloginNativeError`; they are not wrapped in `{data}` or Problem Details.
- The QuickLogin root and four canonical admin policy/quota operations use `{data}`
  on success and RFC 9457 Problem Details on failure.
- Public components include the device/status/list/preference/quota/migration and
  export protocol DTOs. Internal grant records, DO account state, stored browser
  state, and pending operation state are not public schemas.

Personal device management returns an opaque session `id` and the boolean `current`.
Pass that ID as `sessionId` to `POST /api/v1/auth/revoke-session` within personal sudo.
The privileged Better Auth admin list retains its historical `token` field as a
revocation reference. Pass it verbatim as `sessionToken` to the admin revoke endpoint.

The old OAuth authorize/token paths, reset callback, and QuickLogin device paths are
retired. D01-D05 discovery paths remain because they publish metadata for the stable
issuer `https://auth.cqu.moe/api/auth`; they are not legacy business API operations.

Cloudflare retains JSON request bodies and path/query parameters. Its schema
validation does not validate form bodies, WebSocket messages, or responses; every
such exception and the native QuickLogin response contract is recorded in
`coverage.json`. The application continues to validate all of them.

Run `pnpm run generate:api` twice, then `pnpm run check:api` and `pnpm run lint:api`.
Generation and validation are local: they do not upload a schema, enable API Shield,
change WAF rules, or deploy the Worker.

`POST /api/v1/cqu/binding` requires the exact configured Auth website `Origin`,
including for an empty body. Missing, opaque (`null`), sibling, and other origins
return `403 FORBIDDEN_ORIGIN`; a same-origin empty POST still creates a direct
binding. Host-only `SameSite=Lax` cookies alone do not isolate same-site siblings.
