const MAX_CALL_MS = 8_000;
const RESPONSE_RESERVE_MS = 1_000;

export class Deadline {
  private readonly endsAt: number;

  constructor(budgetMs = 15_000) {
    this.endsAt = performance.now() + budgetMs;
  }

  get remainingMs() {
    return Math.max(0, this.endsAt - performance.now());
  }

  createSignal(): AbortSignal {
    const timeoutMs = Math.floor(Math.min(MAX_CALL_MS, this.remainingMs - RESPONSE_RESERVE_MS));
    if (timeoutMs <= 0) {
      return AbortSignal.abort(new DOMException("Request deadline exceeded", "TimeoutError"));
    }
    return AbortSignal.timeout(timeoutMs);
  }
}
