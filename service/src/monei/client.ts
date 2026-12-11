import { type CreatePaymentRequest, Monei } from "@monei-js/node-sdk";
import { z } from "zod";
import type { Deadline } from "../deadline.ts";
import { MoneiAuthError, readMoneiHttpStatus } from "./errors.ts";
import { buildMoneiUserAgent } from "./userAgent.ts";

const allowedMethods = z.object({ accountId: z.string().min(1), livemode: z.boolean() });

async function callMonei<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const status = readMoneiHttpStatus(error);
    if (status === 401 || status === 403) throw new MoneiAuthError(status, error);
    throw error;
  }
}

// One client per request, so its calls share the request's deadline.
export function createMoneiClient(key: string, deadline: Deadline) {
  const monei = new Monei(key, { userAgent: buildMoneiUserAgent(), maxRedirects: 0 });
  const transforms = monei.client.defaults.transformResponse ?? [];
  monei.client.defaults.transformResponse = [
    ...[transforms].flat(),
    (body: unknown, _headers, status) => {
      // The SDK builds ApiException from the body alone, so retain the HTTP status there.
      if (status && status >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
        return { ...body, statusCode: status };
      }
      return body;
    },
  ];
  monei.client.interceptors.request.use((request) => {
    const signal = deadline.createSignal();
    request.signal =
      request.signal instanceof AbortSignal ? AbortSignal.any([request.signal, signal]) : signal;
    return request;
  });

  return {
    createPayment: (request: CreatePaymentRequest) => callMonei(() => monei.payments.create(request)),
    getPayment: (paymentId: string) => callMonei(() => monei.payments.get(paymentId)),
    // MONEI deletes an unfinished payment 6 months after its creation (checkouts table TTL), so a
    // stored current payment can answer 404: then the invoice has no current payment.
    async findPayment(paymentId: string) {
      try {
        return await callMonei(() => monei.payments.get(paymentId));
      } catch (error) {
        if (readMoneiHttpStatus(error) === 404) return undefined;
        throw error;
      }
    },
    // A 4xx means MONEI would not cancel it now (the buyer is confirming, or it is already final).
    // A 429 says nothing about the payment, so it throws like a 5xx.
    async cancelPayment(paymentId: string): Promise<{ canceled: true } | { refused: number }> {
      try {
        await callMonei(() => monei.payments.cancel(paymentId));
        return { canceled: true };
      } catch (error) {
        const status = error instanceof MoneiAuthError ? undefined : readMoneiHttpStatus(error);
        if (status !== undefined && status >= 400 && status < 500 && status !== 429) return { refused: status };
        throw error;
      }
    },
    getAllowed: async () =>
      allowedMethods.parse(await callMonei(() => monei.paymentMethods.getAllowed())),
  };
}

export type MoneiClient = ReturnType<typeof createMoneiClient>;
