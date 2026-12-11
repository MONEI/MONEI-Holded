const apiUrl = "https://api.holded.com/api/v2";
let callCount = 0;

export class HoldedApiError extends Error {
  readonly status: number;

  constructor(status: number, method: string, path: string) {
    super(`Holded answered ${status} to ${method} ${path}`);
    this.status = status;
  }
}

/** Calls the dedicated e2e Holded account. Errors never carry the key or the response body. */
export async function callHolded<T>(
  method: string,
  path: string,
  { body, allowedStatuses = [] }: { body?: unknown; allowedStatuses?: number[] } = {},
): Promise<{ status: number; data: T }> {
  const key = process.env.HOLDED_E2E_API_KEY;
  if (!key) throw new Error("HOLDED_E2E_API_KEY is required in e2e/.env");

  callCount += 1;
  let response: Response;
  try {
    response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": "MONEI/Holded/e2e",
        "X-Number-Format": "dot",
        "X-Decimals": "2",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(`Holded did not answer ${method} ${path}`);
  }
  const text = await response.text();
  if (!response.ok && !allowedStatuses.includes(response.status)) {
    throw new HoldedApiError(response.status, method, path);
  }
  return { status: response.status, data: (text ? JSON.parse(text) : undefined) as T };
}

/** Holded counts every answered call against the shared monthly quota. */
export function readHoldedCallCount() {
  return callCount;
}
