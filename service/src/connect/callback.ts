import { z } from "zod";
import { type AppContext, createRequestDeadline } from "../handlers/context.ts";
import { log } from "../log.ts";
import { renderConnectPage } from "./page.ts";
import {
  completeConnect,
  type ConnectOutcome,
  connectState,
  getNonceCookieName,
  hashConnectValue,
  readConnectFailure,
} from "./service.ts";

const authorizationCode = z.string().min(1).max(2048);

/** The broker's redirect back. Authenticated by the state and this browser's nonce cookie. */
export async function receiveConnectCallback(request: Request, ctx: AppContext) {
  const deadline = createRequestDeadline();
  const publicBaseUrl = ctx.env.PUBLIC_BASE_URL;
  const render = ({ state, status, messages }: ConnectOutcome) =>
    renderConnectPage({ state, status, messages, publicBaseUrl });

  const params = new URL(request.url).searchParams;
  const state = connectState.safeParse(params.get("state")).data;
  if (!state) return render({ state: "refused", status: 400, messages: ["This Connect link is invalid."] });

  const cookie = getNonceCookieName(state);
  const nonce = request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookie}=`))
    ?.slice(cookie.length + 1);
  if (!nonce || !connectState.safeParse(nonce).success) {
    return render({
      state: "refused",
      status: 403,
      messages: ["Return to the browser that started Connect with MONEI and start again."],
    });
  }

  const attempt = await ctx.connectStates.consume(state, hashConnectValue(nonce));
  if (!attempt) {
    return render({
      state: "refused",
      status: 403,
      messages: ["This Connect link is expired, already used, or belongs to another browser."],
    });
  }

  let outcome: ConnectOutcome;
  const code = authorizationCode.safeParse(params.get("code")).data;
  if (params.has("error")) {
    const isDenied = params.get("error") === "access_denied";
    outcome = {
      state: "failed",
      status: 400,
      messages: [isDenied ? "Access was denied. Start Connect again to retry." : "MONEI could not authorize this connection. Start Connect again."],
    };
  } else if (!code) {
    outcome = { state: "refused", status: 400, messages: ["The authorization code is missing. Start Connect again."] };
  } else {
    try {
      outcome = await completeConnect(ctx, { attempt, code, deadline });
    } catch (error) {
      const failure = readConnectFailure(error);
      if (failure.isUnexpected) log("error", "connect_callback_failed", { connectionId: attempt.connectionId }, error);
      outcome = failure;
    }
  }

  const response = render(outcome);
  response.headers.append("set-cookie", `${cookie}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  if (outcome.connectionId) {
    response.headers.append("set-cookie", await ctx.sessions.createSessionCookie(outcome.connectionId));
  }
  return response;
}
