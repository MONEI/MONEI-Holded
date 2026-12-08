import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { toDecimal, toMinor } from '../src/money.js';
import { createApp } from '../src/server.js';
import { signLink, verifyHolded, verifyMonei } from '../src/signatures.js';
import { FileStore } from '../src/store.js';

const hmac = (s, p) => createHmac('sha256', s).update(p).digest('hex');
const quiet = { info() {}, warn() {}, error() {} };

test('money conversion', () => {
  assert.equal(toMinor('121.00', 'EUR'), 12100);
  assert.equal(toMinor('19.99', 'EUR'), 1999);
  assert.equal(toMinor('500', 'JPY'), 500);
  assert.equal(toDecimal(1999, 'EUR'), '19.99');
  assert.equal(toDecimal(500, 'JPY'), '500');
  assert.throws(() => toMinor('abc', 'EUR'));
});

test('signatures', () => {
  const body = '{"id":"1"}';
  assert.ok(verifyHolded(body, `sha256=${hmac('whsec_h', body)}`, 'whsec_h'));
  assert.ok(!verifyHolded(body + ' ', `sha256=${hmac('whsec_h', body)}`, 'whsec_h'));
  const v1 = hmac('pk_test_x', `123.${body}`);
  const v2 = hmac('whsec_m', `123.${body}`);
  assert.ok(verifyMonei(body, `t=123,v1=${v1}`, { apiKey: 'pk_test_x' }));
  assert.ok(verifyMonei(body, `t=123,v1=${v1},v2=deadbeef,v2=${v2}`, { apiKey: 'pk_test_x', signingSecret: 'whsec_m' }));
  // with a signing secret there is no fallback to v1
  assert.ok(!verifyMonei(body, `t=123,v1=${v1}`, { apiKey: 'pk_test_x', signingSecret: 'whsec_m' }));
});

test('invoice approved -> pay link -> MONEI payment -> Holded payment (idempotent)', async () => {
  const config = {
    publicUrl: 'https://c.test', holdedWebhookSecret: 'whsec_h', triggerEvents: ['invoice.approve'],
    moneiApiKey: 'pk_test_x', linkSecret: 'link', holdedTreasuryId: 'tr_1',
  };
  const invoiceId = '5f1a2b3c4d5e6f7a8b9c0d1e';
  const calls = { monei: [], holdedPayments: [] };
  const holded = {
    getInvoice: async () => ({ id: invoiceId, document_number: 'F26/0042', currency: 'eur', payments_pending: '121.00', status: 'pending', draft: false, contact_id: 'c1', contact_name: 'ACME' }),
    getContact: async () => ({ name: 'ACME SL', email: 'pagos@acme.test' }),
    createInvoicePayment: async (id, body) => { calls.holdedPayments.push({ id, body }); },
  };
  const monei = { createPayment: async (b) => { calls.monei.push(b); return { id: 'pay_1', status: 'PENDING', nextAction: { redirectUrl: 'https://secure.monei.com/pay_1' } }; } };
  const server = createServer(createApp({ config, holded, monei, store: new FileStore(null), log: quiet }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  try {
    // 1. Holded webhook
    const hBody = JSON.stringify({ id: invoiceId, documentNumber: 'F26/0042', isDraft: false });
    const hHeaders = { 'x-holded-webhook-event': 'invoice.approve', 'x-holded-webhook-id': 'evt_1', 'x-holded-webhook-signature': `sha256=${hmac('whsec_h', hBody)}` };
    let r = await fetch(`${base}/webhooks/holded`, { method: 'POST', headers: hHeaders, body: hBody });
    const { link } = await r.json();
    assert.equal(link, `https://c.test/pay/${invoiceId}?sig=${signLink(invoiceId, 'link')}`);
    r = await fetch(`${base}/webhooks/holded`, { method: 'POST', headers: { ...hHeaders, 'x-holded-webhook-signature': 'sha256=bad' }, body: hBody });
    assert.equal(r.status, 401);

    // 2. Payer opens the link (twice: second time reuses the MONEI payment)
    const path = link.replace('https://c.test', base);
    for (let i = 0; i < 2; i++) {
      r = await fetch(path, { redirect: 'manual' });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), 'https://secure.monei.com/pay_1');
    }
    assert.equal(calls.monei.length, 1);
    assert.deepEqual(
      { amount: calls.monei[0].amount, currency: calls.monei[0].currency, orderId: calls.monei[0].orderId, email: calls.monei[0].customer.email, cb: calls.monei[0].callbackUrl },
      { amount: 12100, currency: 'EUR', orderId: 'F26/0042', email: 'pagos@acme.test', cb: 'https://c.test/webhooks/monei' },
    );
    r = await fetch(`${base}/pay/${invoiceId}?sig=nope`, { redirect: 'manual' });
    assert.equal(r.status, 404);

    // 3. MONEI callback (twice: Holded payment is registered once)
    const mBody = JSON.stringify({ id: 'pay_1', status: 'SUCCEEDED', amount: 12100, currency: 'EUR', createdAt: 1796731200, paymentMethod: { method: 'bizum' } });
    const mHeaders = { 'MONEI-Signature': `t=1796731200,v1=${hmac('pk_test_x', `1796731200.${mBody}`)}` };
    for (let i = 0; i < 2; i++) {
      r = await fetch(`${base}/webhooks/monei`, { method: 'POST', headers: mHeaders, body: mBody });
      assert.equal(r.status, 200);
    }
    assert.equal(calls.holdedPayments.length, 1);
    assert.deepEqual(calls.holdedPayments[0], {
      id: invoiceId,
      body: { amount: '121.00', currency: 'EUR', date: '2026-12-08', description: 'MONEI pay_1 (bizum)', treasury_id: 'tr_1' },
    });
    r = await fetch(`${base}/webhooks/monei`, { method: 'POST', headers: { 'MONEI-Signature': 't=1,v1=bad' }, body: mBody });
    assert.equal(r.status, 401);
  } finally {
    server.close();
  }
});
