#!/usr/bin/env node
/*
 * make-key.js - makes Layerloom Pro keys on your own computer.
 *
 *   node tools/make-key.js init
 *       Once. Creates your signing key in tools/private-key.pem (never share or
 *       commit it) and prints the public key to paste into PLAN.publicKey in code.js.
 *
 *   node tools/make-key.js buyer@example.com
 *   node tools/make-key.js buyer@example.com 2027-01-31
 *       Makes a key for one buyer. Add a date for a monthly plan: the key stops
 *       working after it. Leave it out for a one-time (lifetime) purchase.
 *
 * Anyone can check a key with the public key, but only the private key can make one.
 * If you lose private-key.pem, run init again: keys you already sold stop working.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const file = path.join(__dirname, 'private-key.pem');
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const [arg, exp] = process.argv.slice(2);

if (arg === 'init') {
  if (fs.existsSync(file)) { console.error('tools/private-key.pem already exists. Delete it first if you really want a new one (old keys will stop working).'); process.exit(1); }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log('Saved tools/private-key.pem. Back it up somewhere safe and never share it.\n\nPaste this into PLAN.publicKey in code.js:\n');
  console.log(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
} else if (arg && /@/.test(arg)) {
  if (!fs.existsSync(file)) { console.error('Run "node tools/make-key.js init" first.'); process.exit(1); }
  if (exp && isNaN(new Date(exp))) { console.error('The date should look like 2027-01-31.'); process.exit(1); }
  const details = { plan: 'pro', email: arg, id: crypto.randomBytes(6).toString('hex'), made: new Date().toISOString().slice(0, 10) };
  if (exp) details.exp = new Date(exp + 'T23:59:59Z').toISOString();
  const body = b64url(JSON.stringify(details));
  const sig = crypto.sign('sha256', Buffer.from(body), { key: fs.readFileSync(file), dsaEncoding: 'ieee-p1363' });
  console.log('\nKey for ' + arg + (exp ? ' (works until ' + exp + ')' : ' (lifetime)') + ':\n\n' + body + '.' + b64url(sig) + '\n');
} else {
  console.log('Usage:\n  node tools/make-key.js init\n  node tools/make-key.js buyer@example.com [2027-01-31]');
}
