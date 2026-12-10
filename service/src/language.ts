const pageLanguages = ["es", "ca", "en", "fr", "pt"] as const;

export type PageLanguage = (typeof pageLanguages)[number];

function isPageLanguage(value: string | null | undefined): value is PageLanguage {
  return pageLanguages.includes(value as PageLanguage);
}

function parseAcceptLanguage(header: string) {
  return header
    .split(",")
    .map((entry) => {
      const [tag = "", ...params] = entry.trim().split(";");
      const q = params.map((param) => /^\s*q=([\d.]+)\s*$/.exec(param)?.[1]).find(Boolean);
      return { language: tag.trim().split("-")[0].toLowerCase(), quality: q ? Number(q) : 1 };
    })
    .filter(({ quality }) => quality > 0)
    .sort((a, b) => b.quality - a.quality);
}

/**
 * The invoice language when it is supported, else the best supported `Accept-Language` choice,
 * else `es`. The invoice language comes from a Holded read, never from a webhook (Holded sends
 * the account default there).
 */
export function pickPageLanguage({
  invoiceLanguage,
  acceptLanguage,
}: {
  invoiceLanguage?: string | null;
  acceptLanguage?: string | null;
}): PageLanguage {
  if (isPageLanguage(invoiceLanguage)) return invoiceLanguage;
  const accepted = parseAcceptLanguage(acceptLanguage ?? "").find((choice) =>
    isPageLanguage(choice.language),
  );
  return (accepted?.language as PageLanguage | undefined) ?? "es";
}
