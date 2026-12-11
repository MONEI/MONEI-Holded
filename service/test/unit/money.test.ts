import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatHoldedAmount, parseHoldedAmount } from "../../src/money.ts";

function readPendingAmount(fixture: string): string {
  const url = new URL(`../fixtures/holded/${fixture}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")).body.payments_pending;
}

describe("parseHoldedAmount", () => {
  it.each([
    ["121.00", 12100],
    ["1.5", 150],
    ["121", 12100],
    ["-21.00", -2100],
  ])("reads %s as %i cents", (value, cents) => {
    expect(parseHoldedAmount(value)).toBe(cents);
  });

  // A comma account without the dot headers sends "1234,56"; reading it as 1234 would under-charge.
  it.each(["1234,56", "1,234.56", "1.005"])("refuses %s", (value) => {
    expect(() => parseHoldedAmount(value)).toThrow(RangeError);
  });

  it("reads the pending amounts of real Holded invoices", () => {
    expect(parseHoldedAmount(readPendingAmount("invoice-draft-dot.json"))).toBe(123456);
    expect(parseHoldedAmount(readPendingAmount("invoice-overpaid.json"))).toBe(-50000);
  });
});

describe("formatHoldedAmount", () => {
  it("writes cents as a dot decimal with two digits", () => {
    expect(formatHoldedAmount(12100)).toBe("121.00");
    expect(formatHoldedAmount(5)).toBe("0.05");
  });

  it("refuses a negative amount, so a booking never records a refund as a payment", () => {
    expect(() => formatHoldedAmount(-100)).toThrow(RangeError);
  });

  it("refuses a fractional cent amount instead of rounding it", () => {
    expect(() => formatHoldedAmount(1.5)).toThrow(RangeError);
  });
});
