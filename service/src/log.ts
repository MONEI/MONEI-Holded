const safeErrorNames = new Set(["AbortError", "TimeoutError"]);

// Error messages can echo keys or buyer details, so only a known error name is logged.
function describeError(error: unknown) {
  return { name: error instanceof Error && safeErrorNames.has(error.name) ? error.name : "Error" };
}

export function log(
  level: "debug" | "info" | "warning" | "error" | "critical",
  event: string,
  ids: Record<string, string | undefined>,
  error?: unknown,
) {
  const entry = JSON.stringify({
    level,
    event,
    ...ids,
    error: error === undefined ? undefined : describeError(error),
  });
  if (level === "debug") console.debug(entry);
  else if (level === "info") console.info(entry);
  else console.error(entry);
}

export function logUnhandledRequest(path: string | undefined, error: unknown) {
  const isMoneyRequest = /\/api\/(?:callbacks\/monei\/|pay\/)/.test(path?.split("?", 1)[0] ?? "");
  log(isMoneyRequest ? "critical" : "error", "request_failed", {}, error);
}
