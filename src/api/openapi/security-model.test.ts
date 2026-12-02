import publishedApi from "../../../docs/api/openapi.json";
import cloudflareApi from "../../../docs/api/cloudflare.openapi.json";
import { z } from "zod";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { listHttpOperations } from "../operations";
import { buildOpenApiDocument } from "./document";
import { mergeBetterAuthOpenApi } from "./auth";
import { buildCloudflareSchema } from "./cloudflare";
import { createHttpFixture } from "../../test-utils/http";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import {
  SECURITY_MODEL_OPERATIONS,
  securityModelOperation,
} from "./security-model";

const AUTH = "/api/v1/auth";

function builtDocument() {
  const base = buildOpenApiDocument(listHttpOperations(createApp())) as Record<string, any>;
  return base;
}

function operation(document: Record<string, any>, method: string, path: string) {
  const entry = document.paths[path]?.[method.toLowerCase()];
  expect(entry, `${method} ${path}`).toBeDefined();
  return entry;
}

function collectCodes(schema: any): string[] {
  if (!schema) return [];
  if (schema.anyOf || schema.oneOf || schema.allOf) {
    return [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]
      .flatMap((branch: any) => collectCodes(branch));
  }
  const code = schema.properties?.code;
  if (code?.enum) return code.enum;
  if (code?.const) return [code.const];
  return [];
}

describe("central account security contract", () => {
  it("publishes the optional initial password and its policy failures for administrative creation", () => {
    const entry = operation(publishedApi, "POST", AUTH + "/admin/create-user");
    const body = entry.requestBody.content["application/json"].schema;
    expect(body.required).toEqual(expect.arrayContaining(["email", "name"]));
    expect(body.required).not.toContain("password");
    expect(body.properties.password).toMatchObject({ writeOnly: true, minLength: 15 });
    const codes = (status: string) => collectCodes(entry.responses[status].content["application/json"].schema);
    expect(codes("400")).toContain("PASSWORD_COMPROMISED");
    expect(codes("503")).toContain("PASSWORD_CHECK_UNAVAILABLE");
    expect(entry.security).toEqual([{ cookieAuth: [] }]);
  });

  it.each([false, true])("published authentication options match the WebAuthn response (scoped=%s)", async scoped => {
    const options = await generateAuthenticationOptions({
      rpID: "example.test", userVerification: "required",
      ...(scoped ? { allowCredentials: [{ id: "fixture" }] } : {}),
    });
    const response = JSON.parse(JSON.stringify(options));
    const schema = publishedApi.components.schemas.AuthPasskeyAuthenticationOptions;
    for (const key of schema.required) expect(response).toHaveProperty(key);
    for (const key of Object.keys(response)) expect(schema.properties).toHaveProperty(key);
    expect(schema.required).not.toContain("allowCredentials");
  });

  it("covers every specification endpoint and only documented operations", () => {
    const document = builtDocument();
    const runtime = listHttpOperations(createApp())
      .filter(({ path }) => path.startsWith(`${AUTH}/`))
      .map(({ method, path }) => `${method} ${path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`);
    for (const contract of SECURITY_MODEL_OPERATIONS) {
      const key = `${contract.method} ${contract.path}`;
      if (!runtime.includes(key)) continue;
      const entry = operation(document, contract.method, contract.path);
      expect(entry.summary, contract.path).toBe(contract.summary);
      expect(entry["x-auth-gate"], contract.path).toBe(contract.auth);
      expect(entry.responses["200"].content["application/json"].schema, contract.path)
        .toEqual(contract.success);
      if (contract.request) {
        expect(entry.requestBody.content["application/json"].schema, contract.path)
        .toEqual(contract.request);
      } else {
        expect(entry.requestBody, contract.path).toBeUndefined();
      }
    }
    for (const key of runtime) {
      const pathname = key.slice(key.indexOf(" ") + 1);
      expect(Object.keys(document.paths[pathname] ?? {}), key).not.toEqual([]);
    }
    // Every new business endpoint from the specification's table is covered.
    for (const [method, suffix] of [
      ["POST", "/entry"], ["POST", "/registration/requests"], ["GET", "/flows/{flowId}"],
      ["POST", "/flows/{flowId}/resend"], ["POST", "/flows/{flowId}/complete-login"],
      ["POST", "/email-proofs/preview"], ["POST", "/email-proofs/confirm"],
      ["POST", "/password-reset/open"], ["POST", "/passkey-recovery/requests"],
      ["POST", "/passkey-recovery/authorize"], ["GET", "/security/overview"],
      ["GET", "/security/events"], ["DELETE", "/security/password"],
      ["POST", "/security/email-changes"], ["POST", "/security/email-changes/{flowId}/commit"],
    ] as const) {
      expect(securityModelOperation(method, AUTH + suffix), `${method} ${suffix}`).toBeDefined();
    }
  });

  it.each([["published", publishedApi], ["Cloudflare", cloudflareApi]] as const)(
    "requires recovery codes and their owner together in the %s login contract", (_, document) => {
      const response = operation(document, "POST", AUTH + "/flows/{flowId}/complete-login").responses["200"];
      const validator = z.fromJSONSchema(response.content["application/json"].schema);
      const base = { status: true, next: "session" };
      const codes = { backupCodes: ["example"] };
      const owner = { recoveryCodeOwnerId: "account" };
      for (const extra of [{}, { ...codes, ...owner }]) {
        expect(validator.safeParse({ data: { ...base, ...extra } }).success).toBe(true);
      }
      for (const partial of [codes, owner]) {
        expect(validator.safeParse({ data: { ...base, ...partial } }).success).toBe(false);
      }
    },
  );

  it("keeps passwords, recovery codes, TOTP secrets and tokens write-only", () => {
    const document = builtDocument();
    const passwordInputs = [
      ["POST", "/sign-up/email", "password"],
      ["POST", "/sign-in/email", "password"],
      ["POST", "/reset-password", "newPassword"],
      ["POST", "/change-password", "newPassword"],
      ["POST", "/change-password", "currentPassword"],
      ["POST", "/security/passkey/change-password", "newPassword"],
      ["POST", "/security/challenge", "password"],
      ["POST", "/two-factor/enable", "password"],
      ["POST", "/two-factor/disable", "password"],
      ["POST", "/two-factor/generate-backup-codes", "password"],
      ["POST", "/security/passkey/two-factor/generate-backup-codes", "password"],
    ] as const;
    for (const [method, suffix, field] of passwordInputs) {
      const schema = operation(document, method, AUTH + suffix)
        .requestBody.content["application/json"].schema;
      expect(schema.properties[field], `${method} ${suffix} ${field}`).toMatchObject({ writeOnly: true });
    }
    const codeInputs = [
      ["POST", "/two-factor/verify-totp", "code"],
      ["POST", "/two-factor/verify-backup-code", "code"],
      ["POST", "/security/complete", "code"],
    ] as const;
    for (const [method, suffix, field] of codeInputs) {
      const schema = operation(document, method, AUTH + suffix)
        .requestBody.content["application/json"].schema;
      expect(schema.properties[field], `${method} ${suffix} ${field}`).toMatchObject({ writeOnly: true });
    }
    // Raw recovery codes only ever appear in success bodies as write-only arrays.
    const deliveries = [
      ["POST", "/sign-in/email"],
      ["POST", "/two-factor/verify-backup-code"],
      ["POST", "/passkey/verify-registration"],
      ["POST", "/two-factor/verify-totp"],
      ["POST", "/two-factor/generate-backup-codes"],
      ["POST", "/security/passkey/two-factor/generate-backup-codes"],
      ["POST", "/passkey/verify-authentication"],
      ["POST", "/flows/{flowId}/complete-login"],
    ] as const;
    for (const [method, suffix] of deliveries) {
      const schema = operation(document, method, AUTH + suffix).responses["200"].content["application/json"].schema;
      const body = schema.properties?.data ?? schema;
      const issued = (body.anyOf ?? [body]).filter((branch: typeof body) =>
        branch.properties.backupCodes || branch.properties.recoveryCodeOwnerId);
      expect(issued.length, suffix).toBeGreaterThan(0);
      for (const branch of issued) {
        expect(branch.required, suffix).toEqual(expect.arrayContaining(["backupCodes", "recoveryCodeOwnerId"]));
        expect(branch.properties.backupCodes).toMatchObject({ type: "array", writeOnly: true });
      }
    }
    // The TOTP enrollment secret is write-only, and the overview never carries it.
    expect(operation(document, "POST", AUTH + "/two-factor/enable")
      .responses["200"].content["application/json"].schema.properties.totpURI)
      .toMatchObject({ writeOnly: true });
    expect(JSON.stringify(operation(document, "GET", AUTH + "/security/overview")
      .responses["200"])).not.toMatch(/totpURI|secret|backupCodes|token/);
  });

  it.each([["published", publishedApi], ["Cloudflare", cloudflareApi]] as const)(
    "publishes the regeneration response for both routes in the %s contract", (_name, document) => {
      const suffix = "/two-factor/generate-backup-codes";
      const primary = operation(document, "POST", AUTH + suffix);
      const alias = operation(document, "POST", AUTH + "/security/passkey" + suffix);
      expect(primary.responses["200"].content["application/json"].schema.required)
        .toEqual(expect.arrayContaining(["status", "backupCodes", "recoveryCodeOwnerId"]));
      expect(alias.responses["200"]).toEqual(primary.responses["200"]);
      expect(alias["x-auth-gate"]).toBe("session+sudo");
      expect(alias.security).toEqual(primary.security);
    },
  );

  it("exposes management references consistently in the device list and revoke contract", () => {
    const doc = builtDocument();
    const list = operation(doc, "GET", AUTH + "/list-sessions").responses["200"].content["application/json"].schema.items;
    expect(list.required).toContain("id");
    expect(list.required).toContain("current");
    expect(list.properties).not.toHaveProperty("token");
    const revoke = operation(doc, "POST", AUTH + "/revoke-session").requestBody.content["application/json"].schema;
    expect(revoke.required).toEqual(["sessionId"]);
    expect(revoke.additionalProperties).toBe(false);
  });

  it("documents cursors for security events and stable policy errors", () => {
    const document = builtDocument();
    const flow = operation(document, "GET", AUTH + "/flows/{flowId}")
      .responses["200"].content["application/json"].schema.properties.data.properties;
    expect(flow.email).toEqual({ type: "string", format: "email" });
    expect(flow.emailSent).toEqual({ type: "boolean" });
    expect(flow.targetEmail).toEqual({ type: "string", format: "email" });
    const resetOpen = operation(document, "POST", AUTH + "/password-reset/open")
      .responses["200"].content["application/json"].schema;
    expect(resetOpen.required).toEqual(["status", "requestId", "expiresAt"]);
    expect(operation(document, "POST", AUTH + "/reset-password").parameters)
      .toContainEqual(expect.objectContaining({ name: "x-auth-reset-request", in: "header" }));
    const events = operation(document, "GET", AUTH + "/security/events");
    expect(events.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "cursor", in: "query" }),
      expect.objectContaining({ name: "limit", in: "query", schema: expect.objectContaining({ maximum: 100 }) }),
    ]));
    const success = events.responses["200"].content["application/json"].schema;
    expect(success.required).toEqual(["data", "nextCursor"]);
    expect(success.properties.nextCursor.type).toEqual(["string", "null"]);
    expect(success.properties.data.items.additionalProperties).toBe(false);

    expect(collectCodes(events.responses["403"].content["application/problem+json"].schema))
      .toContain("SUDO_REQUIRED");
    expect(collectCodes(events.responses["401"].content["application/problem+json"].schema))
      .toContain("UNAUTHORIZED");
    const removePassword = operation(document, "DELETE", AUTH + "/security/password");
    expect(removePassword.responses["200"].content["application/json"].schema)
      .toMatchObject({ properties: { data: { required: ["status"] } } });
    expect(collectCodes(removePassword.responses["409"].content["application/problem+json"].schema))
      .toEqual(["PASSWORD_REMOVAL_FORBIDDEN"]);
  });

  it("keeps Better Auth error format and Turnstile variants on native endpoints", async () => {
    const fixture = createHttpFixture();
    try {
      const app = createApp();
      const response = await app.request("/api/v1/openapi.json", {}, fixture.env);
      expect(response.status).toBe(200);
      const document = await response.json() as Record<string, any>;

      const signUp = operation(document, "POST", AUTH + "/sign-up/email");
      expect(signUp.parameters).toContainEqual(expect.objectContaining({
        name: TURNSTILE_TOKEN_HEADER, in: "header", required: true,
      }));
      const forbidden = collectCodes(signUp.responses["403"].content["application/json"].schema);
      expect(forbidden).toEqual(expect.arrayContaining([
        "ORIGINAL_BROWSER_REQUIRED", "TURNSTILE_REQUIRED", "TURNSTILE_FAILED",
      ]));
      expect(collectCodes(signUp.responses["503"].content["application/json"].schema))
        .toEqual(expect.arrayContaining(["PASSWORD_CHECK_UNAVAILABLE", "TURNSTILE_UNAVAILABLE"]));
      // Native Better Auth operations retain their existing wire format.
      expect(signUp.responses["403"].content).not.toHaveProperty("application/problem+json");

      const resend = operation(document, "POST", AUTH + "/flows/{flowId}/resend");
      expect(resend.parameters).toContainEqual(expect.objectContaining({ name: TURNSTILE_TOKEN_HEADER }));
      expect(resend.responses["403"].content).not.toHaveProperty("application/json");
      expect(collectCodes(resend.responses["403"].content["application/problem+json"].schema))
        .toEqual(expect.arrayContaining(["ORIGINAL_BROWSER_REQUIRED", "TURNSTILE_REQUIRED", "TURNSTILE_FAILED"]));

      const confirm = operation(document, "POST", AUTH + "/email-proofs/confirm");
      expect(confirm.responses["200"].content["application/json"].schema.properties.data.properties.stage.enum)
        .toEqual(["awaiting_new_email", "ready_to_commit", "email_verified"]);
      const commit = operation(document, "POST", AUTH + "/security/email-changes/{flowId}/commit");
      expect(collectCodes(commit.responses["409"].content["application/problem+json"].schema))
        .toEqual(expect.arrayContaining(["EMAIL_PROOF_REQUIRED", "AUTH_STATE_CHANGED"]));

      const flowErrors = operation(document, "GET", AUTH + "/flows/{flowId}").responses;
      for (const [status, response] of Object.entries(flowErrors)) {
        if (["200", "404"].includes(status)) continue;
        expect(Object.keys(response.content), status).toEqual(["application/problem+json"]);
      }
      const cloudflare = buildCloudflareSchema(document) as Record<string, any>;
      const projected = cloudflare.paths[AUTH + "/change-password"].post
        .requestBody.content["application/json"].schema;
      expect(projected.properties.newPassword).toMatchObject({ writeOnly: true });
      expect(projected.properties.currentPassword).toMatchObject({ writeOnly: true });
      expect(cloudflare.paths[AUTH + "/security/events"].get.parameters)
        .toEqual(expect.arrayContaining([expect.objectContaining({ name: "limit" })]));
      expect(cloudflare.paths[AUTH + "/registration/requests"].post.parameters).toContainEqual(expect.objectContaining({ name: TURNSTILE_TOKEN_HEADER }));
      const projectedFlow = cloudflare.paths[AUTH + "/flows/{flowId}"].get;
      expect(projectedFlow.responses["403"].content).toHaveProperty("application/problem+json");
      expect(projectedFlow.responses["403"].content).not.toHaveProperty("application/json");
    } finally {
      await fixture.close();
    }
  });

  it("merges the contract over Better Auth's generated custom endpoints", () => {
    const base = builtDocument();
    const authDocument = {
      components: { schemas: {} },
      paths: {
        "/security/overview": {
          get: {
            responses: { "200": { description: "generated", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const merged = mergeBetterAuthOpenApi(base, authDocument as any) as Record<string, any>;
    const overview = merged.paths[AUTH + "/security/overview"].get;
    expect(overview.responses["200"].content["application/json"].schema.properties.data.required)
      .toContain("allowedActions");
    expect(overview["x-auth-gate"]).toBe("session+sudo");
    expect(overview.security).toEqual([{ cookieAuth: [] }]);
    expect(overview.operationId).toBe("get_api_v1_auth_security_overview");
  });
});
