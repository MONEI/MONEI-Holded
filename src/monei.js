const BASE = 'https://api.monei.com/v1';

export class MoneiClient {
  constructor({ apiKey, fetchImpl = fetch, baseUrl = BASE }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl;
  }

  /** POST /v1/payments -> { id, status, nextAction: { redirectUrl } } */
  async createPayment(payment) {
    const res = await this.fetch(`${this.baseUrl}/payments`, {
      method: 'POST',
      headers: {
        Authorization: this.apiKey,
        'Content-Type': 'application/json',
        'User-Agent': 'MONEI/Holded/0.1.0',
      },
      body: JSON.stringify(payment),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`MONEI POST /payments -> ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  }
}
