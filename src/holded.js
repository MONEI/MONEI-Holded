const BASE = 'https://api.holded.com';

export class HoldedClient {
  constructor({ apiKey, fetchImpl = fetch, baseUrl = BASE }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl;
  }

  async request(method, path, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Holded ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  /** GET /api/v2/invoices/{invoiceId} (snake_case: document_number, payments_pending, draft, status...) */
  getInvoice(id) {
    return this.request('GET', `/api/v2/invoices/${encodeURIComponent(id)}`);
  }

  /** GET /api/v2/contacts/{contactId} */
  getContact(id) {
    return this.request('GET', `/api/v2/contacts/${encodeURIComponent(id)}`);
  }

  /** POST /api/v2/invoices/{invoiceId}/payments  { amount: "100.00", currency, treasury_id, date, description } */
  createInvoicePayment(id, payment) {
    return this.request('POST', `/api/v2/invoices/${encodeURIComponent(id)}/payments`, payment);
  }
}
