// Checks server/worker.js with a fake KV store and a fake Paystack.  Run: node test/server.mjs
import crypto from 'node:crypto';
const { default: worker } = await import(new URL("../server/worker.js", import.meta.url));
const kv = new Map();
const env = { PAYSTACK_SECRET: 'sk_test_x', OFFERS: JSON.stringify({ monthly: { plan: 'PLN_m', days: 31 }, lifetime: { amount: 4000000 } }),
  PRO: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
let sent;
globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/abc' } })); };
const call = (m, path, body, headers = {}) => worker.fetch(new Request('https://pro.example.workers.dev' + path, { method: m, body: body && (typeof body === 'string' ? body : JSON.stringify(body)), headers }), env);
const hook = (ev, secret = env.PAYSTACK_SECRET) => { const b = JSON.stringify(ev); return call('POST', '/paystack', b, { 'x-paystack-signature': crypto.createHmac('sha512', secret).update(b).digest('hex') }); };
const st = async (u) => (await call('GET', '/status?user=' + u)).json();
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };

let r = await (await call('POST', '/checkout', { user: 'u1', email: 'a@b.co', offer: 'monthly' })).json();
ok(r.url === 'https://checkout.paystack.com/abc' && sent.plan === 'PLN_m' && sent.metadata.figma_user === 'u1', 'checkout makes a monthly Paystack checkout for this Figma user');
ok((await call('POST', '/checkout', { user: 'u1', email: 'nope', offer: 'monthly' })).status === 400, 'checkout refuses a bad email');
ok((await call('POST', '/checkout', { user: 'u1', email: 'a@b.co', offer: 'free-stuff' })).status === 400, 'checkout refuses an unknown plan');
ok(!(await st('u1')).pro, 'not Pro before paying');

const t0 = Date.now();
const first = { event: 'charge.success', data: { status: 'success', reference: 'r1', amount: 800000, paid_at: new Date(t0).toISOString(), metadata: { figma_user: 'u1', offer: 'monthly' }, plan: { plan_code: 'PLN_m' }, customer: { email: 'a@b.co', customer_code: 'CUS_1' } } };
ok((await hook(first, 'wrong')).status === 401 && !(await st('u1')).pro, 'a fake (unsigned) payment notice is ignored');
await hook(first);
let s = await st('u1');
ok(s.pro && s.offer === 'monthly' && Math.round((s.until - t0) / 864e5) === 35, 'paid monthly: Pro for 31 days + 4 grace');
await hook(first);
ok((await st('u1')).until === s.until, 'the same notice twice does not add time');
const renew = { event: 'charge.success', data: { status: 'success', reference: 'r2', amount: 800000, paid_at: new Date(t0 + 31 * 864e5).toISOString(), metadata: {}, plan: { plan_code: 'PLN_m' }, customer: { customer_code: 'CUS_1' } } };
await hook(renew);
ok(Math.round(((await st('u1')).until - t0) / 864e5) === 66, 'renewal (no metadata) is matched by customer and extends to 62 + 4 days');

await hook({ event: 'charge.success', data: { status: 'success', reference: 'r3', amount: 100, metadata: { figma_user: 'u2', offer: 'lifetime' }, customer: { customer_code: 'CUS_2' } } });
ok(!(await st('u2')).pro, 'lifetime paid with too little money is ignored');
await hook({ event: 'charge.success', data: { status: 'success', reference: 'r4', amount: 4000000, metadata: { figma_user: 'u2', offer: 'lifetime' }, customer: { customer_code: 'CUS_2' } } });
s = await st('u2'); ok(s.pro && s.until === null, 'lifetime: Pro with no end date');
r = await call('GET', '/status?user=u1'); ok(r.headers.get('access-control-allow-origin') === '*', 'plugin window may call it (CORS)');
