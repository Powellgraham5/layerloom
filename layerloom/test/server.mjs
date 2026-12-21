// Checks server/worker.js with a fake KV store and a fake Paystack.  Run: node test/server.mjs
import crypto from 'node:crypto';
const { default: worker } = await import(new URL("../server/worker.js", import.meta.url));
const kv = new Map();
const env = { PAYSTACK_SECRET: 'sk_test_x', OFFERS: JSON.stringify({ monthly: { plan: 'PLN_m', days: 31 }, lifetime: { amount: 4000000 } }),
  PRO: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
let sent;
const charges = new Map(); const disabled = [];
const reply = (data) => new Response(JSON.stringify({ status: true, data }));
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  if (path.startsWith('/transaction/verify/')) { const c = charges.get(decodeURIComponent(path.split('/').pop())); return c ? reply(c) : new Response(JSON.stringify({ status: false, message: 'not found' }), { status: 400 }); }
  if (path === '/subscription/disable') { disabled.push(JSON.parse(init.body).code); return reply({}); }
  sent = JSON.parse(init.body); return reply({ authorization_url: 'https://checkout.paystack.com/abc' });
};
const call = (m, path, body, headers = {}) => worker.fetch(new Request('https://pro.example.workers.dev' + path, { method: m, body: body && (typeof body === 'string' ? body : JSON.stringify(body)), headers }), env);
const hook = (ev, secret = env.PAYSTACK_SECRET) => { if (ev.event === 'charge.success' && ev.data.status === 'success' && !ev.fake) charges.set(ev.data.reference, ev.data); delete ev.fake; const b = JSON.stringify(ev); return call('POST', '/paystack', b, { 'x-paystack-signature': crypto.createHmac('sha512', secret).update(b).digest('hex') }); };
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

// Safety rules
ok((await call('POST', '/checkout', { user: 'u2', email: 'a@b.co', offer: 'monthly' })).status === 409, 'a lifetime user cannot be charged again');
ok((await call('POST', '/checkout', { user: 'u1', email: 'a@b.co', offer: 'monthly' })).status === 409, 'an active monthly user cannot start a second subscription');
ok((await call('POST', '/checkout', { user: 'u1', email: 'a@b.co', offer: 'lifetime' })).status === 200, 'an active monthly user can still switch to lifetime');
await hook({ event: 'charge.success', fake: true, data: { status: 'success', reference: 'forged', amount: 4000000, metadata: { figma_user: 'u3', offer: 'lifetime' } } });
ok(!(await st('u3')).pro, 'a signed notice Paystack cannot verify gives nothing');
await hook({ event: 'subscription.create', data: { subscription_code: 'SUB_1', email_token: 'tok', customer: { customer_code: 'CUS_1' } } });
await hook({ event: 'charge.success', data: { status: 'success', reference: 'r5', amount: 4000000, metadata: { figma_user: 'u1', offer: 'lifetime' }, customer: { customer_code: 'CUS_1' } } });
ok((await st('u1')).until === null && disabled.includes('SUB_1'), 'buying lifetime cancels the monthly subscription');
const body = JSON.stringify({ event: 'charge.success', data: { status: 'success', reference: 'r6', amount: 4000000, metadata: { figma_user: 'u4', offer: 'lifetime' } } });
charges.set('r6', JSON.parse(body).data);
await call('POST', '/paystack', body, { 'paystack-signature': crypto.createHmac('sha512', env.PAYSTACK_SECRET).update(body).digest('hex') });
ok((await st('u4')).pro, 'the newer Paystack-Signature header is accepted');
env.PAYSTACK_IPS_ONLY = '1';
ok((await hook({ event: 'charge.success', data: { status: 'success', reference: 'r7', amount: 1, metadata: {} } })).status === 403, 'with the IP lock on, notices from other addresses are refused');
