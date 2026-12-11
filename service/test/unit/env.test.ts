import { describe, expect, it } from "vitest";
import { readEnv } from "../../src/env.ts";

const prod = { STAGE: "prod", AWS_REGION: "eu-west-1", PUBLIC_BASE_URL: "https://holded.monei.com/" };

describe("readEnv", () => {
  it("refuses STAGE=local without an encryption key, so local data is never stored unencrypted", () => {
    expect(() =>
      readEnv({ STAGE: "local", AWS_REGION: "eu-west-1", PUBLIC_BASE_URL: "http://app.holded.test:3000" }),
    ).toThrow(
      expect.objectContaining({
        issues: [
          {
            code: "custom",
            path: ["ENCRYPTION_KEY"],
            message: "STAGE=local requires a base64url-encoded 32-byte encryption key",
          },
        ],
      }),
    );
  });

  it("refuses the serverless.yml placeholder origin, so a deploy without PUBLIC_BASE_URL cannot move webhooks to it", () => {
    expect(() => readEnv({ ...prod, PUBLIC_BASE_URL: "https://holded.example.invalid" })).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: ["PUBLIC_BASE_URL"], message: "Set the public HTTPS origin of the app" }],
      }),
    );
  });

  it("refuses HOLDED_API_URL outside local, so production cannot send Holded keys to another host", () => {
    expect(() => readEnv({ ...prod, HOLDED_API_URL: "https://holded.attacker.test" })).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: ["HOLDED_API_URL"], message: "Only allowed with STAGE=local" }],
      }),
    );
  });

  it("parses a production env with the public Holded API and Connect broker", () => {
    expect(readEnv(prod)).toEqual({
      STAGE: "prod",
      AWS_REGION: "eu-west-1",
      PUBLIC_BASE_URL: "https://holded.monei.com",
      MONEI_CONNECT_URL: "https://oauth.monei.com",
      HOLDED_API_URL: "https://api.holded.com",
      PORT: 3000,
    });
  });
});
