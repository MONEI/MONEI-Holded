import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, ScheduledEvent } from "aws-lambda";
import { createTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { createAppContext } from "../handlers/context.ts";
import { runSweep } from "../handlers/sweep.ts";
import { logUnhandledRequest } from "../log.ts";
import { createRouter } from "./router.ts";

const env = readEnv();
const table = createTable(env);
const router = createRouter({ env, table });
const origin = new URL(env.PUBLIC_BASE_URL).origin;

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const { method } = event.requestContext.http;
    const headers = new Headers();
    for (const [name, value] of Object.entries(event.headers)) {
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    if (event.cookies?.length) {
      headers.set("cookie", event.cookies.join("; "));
    }
    const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
    const body =
      event.isBase64Encoded && event.body !== undefined ? Buffer.from(event.body, "base64") : event.body;
    const response = await router(new Request(`${origin}${event.rawPath}${query}`, { method, headers, body }));
    const responseHeaders = Object.fromEntries(response.headers);
    // API Gateway v2 sends each `cookies` entry as its own Set-Cookie; a joined header merges them.
    delete responseHeaders["set-cookie"];

    return {
      statusCode: response.status,
      headers: responseHeaders,
      cookies: response.headers.getSetCookie(),
      body: await response.text(),
    };
  } catch (error) {
    logUnhandledRequest(event.rawPath, error);
    return { statusCode: 500, body: "Internal server error" };
  }
}

// The schedule function never serves a request, so it builds its own context.
const sweepContext = createAppContext(env, table);

export async function sweep(_event: ScheduledEvent) {
  await runSweep(sweepContext);
}
