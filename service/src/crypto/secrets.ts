import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { Env } from "../env.ts";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const algorithm = "aes-256-gcm";
/** A base64url-encoded 32-byte key. */
export const encryptionKeyPattern = /^[A-Za-z0-9_-]{43}$/;

// Keep one provider for the life of the app so it can share a single runtime SSM read.
export function createSecrets(env: Env) {
  const ssm = env.STAGE === "local" ? undefined : new SSMClient({ region: env.AWS_REGION });
  let key: Promise<Buffer> | undefined;

  async function loadKey() {
    const encoded = ssm
      ? (
          await ssm.send(
            new GetParameterCommand({
              Name: `/holded-monei/${env.STAGE}/encryption-key`,
              WithDecryption: true,
            }),
          )
        ).Parameter?.Value
      : env.ENCRYPTION_KEY;

    if (!encoded || !encryptionKeyPattern.test(encoded)) {
      throw new Error("Invalid encryption key configuration");
    }
    return Buffer.from(encoded, "base64url");
  }

  function getKey() {
    key ??= loadKey().catch((error: unknown) => {
      key = undefined;
      throw error;
    });
    return key;
  }

  return {
    // Pay links never expire, so the info string and the empty salt must never change.
    async deriveKey(purpose: "link" | "session"): Promise<Buffer> {
      return Buffer.from(hkdfSync("sha256", await getKey(), "", `holded-monei/${purpose}`, 32));
    },
    async encrypt(plaintext: string): Promise<string> {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(algorithm, await getKey(), iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const sealed = Buffer.concat([ciphertext, cipher.getAuthTag()]);
      return `v1.${iv.toString("base64url")}.${sealed.toString("base64url")}`;
    },
    async decrypt(value: string): Promise<string> {
      const [version, ivPart, sealedPart, extra] = value.split(".");
      if (version !== "v1" || !ivPart || !sealedPart || extra !== undefined) {
        throw new Error("Invalid encrypted secret");
      }

      const iv = Buffer.from(ivPart, "base64url");
      const sealed = Buffer.from(sealedPart, "base64url");
      if (
        iv.length !== IV_BYTES ||
        sealed.length < TAG_BYTES ||
        iv.toString("base64url") !== ivPart ||
        sealed.toString("base64url") !== sealedPart
      ) {
        throw new Error("Invalid encrypted secret");
      }

      const decipher = createDecipheriv(algorithm, await getKey(), iv, {
        authTagLength: TAG_BYTES,
      });
      decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
      return Buffer.concat([
        decipher.update(sealed.subarray(0, -TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
