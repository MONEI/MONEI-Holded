import { expect, it } from "vitest";
import { readMoneiKeyMode } from "../../src/monei/credentials.ts";

it.each([
  ["pk_test_fixture", "test"],
  ["pk_live_fixture", "live"],
  ["mk_live_fixture", undefined],
])("reads the mode of %s as %s", (key, mode) => {
  expect(readMoneiKeyMode(key)).toBe(mode);
});
