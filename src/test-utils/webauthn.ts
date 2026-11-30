import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createRequire } from "node:module";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
// Resolve the transitive CBOR encoder through SimpleWebAuthn so pnpm's strict
// node_modules layout never needs a direct dependency for a test helper.
const serverRequire = createRequire(createRequire(import.meta.url).resolve("@simplewebauthn/server"));
const { encodeCBOR } = serverRequire("@levischuck/tiny-cbor") as typeof import("@levischuck/tiny-cbor");
type CborValue = Parameters<typeof encodeCBOR>[0];
const encode = (value: CborValue) => new Uint8Array(encodeCBOR(value));

// COSE_Key {1:2 (EC2), 3:-7 (ES256), -1:1 (P-256), -2:x, -3:y}
function coseKey(x: Buffer, y: Buffer) {
  return encode(new Map<number, Uint8Array | number>([
    [1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(x)], [-3, new Uint8Array(y)],
  ]));
}

/**
 * Minimal software authenticator for Worker tests. Produces attestation "none"
 * registrations with UP+UV+AT set, and assertions signed with ES256.
 */
export function softwareAuthenticator(origin: string, rpId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = base64url(randomBytes(32));
  const cose = coseKey(Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url"));
  const rpIdHash = createHash("sha256").update(rpId).digest();
  let counter = 0;

  const registration = (challenge: string): RegistrationResponseJSON => {
    const authData = Buffer.concat([
      rpIdHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16),
      Buffer.from([0x00, 0x20]), Buffer.from(credentialId, "base64url"), Buffer.from(cose),
    ]);
    return {
      id: credentialId, rawId: credentialId, type: "public-key",
      clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: {
        // CBOR map: format "none", an empty statement, and the authenticator data.
        attestationObject: base64url(encode(new Map<string, string | Uint8Array | Map<never, never>>([
          ["fmt", "none"],
          ["attStmt", new Map<never, never>()],
          ["authData", new Uint8Array(authData)],
        ]))),
        clientDataJSON: base64url(Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }))),
        transports: ["internal", "hybrid"],
      },
    };
  };

  const assertion = (challenge: string): AuthenticationResponseJSON => {
    counter += 1;
    const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([counter >>> 24 & 0xff, counter >>> 16 & 0xff, counter >>> 8 & 0xff, counter & 0xff])]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
    const signature = sign(null, Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]), privateKey);
    return {
      id: credentialId, rawId: credentialId, type: "public-key",
      clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: {
        authenticatorData: base64url(authData), clientDataJSON: base64url(clientDataJSON),
        signature: base64url(new Uint8Array(signature)),
      },
    };
  };

  return { credentialId, registration, assertion };
}
