import { z } from "zod";
import { encryptionKeyPattern } from "./crypto/secrets.ts";

const httpUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.search && !url.hash;
}, "Expected an HTTP URL without credentials, a query string, or a fragment");

const schema = z
  .object({
    STAGE: z.string().regex(/^[a-z0-9-]+$/),
    PUBLIC_BASE_URL: httpUrl.transform((value) => value.replace(/\/+$/, "")),
    MONEI_CONNECT_URL: httpUrl.default("https://oauth.monei.com"),
    AWS_REGION: z.string().min(1),
    DYNAMODB_ENDPOINT: httpUrl.optional(),
    ENCRYPTION_KEY: z.string().optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOLDED_API_URL: httpUrl.transform((value) => value.replace(/\/+$/, "")).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.STAGE === "local") {
      if (!env.ENCRYPTION_KEY || !encryptionKeyPattern.test(env.ENCRYPTION_KEY)) {
        ctx.addIssue({
          code: "custom",
          path: ["ENCRYPTION_KEY"],
          message: "STAGE=local requires a base64url-encoded 32-byte encryption key",
        });
      }
      return;
    }

    for (const key of ["ENCRYPTION_KEY", "HOLDED_API_URL"] as const) {
      if (env[key] !== undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: "Only allowed with STAGE=local" });
      }
    }
    const publicUrl = URL.parse(env.PUBLIC_BASE_URL);
    if (publicUrl?.protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "HTTPS is required" });
    }
    // serverless.yml falls back to a `.invalid` placeholder; the daily webhook check would move
    // every merchant's Holded webhook there, so the app refuses to start instead.
    if (publicUrl?.hostname.endsWith(".invalid")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "Set the public HTTPS origin of the app" });
    }
  })
  // The default is applied after the check, so an explicit production override is still refused.
  .transform((env) => ({ ...env, HOLDED_API_URL: env.HOLDED_API_URL ?? "https://api.holded.com" }));

export type Env = z.output<typeof schema>;

/** The path of `PUBLIC_BASE_URL` with no trailing slash; empty for an origin. */
export function readBasePath(publicBaseUrl: string) {
  return new URL(publicBaseUrl).pathname.replace(/\/$/, "");
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return schema.parse(source);
}
