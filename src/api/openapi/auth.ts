import { betterAuth } from "better-auth";
import { openAPI } from "better-auth/plugins";
import { createAuth } from "../../auth";
import type { Env } from "../../types";
import { policyForOperation, securityForPolicy } from "../auth-policy";
import { TURNSTILE_ACTIONS, TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import {
  SECURITY_MODEL_SCHEMAS,
  securityModelExtensions,
  securityModelProblemSchema,
  securityModelOperation,
} from "./security-model";

function collectErrorCodes(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const branch = schema as { anyOf?: unknown[]; allOf?: unknown[]; properties?: { code?: { const?: string; enum?: string[] } } };
  if (branch.anyOf) return branch.anyOf.flatMap(collectErrorCodes);
  if (branch.allOf) return branch.allOf.flatMap(collectErrorCodes);
  const code = branch.properties?.code;
  return code?.enum ?? (code?.const ? [code.const] : []);
}

export async function getBetterAuthOpenApi(env: Env, request: Request) {
  const configured = createAuth(env, request);
  const schemaAuth = betterAuth({
    ...configured.options,
    plugins: [
      ...(configured.options.plugins ?? []),
      openAPI({ disableDefaultReference: true }),
    ],
  });
  return schemaAuth.api.generateOpenAPISchema();
}

function rewriteRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rewriteRefs);
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  if (source.nullable === true) {
    if (typeof source.type === "string") output.type = [source.type, "null"];
    else if (Array.isArray(source.type) && !source.type.includes("null")) output.type = [...source.type, "null"];
  }
  for (const [key, entry] of Object.entries(source)) {
    if (key === "nullable") continue;
    if (key === "type" && typeof entry === "string" && entry.endsWith("[]")) {
      output.type = "array";
      output.items = { type: entry.slice(0, -2) };
      continue;
    }
    if (key === "type" && entry === "json") {
      output.type = "object";
      output.additionalProperties = true;
      continue;
    }
    if (key === "type" && output.type !== undefined) continue;
    if (key === "$ref" && typeof entry === "string" && entry.startsWith("#/components/schemas/")) {
      output[key] = entry.replace("#/components/schemas/", "#/components/schemas/Auth");
    } else if (key === "security" && Array.isArray(entry)) {
      output[key] = entry.map((requirement) => {
        if (!requirement || typeof requirement !== "object") return requirement;
        const mapped: Record<string, unknown> = {};
        for (const [scheme, scopes] of Object.entries(requirement as Record<string, unknown>)) {
          mapped[scheme === "apiKeyCookie" ? "cookieAuth" : scheme] = scopes;
        }
        return mapped;
      });
    } else output[key] = rewriteRefs(entry);
  }
  return output;
}

function addPathParameters(path: string, item: Record<string, any>) {
  const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  for (const operation of Object.values(item)) {
    if (!operation || typeof operation !== "object") continue;
    const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
    for (const name of names) {
      if (!parameters.some((parameter: any) => parameter?.in === "path" && parameter?.name === name)) {
        parameters.push({ name, in: "path", required: true, schema: { type: "string" } });
      }
    }
    operation.parameters = parameters;
  }
}

function addTurnstileContract(path: string, item: Record<string, any>) {
  const template = path.replace(/\{(\w+)\}/g, ":$1");
  const action = TURNSTILE_ACTIONS[template as keyof typeof TURNSTILE_ACTIONS];
  if (!action || !item.post) return;
  const parameters = Array.isArray(item.post.parameters) ? item.post.parameters : [];
  if (!parameters.some((parameter: any) => parameter?.in === "header" && parameter?.name === TURNSTILE_TOKEN_HEADER)) {
    parameters.push({
      name: TURNSTILE_TOKEN_HEADER,
      in: "header",
      required: true,
      description: "Cloudflare Turnstile token for this action",
      schema: { type: "string", minLength: 1, maxLength: 2048 },
    });
    item.post.parameters = parameters;
  }
  item.post.responses ??= {};
  const turnstileForbiddenSchema = {
    type: "object",
    required: ["code", "message"],
    properties: {
      code: { enum: ["TURNSTILE_REQUIRED", "TURNSTILE_FAILED"] },
      message: { type: "string" },
    },
  };
  const existingForbidden = item.post.responses["403"];
  if (existingForbidden) {
    existingForbidden.description = `${existingForbidden.description ?? "Forbidden"}; alternatively, Turnstile verification is missing or invalid.`;
    const jsonContent = existingForbidden.content?.["application/json"];
    if (jsonContent) {
      jsonContent.schema = {
        anyOf: [jsonContent.schema ?? { type: "object" }, turnstileForbiddenSchema],
      };
    } else {
      existingForbidden.content = {
        ...existingForbidden.content,
        "application/json": { schema: turnstileForbiddenSchema },
      };
    }
  } else {
    item.post.responses["403"] = {
      description: "Turnstile verification is missing or invalid",
      content: {
        "application/json": {
          schema: turnstileForbiddenSchema,
        },
      },
    };
  }
  item.post.responses["503"] = {
    description: "Turnstile verification is unavailable",
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: { const: "TURNSTILE_UNAVAILABLE" },
            message: { type: "string" },
          },
        },
      },
    },
  };
}

function pruneSchemas(document: Record<string, any>) {
  const schemas = document.components.schemas as Record<string, unknown>;
  const used = new Set<string>();
  const scan = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(scan);
    if (!value || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "$ref" && typeof entry === "string" && entry.startsWith("#/components/schemas/")) {
        used.add(entry.slice("#/components/schemas/".length));
      } else scan(entry);
    }
  };
  scan(document.paths);
  let size = -1;
  while (size !== used.size) {
    size = used.size;
    for (const name of [...used]) scan(schemas[name]);
  }
  for (const name of Object.keys(schemas)) if (!used.has(name)) delete schemas[name];
}

export function mergeBetterAuthOpenApi(
  base: Record<string, any>,
  authDocument: Record<string, any>
) {
  const document = structuredClone(base);
  Object.assign(document.components.schemas, structuredClone(SECURITY_MODEL_SCHEMAS));
  for (const [name, schema] of Object.entries(authDocument.components?.schemas ?? {})) {
    document.components.schemas[`Auth${name}`] = rewriteRefs(schema);
  }
  // The base document already carries the specification contract for custom
  // plugin endpoints. Better Auth's generated entry would replace it below, so
  // carry the contract over the merged operation instead of losing it.
  for (const [suffix, pathItem] of Object.entries(authDocument.paths ?? {})) {
    const rewritten = rewriteRefs(pathItem) as Record<string, any>;
    const canonicalPath = `/api/v1/auth${suffix}`;
    const baseItem = document.paths[canonicalPath] as Record<string, any> | undefined;
    if (suffix === "/get-session") delete rewritten.post;
    if (suffix === "/passkey/generate-authenticate-options" && rewritten.get) {
      rewritten.get.parameters = [...(rewritten.get.parameters ?? []), {
        name: "email", in: "query", required: false, schema: { type: "string", format: "email" },
      }];
    }
    addPathParameters(suffix, rewritten);
    addTurnstileContract(suffix, rewritten);
    if (suffix === "/sign-in/email") {
      const responses = rewritten.post.responses;
      responses["403"].description += " A correct password that requires an email reset returns PASSWORD_RESET_REQUIRED.";
      const unavailable = responses["503"];
      unavailable.description = "Turnstile or password safety check unavailable";
      unavailable.content["application/json"].schema.properties.code = { enum: ["TURNSTILE_UNAVAILABLE", "PASSWORD_CHECK_UNAVAILABLE"] };
      responses["429"] = {
        description: "Password submission limit reached. Wait before submitting another password.",
        headers: { "Retry-After": { schema: { type: "integer", minimum: 1 } } },
        content: { "application/json": { schema: { type: "object", properties: {
          code: { type: "string" }, message: { type: "string" }, retryAfter: { type: "integer" },
        } } } },
      };
    }
    for (const [method, operation] of Object.entries(rewritten)) {
      if (!operation || typeof operation !== "object") continue;
      const contract = securityModelOperation(method.toUpperCase(), canonicalPath);
      const baseOperation = baseItem?.[method] as Record<string, any> | undefined;
      if (contract && baseOperation) {
        const merged: Record<string, any> = { ...operation };
        // Keep Better Auth's security replacement and Turnstile parameters;
        // take request, success, errors, summary and extensions from the contract.
        // Union by (name, in): the base carries contract query parameters and
        // path parameters; Better Auth carries the Turnstile header and any
        // plugin-declared parameters. Neither side may silently drop the other.
        const parameterKeys = new Set((baseOperation.parameters ?? []).map((parameter: any) =>
          `${parameter.in}:${parameter.name}`));
        merged.parameters = [
          ...(baseOperation.parameters ?? []),
          ...(operation.parameters ?? []).filter((parameter: any) => {
            const key = `${parameter.in}:${parameter.name}`;
            if (parameterKeys.has(key)) return false;
            parameterKeys.add(key);
            return true;
          }),
        ];
        merged.summary = contract.summary;
        merged.operationId = baseOperation.operationId;
        if (contract.request) {
          merged.requestBody = { required: true, content: { "application/json": { schema: structuredClone(contract.request) } } };
        } else delete merged.requestBody;
        merged.responses = {
          ...operation.responses,
          ...structuredClone(baseOperation.responses),
        };
        if (!contract.native) {
          for (const [status, generated] of Object.entries(operation.responses ?? {}) as Array<[string, any]>) {
            if (baseOperation.responses?.[status] || Number(status) < 400) continue;
            const schema = generated?.content?.["application/json"]?.schema;
            merged.responses[status] = {
              ...generated,
              description: "Request or policy error",
              content: { "application/problem+json": { schema: securityModelProblemSchema(
                collectErrorCodes(schema).length ? collectErrorCodes(schema) : ["INTERNAL_ERROR"]
              ) } },
            };
          }
        }
        // addTurnstileContract (runtime) always writes native Better Auth JSON.
        // Union it with the base by code on native routes. New business routes
        // take the complete Problem Details response from the base contract.
        for (const status of ["403", "503"]) {
          const native = operation.responses?.[status];
          const contractResponse = baseOperation.responses?.[status];
          if (!native || !contractResponse) continue;
          if (!contract.native) {
            const codes = collectErrorCodes(native.content?.["application/json"]?.schema);
            merged.responses[status] = {
              ...contractResponse,
              description: `${contractResponse.description}; ${native.description}`,
            };
            if (codes.length) {
              merged.responses[status].content["application/problem+json"].schema =
                securityModelProblemSchema([
                  ...collectErrorCodes(contractResponse.content?.["application/problem+json"]?.schema),
                  ...codes,
                ]);
            }
            continue;
          }
          const nativeSchema = native.content?.["application/json"]?.schema;
          const contractSchema = contractResponse.content?.["application/json"]?.schema;
          if (!nativeSchema || !contractSchema) continue;
          const seen = new Set<string>();
          const branches = [...(contractSchema.anyOf ?? [contractSchema]), ...(nativeSchema.anyOf ?? [nativeSchema])]
            .filter((branch: any) => {
              // Native Better Auth errors may omit `code` entirely; keep those.
              const codes = branch.properties?.code?.enum ?? [branch.properties?.code?.const].filter(Boolean);
              const key = codes.length ? `code:${JSON.stringify(codes)}` : JSON.stringify(branch);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          merged.responses[status] = {
            ...contractResponse,
            description: `${contractResponse.description}; ${native.description}`,
            content: {
              ...contractResponse.content,
              "application/json": { schema: branches.length === 1 ? branches[0] : { anyOf: branches } },
            },
          };
        }
        Object.assign(merged, securityModelExtensions(contract));
        rewritten[method] = merged;
      }
      (operation as Record<string, unknown>).operationId = `auth_${method}_${suffix}`
        .replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "");
      (rewritten[method] as Record<string, unknown>).summary ??= `${method.toUpperCase()} auth ${suffix}`;
      const policyPath = `/api/v1/auth${suffix}`.replace(/\{([^}]+)\}/g, ":$1");
      const policy = policyForOperation({ method: method.toUpperCase(), path: policyPath });
      if (!policy) throw new Error(`Missing auth policy for ${method.toUpperCase()} ${suffix}`);
      (rewritten[method] as Record<string, unknown>).security = securityForPolicy(policy);
    }
    if (suffix === "/error" && rewritten.get) {
      rewritten.get.responses = {
        "302": {
          description: "Redirect to the safe application error page",
          headers: { Location: { schema: { type: "string", const: "/auth/error" } } },
        },
      };
    }
    if (suffix === "/get-session" && rewritten.get) {
      rewritten.get.security = [];
      const schema = rewritten.get.responses?.["200"]?.content?.["application/json"]?.schema;
      if (schema?.properties) {
        schema.properties.caps = { type: "object", additionalProperties: { type: "object", additionalProperties: true } };
        if (Array.isArray(schema.required) && !schema.required.includes("caps")) schema.required.push("caps");
      }
    }
    if (suffix === "/passkey/list-user-passkeys" && rewritten.get) {
      // @better-auth/passkey 1.7.7 lists updatedAt as required, but neither
      // its model nor the returned adapter records contain that field.
      const items = rewritten.get.responses?.["200"]?.content?.["application/json"]?.schema?.items;
      if (Array.isArray(items?.required)) {
        items.required = items.required.filter((field: string) => field !== "updatedAt");
      }
    }
    if (suffix === "/sign-up/email" && rewritten.post) {
      rewritten.post.security = [];
    }
    if (["/oauth2/token", "/oauth2/introspect", "/oauth2/revoke"].includes(suffix) &&
        rewritten.post?.requestBody?.content?.["application/json"]) {
      rewritten.post.requestBody.content = {
        "application/x-www-form-urlencoded":
          rewritten.post.requestBody.content["application/json"],
      };
    }
    const canonicalRuntime = document.paths[canonicalPath] as Record<string, any> | undefined;
    if (canonicalRuntime) {
      const canonical: Record<string, any> = {};
      for (const [method, runtimeOperation] of Object.entries(canonicalRuntime)) {
        const generated = rewritten[method];
        if (!generated || typeof generated !== "object") {
          canonical[method] = runtimeOperation;
          continue;
        }
        canonical[method] = {
          ...generated,
          operationId: runtimeOperation.operationId,
          summary: generated.summary ?? runtimeOperation.summary,
        };
      }
      document.paths[canonicalPath] = canonical;
    }

  }
  pruneSchemas(document);
  return document;
}
