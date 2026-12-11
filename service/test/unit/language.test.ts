import { expect, it } from "vitest";
import { pickPageLanguage } from "../../src/language.ts";

it.each([
  ["en", "fr", "en"],
  ["de", "de-DE, pt;q=0.8", "pt"],
  [null, "en;q=0.5, fr", "fr"],
  [null, "fr;q=0", "es"],
  [null, null, "es"],
])("invoice %s with Accept-Language %s gives %s", (invoiceLanguage, acceptLanguage, expected) => {
  expect(pickPageLanguage({ invoiceLanguage, acceptLanguage })).toBe(expected);
});
