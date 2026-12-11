import { expect, it } from "vitest";
import { buildMoneiUserAgent } from "../../src/monei/userAgent.ts";

it("names the connector, its version and the Node version", () => {
  expect(buildMoneiUserAgent({ version: "1.0.0", node: "26.1.0" })).toBe(
    "MONEI/Holded/1.0.0 (Node v26.1.0)",
  );
});
