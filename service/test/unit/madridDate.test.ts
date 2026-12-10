import { expect, it } from "vitest";
import { toMadridDate } from "../../src/booking/madridDate.ts";

// A payment late in the UTC evening is already the next day in Madrid, in winter (UTC+1) and
// in summer (UTC+2); a UTC date would book it a day early.
it.each([
  ["winter, 2026-12-10T23:30:00Z", 1796945400, "2026-12-11"],
  ["summer, 2026-07-10T22:30:00Z", 1783722600, "2026-07-11"],
])("gives the Madrid day in %s", (_case, unixSeconds, expected) => {
  expect(toMadridDate(unixSeconds)).toBe(expected);
});
