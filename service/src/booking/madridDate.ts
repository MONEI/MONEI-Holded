const madridDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The `YYYY-MM-DD` day in Madrid; a Holded payment date is a day, not a time. */
export function toMadridDate(unixSeconds: number) {
  const parts = Object.fromEntries(
    madridDay.formatToParts(new Date(unixSeconds * 1000)).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}
