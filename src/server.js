import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { HoldedClient } from './holded.js';
import { MoneiClient } from './monei.js';
import { toDecimal, toMinor } from './money.js';
import { signLink, verifyHolded, verifyLink, verifyMonei } from './signatures.js';
import { FileStore } from './store.js';

// MONEI pay links expire 7 days after creation by default; refresh a day earlier.
const LINK_TTL_MS = 6 * 24 * 60 * 60 * 1000;
const UNPAYABLE = new Set(['completed', 'cancelled']);

const page = (title, text) =>
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${title}</title><body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center">` +
  `<h1 style="font-size:1.4rem">${title}</h1><p>${text}</p></body></html>`;

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) reject(new Error('Body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createApp({ config, holded, monei, store, log = console }) {
  const payLink = (invoiceId) => `${config.publicUrl}/pay/${invoiceId}?sig=${signLink(invoiceId, config.linkSecret)}`;

  /** Holded -> connector: an invoice was approved. Produce (and remember) its pay link. */
  async function onHoldedWebhook(req, raw) {
    if (!verifyHolded(raw, req.headers['x-holded-webhook-signature'], config.holdedWebhookSecret)) {
      return { status: 401, json: { error: 'invalid signature' } };
    }
    const event = req.headers['x-holded-webhook-event'];
    const eventId = req.headers['x-holded-webhook-id'];
    if (eventId && store.get('events', eventId)) return { status: 200, json: { ok: true, duplicate: true } };

    const doc = JSON.parse(raw);
    let link;
    if (config.triggerEvents.includes(event) && doc.id && !doc.isDraft) {
      link = payLink(doc.id);
      store.put('links', doc.id, { documentNumber: doc.documentNumber ?? null, link, event, at: Date.now() });
      log.info(`[holded] ${event} ${doc.documentNumber ?? doc.id} -> ${link}`);
    }
    if (eventId) store.put('events', eventId, Date.now());
    return { status: 200, json: { ok: true, link } };
  }

  /** Payer opens the link: read the live balance from Holded, create (or reuse) a MONEI payment, redirect. */
  async function onPay(invoiceId, sig) {
    if (!verifyLink(invoiceId, sig, config.linkSecret)) {
      return { status: 404, html: page('Enlace no válido', 'Este enlace de pago no es válido.') };
    }
    const inv = await holded.getInvoice(invoiceId);
    const currency = (inv.currency || 'EUR').toUpperCase();
    const pending = toMinor(inv.payments_pending ?? '0', currency);
    if (inv.draft || UNPAYABLE.has(inv.status) || pending <= 0) {
      return { status: 200, html: page('Nada pendiente', 'Esta factura ya está pagada o no admite pagos.') };
    }

    const prev = store.get('invoices', invoiceId);
    if (prev && prev.amount === pending && prev.currency === currency && Date.now() - prev.createdAt < LINK_TTL_MS) {
      return { status: 302, location: prev.redirectUrl };
    }

    let customer = { name: inv.contact_name || undefined };
    if (inv.contact_id) {
      try {
        const c = await holded.getContact(inv.contact_id);
        customer = { name: c?.name || customer.name, email: c?.email || undefined, phone: c?.phone || c?.mobile || undefined };
      } catch (err) {
        log.warn(`[holded] contact lookup failed: ${err.message}`);
      }
    }

    const number = inv.document_number || invoiceId;
    const attempt = (prev?.attempt ?? 0) + 1;
    const orderId = `${number}${attempt > 1 ? `-${attempt}` : ''}`.replace(/[^A-Za-z0-9_\-./]/g, '-').slice(0, 64);
    const payment = await monei.createPayment({
      amount: pending,
      currency,
      orderId,
      description: `Factura ${number}`,
      customer,
      callbackUrl: `${config.publicUrl}/webhooks/monei`,
      completeUrl: config.completeUrl || `${config.publicUrl}/thanks`,
    });
    const redirectUrl = payment?.nextAction?.redirectUrl;
    if (!payment?.id || !redirectUrl) throw new Error('MONEI did not return a redirect URL');

    store.put('payments', payment.id, { invoiceId, recorded: false });
    store.put('invoices', invoiceId, { paymentId: payment.id, redirectUrl, amount: pending, currency, attempt, createdAt: Date.now() });
    log.info(`[monei] payment ${payment.id} for invoice ${number} (${toDecimal(pending, currency)} ${currency})`);
    return { status: 302, location: redirectUrl };
  }

  /** MONEI -> connector: final payment status. On SUCCEEDED, register the collection in Holded once. */
  async function onMoneiWebhook(req, raw) {
    const ok = verifyMonei(raw, req.headers['monei-signature'], {
      apiKey: config.moneiApiKey,
      signingSecret: config.moneiSigningSecret,
    });
    if (!ok) return { status: 401, json: { error: 'invalid signature' } };

    const p = JSON.parse(raw);
    if (p.status !== 'SUCCEEDED') return { status: 200, json: { ok: true, ignored: p.status } };
    const rec = store.get('payments', p.id);
    if (!rec) return { status: 200, json: { ok: true, ignored: 'unknown payment' } };
    if (rec.recorded) return { status: 200, json: { ok: true, duplicate: true } };

    // Throws on failure -> 500 -> MONEI retries the callback; "recorded" is only set after Holded accepts it.
    await holded.createInvoicePayment(rec.invoiceId, {
      amount: toDecimal(p.amount, p.currency),
      currency: p.currency,
      date: new Date((p.createdAt ?? Date.now() / 1000) * 1000).toISOString().slice(0, 10),
      description: `MONEI ${p.id}${p.paymentMethod?.method ? ` (${p.paymentMethod.method})` : ''}`,
      ...(config.holdedTreasuryId ? { treasury_id: config.holdedTreasuryId } : {}),
    });
    store.put('payments', p.id, { ...rec, recorded: true, recordedAt: Date.now() });
    log.info(`[holded] payment ${p.id} registered on invoice ${rec.invoiceId}`);
    return { status: 200, json: { ok: true } };
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    let out;
    try {
      const pay = url.pathname.match(/^\/pay\/([A-Za-z0-9]+)$/);
      if (req.method === 'POST' && url.pathname === '/webhooks/holded') out = await onHoldedWebhook(req, await readBody(req));
      else if (req.method === 'POST' && url.pathname === '/webhooks/monei') out = await onMoneiWebhook(req, await readBody(req));
      else if (req.method === 'GET' && pay) out = await onPay(pay[1], url.searchParams.get('sig'));
      else if (req.method === 'GET' && url.pathname === '/thanks') out = { status: 200, html: page('Gracias', 'Hemos recibido tu pago.') };
      else if (req.method === 'GET' && url.pathname === '/health') out = { status: 200, json: { ok: true } };
      else out = { status: 404, json: { error: 'not found' } };
    } catch (err) {
      log.error(err);
      out = { status: 500, json: { error: 'internal error' } };
    }
    if (out.location) res.writeHead(out.status, { Location: out.location }).end();
    else if (out.html) res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8' }).end(out.html);
    else res.writeHead(out.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(out.json));
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = createApp({
    config,
    holded: new HoldedClient({ apiKey: config.holdedApiKey }),
    monei: new MoneiClient({ apiKey: config.moneiApiKey }),
    store: new FileStore(config.storeFile),
  });
  createServer(app).listen(config.port, () => console.info(`MONEI x Holded connector listening on :${config.port}`));
}
