// Card payments. Reads one PaymentIntent created by the office for one invoice.
// One PaymentIntent per invoice: once it succeeds it cannot be charged again.
// PAY_MODE: unset or anything else = OFF. "test" needs test keys, "live" needs live keys.
const crypto = require('crypto');

const VERSION = '2026-03-25.preview'; // https://docs.stripe.com/payments/cards/surcharge
const RATE = 29, FIXED = 30;          // 2.9% + $0.30, in thousandths and cents
const NO_CREDIT = "Debit and prepaid cards aren't accepted for online payments. You can pay by Zelle or check at no additional cost.";
const OFF = 'Online card payment is not available right now. You can pay by Zelle or check at no additional cost.';
const OPEN = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

class Refuse extends Error { constructor(m, code) { super(m); this.code = code || 402; } }

function surcharge(base, max) {
  if (!Number.isSafeInteger(base) || base <= 0 || !Number.isSafeInteger(max) || max < 0) throw new Refuse(NO_CREDIT);
  return Math.min(Math.floor(base * 3 / 100), max, Math.floor((base * RATE + FIXED * 1000) / (1000 - RATE)));
}
const isCredit = (pm) => !!pm && pm.type === 'card' && !!pm.card && pm.card.funding === 'credit';

function config(env) {
  const mode = env.PAY_MODE, sk = (env.STRIPE_PAY_SECRET || '').trim(), pk = (env.STRIPE_PAY_PUBLIC || '').trim();
  if (mode !== 'test' && mode !== 'live') throw new Refuse(OFF, 503);
  if (!new RegExp('^(sk|rk)_' + mode + '_').test(sk) || !pk.startsWith('pk_' + mode + '_')) throw new Refuse(OFF, 503);
  return { mode, sk, pk };
}

async function stripe(c, method, path, data, idem) {
  const headers = { Authorization: 'Bearer ' + c.sk, 'Stripe-Version': VERSION };
  if (data) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (method === 'POST') headers['Idempotency-Key'] = idem || crypto.randomUUID();
  for (let i = 0; ; i++) {
    let r, j;
    try {
      r = await fetch('https://api.stripe.com/v1/' + path, {
        method, headers, body: data ? new URLSearchParams(data).toString() : undefined, signal: AbortSignal.timeout(15000) });
      j = await r.json();
    } catch (e) {
      if (i === 2) throw new Refuse('Connection problem. Please try again.', 503);
      await new Promise((ok) => setTimeout(ok, 700 * (i + 1)));
      continue;
    }
    if (!r.ok) {
      const e = j.error || {};
      // Only card messages are written for the customer; the rest may describe our setup.
      console.error('stripe', r.status, e.type, e.code, e.param);
      throw new Refuse(e.type === 'card_error' && e.message ? e.message : "We couldn't process this request. Please try again or call us.");
    }
    if (j.livemode !== (c.mode === 'live')) throw new Refuse(OFF, 503);
    return j;
  }
}

async function load(c, d) {
  const bad = () => new Refuse('This payment link is not valid. Please call us at (941) 704-3464.', 404);
  if (!/^pi_[A-Za-z0-9]{10,60}$/.test(d.i || '') || !/^[a-f0-9]{32}$/.test(d.k || '')) throw bad();
  let pi;
  try { pi = await stripe(c, 'GET', 'payment_intents/' + d.i); } catch (e) { throw e.code === 402 ? bad() : e; }
  const m = pi.metadata || {}, a = Buffer.from(m.link_token || ''), b = Buffer.from(d.k);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw bad();
  const base = Number(m.base_cents);
  if (!Number.isSafeInteger(base) || base <= 0 || pi.currency !== 'usd') throw bad();
  return { pi, base, ref: m.presiado_invoice_id || '' };
}

function mustBeOpen(pi) {
  if (pi.status === 'succeeded') throw new Refuse('This invoice is already paid. Thank you.', 409);
  if (!OPEN.includes(pi.status)) throw new Refuse('This payment link is closed. Please call us at (941) 704-3464.', 409);
}

// The same payment may also have a bank transfer (ACH) link. If that one is under way, never charge the card.
async function bank(c, pi) {
  const id = (pi.metadata || {}).ach_pi;
  if (!id || !OPEN.includes(pi.status)) return '';
  const st = (await stripe(c, 'GET', 'payment_intents/' + id)).status;
  return st === 'succeeded' ? 'paid' : st === 'processing' || st === 'requires_capture' ? 'processing' : '';
}
async function notByBank(c, pi) {
  if (await bank(c, pi)) throw new Refuse('A bank transfer for this payment is already in progress. There is nothing else to do.', 409);
}

async function info(c, d) {
  const f = await load(c, d);
  const state = await bank(c, f.pi) || (f.pi.status === 'succeeded' ? 'paid' : f.pi.status === 'processing' ? 'processing' : OPEN.includes(f.pi.status) ? 'open' : 'closed');
  return { ref: f.ref, base: f.base, state, mode: c.mode, pk: c.pk };
}

async function quote(c, d) {
  const f = await load(c, d);
  mustBeOpen(f.pi);
  await notByBank(c, f.pi);
  if (!/^pm_[A-Za-z0-9_]{5,60}$/.test(d.pm || '')) throw new Refuse('Please check your card details.');
  // Amount goes back to the invoice amount on every try, also after a declined card.
  const pi = await stripe(c, 'POST', 'payment_intents/' + f.pi.id, {
    amount: f.base, payment_method: d.pm, 'amount_details[surcharge][amount]': '',
    'amount_details[surcharge][enforce_validation]': 'enabled' });
  if (!isCredit(await stripe(c, 'GET', 'payment_methods/' + pi.payment_method))) throw new Refuse(NO_CREDIT);
  const s = (pi.amount_details || {}).surcharge || {};
  if (s.status !== 'available') throw new Refuse(NO_CREDIT);
  const fee = surcharge(f.base, s.maximum_amount);
  return { pm: pi.payment_method, base: f.base, fee, total: f.base + fee };
}

async function pay(c, d) {
  const { pi, base } = await load(c, d);
  mustBeOpen(pi);
  await notByBank(c, pi);
  if (pi.status !== 'requires_confirmation' || pi.payment_method !== d.pm) throw new Refuse('Please review the total again.');
  if (!isCredit(await stripe(c, 'GET', 'payment_methods/' + pi.payment_method))) throw new Refuse(NO_CREDIT);
  const fee = surcharge(base, ((pi.amount_details || {}).surcharge || {}).maximum_amount);
  if (base + fee !== d.total) throw new Refuse('The total changed. Please review it again.');
  const r = await stripe(c, 'POST', 'payment_intents/' + pi.id + '/confirm', {
    amount_to_confirm: base + fee, 'amount_details[surcharge][amount]': fee,
    'amount_details[surcharge][enforce_validation]': 'enabled',
    return_url: 'https://presiadohomegroup.com/pay' }, 'pay-' + pi.id + '-' + pi.payment_method + '-' + (base + fee));
  return { status: r.status, client_secret: r.status === 'requires_action' ? r.client_secret : undefined };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') throw new Refuse('Not found.', 404);
    const c = config(process.env);
    let d = req.body;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    const op = d && { info, quote, pay }[String(d.op)];
    if (!op) throw new Refuse('Bad request.', 400);
    res.status(200).json(await op(c, d));
  } catch (e) {
    if (!(e instanceof Refuse)) console.error('pay', e && e.name);
    res.status(e instanceof Refuse ? e.code : 500).json({ error: e instanceof Refuse ? e.message : 'Something went wrong. Please try again or call us.' });
  }
};
module.exports.surcharge = surcharge;
module.exports.isCredit = isCredit;
module.exports.config = config;
