import { z } from "zod";
import type { createSecrets } from "./crypto/secrets.ts";
import { readSignedValue, signValue } from "./crypto/signedValue.ts";

export type PayTarget = { connectionId: string; invoiceId: string };

const payTarget = z.object({ connectionId: z.string().min(1), invoiceId: z.string().min(1) });

export function buildPayUrl(publicBaseUrl: string, token: string) {
  return `${publicBaseUrl}/api/pay/${token}`;
}

// Pay tokens never expire: the amount is read live, and the merchant may send a link weeks later.
export function createPayLinks(secrets: ReturnType<typeof createSecrets>) {
  return {
    async createPayToken({ connectionId, invoiceId }: PayTarget): Promise<string> {
      return signValue(await secrets.deriveKey("link"), { connectionId, invoiceId });
    },
    async readPayToken(token: string): Promise<PayTarget | undefined> {
      const parsed = payTarget.safeParse(readSignedValue(await secrets.deriveKey("link"), token));
      return parsed.success ? parsed.data : undefined;
    },
  };
}
