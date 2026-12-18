/*
 * worker.js - Layerloom Pro server, for Cloudflare Workers (free plan).
 *
 * Nobody has to send keys: the plugin asks this server for a Paystack checkout
 * tied to the user's Figma account, Paystack tells this server when they pay
 * (and every time a subscription renews), and the plugin asks it whether the
 * user is Pro.
 *
 *   POST /checkout   { user, email, offer }  ->  { url }   Paystack checkout link
 *   POST /paystack   Paystack webhook (signed)
 *   GET  /status?user=ID                     ->  { pro, offer, until }
 *   GET  /done                               thank-you page after paying
 *
 * Settings (Cloudflare -> Worker -> Settings -> Variables), see server/README.md:
 *   PAYSTACK_SECRET  secret  your Paystack secret key (sk_test_... or sk_live_...)
 *   OFFERS           text    JSON, for example
 *     {"monthly":{"plan":"PLN_xxx","days":31},
 *      "lifetime":{"amount":4000000}}
 *     monthly/yearly use a Paystack plan code; lifetime uses an amount in kobo (₦40,000 = 4000000).
 *   PRO              KV namespace binding
 */

const GRACE_DAYS = 4; // renewals can land a little late
const DAY = 86400000;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });
const validUser = (u) => typeof u === 'string' && /^[\w:-]{1,64}$/.test(u);

function offers(env) {
  try { return JSON.parse(env.OFFERS || '{}'); } catch (e) { return {}; }
}

async function paystack(env, path, body) {
  const r = await fetch('https://api.paystack.co' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + env.PAYSTACK_SECRET, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.status) throw new Error(out.message || 'Paystack error ' + r.status);
  return out.data;
}

async function hmac512(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Record a successful payment against a Figma user. Safe to call twice for one payment. */
async function paid(env, user, offerId, offer, data) {
  const now = Date.parse(data.paid_at || data.paidAt || '') || Date.now();
  const old = JSON.parse((await env.PRO.get('user:' + user)) || 'null');
  if (data.customer && data.customer.customer_code) await env.PRO.put('customer:' + data.customer.customer_code, user);
  if (old && (old.until === null || (data.reference && (old.refs || []).includes(data.reference)))) return; // lifetime already, or seen
  let until = null; // lifetime
  if (offer.days) {
    const from = old && old.until > now ? old.until - GRACE_DAYS * DAY : now; // early renewal stacks on top
    until = from + (offer.days + GRACE_DAYS) * DAY;
  }
  const refs = ((old && old.refs) || []).concat(data.reference ? [data.reference] : []).slice(-24);
  await env.PRO.put('user:' + user, JSON.stringify({ offer: offerId, until, email: data.customer && data.customer.email, refs, updated: Date.now() }));
}

async function webhook(request, env) {
  const body = await request.text();
  if (!same(await hmac512(env.PAYSTACK_SECRET, body), request.headers.get('x-paystack-signature') || '')) return new Response('bad signature', { status: 401 });
  let event; try { event = JSON.parse(body); } catch (e) { return new Response('bad body', { status: 400 }); }
  if (event.event !== 'charge.success') return new Response('ok');
  const data = event.data || {}, all = offers(env);
  if (data.status && data.status !== 'success') return new Response('ok');

  // Which Figma user: from the checkout we made, or (for renewals) from the customer.
  const meta = typeof data.metadata === 'string' ? JSON.parse(data.metadata || '{}') : data.metadata || {};
  let user = meta.figma_user, offerId = meta.offer;
  if (!user && data.customer && data.customer.customer_code) user = await env.PRO.get('customer:' + data.customer.customer_code);
  const planCode = data.plan && (data.plan.plan_code || data.plan);
  if (!offerId && planCode) offerId = Object.keys(all).find((k) => all[k].plan === planCode);
  if (!validUser(user || '') || !all[offerId]) return new Response('ok'); // not a Layerloom payment

  // Amount check, so a tampered checkout can't buy lifetime for ₦1.
  const want = all[offerId].amount;
  if (want && data.amount < want) return new Response('ok');
  await paid(env, user, offerId, all[offerId], data);
  return new Response('ok');
}

async function checkout(request, env, origin) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const offer = offers(env)[b.offer];
  if (!validUser(b.user) || !offer) return json({ error: 'Unknown plan' }, 400);
  if (typeof b.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email) || b.email.length > 200) return json({ error: 'Enter a valid email address' }, 400);
  const tx = { email: b.email, callback_url: origin + '/done', metadata: { figma_user: b.user, offer: b.offer } };
  if (offer.plan) { tx.plan = offer.plan; tx.amount = offer.amount || 100; } // Paystack uses the plan's own amount
  else tx.amount = offer.amount;
  try {
    const d = await paystack(env, '/transaction/initialize', tx);
    return json({ url: d.authorization_url });
  } catch (e) {
    return json({ error: 'Payment could not start: ' + e.message }, 502);
  }
}

async function status(url, env) {
  const user = url.searchParams.get('user');
  if (!validUser(user || '')) return json({ error: 'Bad user' }, 400);
  const rec = JSON.parse((await env.PRO.get('user:' + user)) || 'null');
  const pro = !!rec && (rec.until === null || rec.until > Date.now());
  return json({ pro, offer: rec && rec.offer, until: rec ? rec.until : undefined });
}

const DONE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Layerloom Pro</title>
<body style="font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center;color:#111">
<div><h1 style="font-size:24px">Thank you!</h1><p>Your payment went through. Go back to Figma: Layerloom switches to Pro in a few seconds.</p>
<p style="color:#666;font-size:14px">You can close this tab.</p></div>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method === 'POST' && url.pathname === '/paystack') return webhook(request, env);
    if (request.method === 'POST' && url.pathname === '/checkout') return checkout(request, env, url.origin);
    if (request.method === 'GET' && url.pathname === '/status') return status(url, env);
    if (request.method === 'GET' && url.pathname === '/done') return new Response(DONE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    return new Response('Layerloom Pro server', { status: 404 });
  }
};
