import nock from "nock";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { verifyMoneiKey } from "../../src/monei/credentials.ts";

const api = "https://api.monei.com";

beforeEach(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

it.each([
  ["pk_test_fixture", false, "test"],
  ["pk_live_fixture", true, "live"],
])("reads the account and mode of %s", async (key, livemode, mode) => {
  nock(api).get("/v1/allowed-payment-methods").reply(200, { accountId: "acct-key", livemode, paymentMethods: [] });

  await expect(verifyMoneiKey(key, new Deadline(15_000))).resolves.toEqual({ accountId: "acct-key", mode });
});

it("refuses a key that is not a pk_ key without asking MONEI", async () => {
  const allowed = nock(api).get("/v1/allowed-payment-methods").reply(200, { accountId: "acct-key", livemode: false });

  await expect(verifyMoneiKey("mk_test_fixture", new Deadline(15_000))).resolves.toEqual({
    error: "Use a MONEI API key that starts with pk_test_ or pk_live_.",
  });
  expect(allowed.isDone()).toBe(false);
});
