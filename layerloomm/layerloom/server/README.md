# Layerloom Pro server

A small Cloudflare Worker that makes Pro automatic: buyers pay, Pro switches on in the plugin by itself, monthly renewals keep it on, and cancelled plans run out. You never send anything by hand.

Everything below is free (Cloudflare Workers free plan). Do it in **Paystack Test Mode** first, then repeat the Paystack parts with your live keys.

## 1. Paystack: make the monthly plan

1. Paystack dashboard → **Recurring → Plans → Create plan**.
2. Name `Layerloom Pro monthly`, interval **Monthly**, amount in naira (about $5).
3. Open the plan and copy its **plan code** (starts with `PLN_`).

Lifetime (one-time) needs no plan, only an amount. For **yearly** instead, make a second plan with interval **Annually** and copy its code too.

## 2. Cloudflare: create the Worker

1. Sign up at https://dash.cloudflare.com (free).
2. **Workers & Pages → Create → Create Worker**, name it `layerloom-pro`, **Deploy**.
3. **Edit code**, delete what's there, paste all of `server/worker.js`, **Deploy**.
4. Note its address, like `https://layerloom-pro.yourname.workers.dev`.

## 3. Cloudflare: storage and settings

1. **Storage & Databases → KV → Create** a namespace called `layerloom-pro`.
2. Back in the Worker → **Settings → Bindings → Add → KV namespace**: variable name `PRO`, namespace `layerloom-pro`.
3. Worker → **Settings → Variables and Secrets → Add**:
   - `PAYSTACK_SECRET`, type **Secret**: your Paystack **secret key** (Paystack → Settings → API Keys & Webhooks). Paste it only here, never in chats or code.
   - `OFFERS`, type **Text**:
     ```
     {"monthly":{"plan":"PLN_your_code","days":31},"lifetime":{"amount":4000000}}
     ```
     `amount` is in **kobo**: naira × 100. ₦40,000 = `4000000`.
     For yearly instead of lifetime: `"yearly":{"plan":"PLN_yearly_code","days":365}`.
   - Optional `PAYSTACK_WEBHOOK_SECRET`, type **Secret**: only if your Paystack dashboard shows a webhook secret starting with `whsec_`. The Worker accepts both the old and the new signature header.
   - Optional `PAYSTACK_IPS_ONLY`, type **Text**, value `1`: only accept notices from Paystack's own addresses (52.31.139.75, 52.49.173.169, 52.214.14.220). A second lock on top of the signature.
4. **Deploy** again.

## 4. Paystack: point notifications at the Worker

Paystack → **Settings → API Keys & Webhooks → Webhook URL**:
```
https://layerloom-pro.yourname.workers.dev/paystack
```
Save.

## 5. The plugin

In `code.js`, `PLAN`:
- `server`: your Worker address
- `offers`: the buttons. `id` must match a name in `OFFERS`, for example `{ id: 'monthly', label: 'Pay $5 monthly' }`
- `enabled: true`

Publish a new release in Figma.

## 6. Try it (Test Mode)

Run the plugin, use up the free designs (or set `freePerMonth: 0` for a minute), enter your email, pay with Paystack's **test card**, and come back to Figma. It should say **PRO** within a few seconds.

## How it works

- **Upgrade:** the plugin sends the user's Figma ID and email to `/checkout`. The Worker asks Paystack for a checkout tied to that Figma ID.
- **Payment and renewals:** Paystack sends a signed notice to `/paystack`. The Worker checks the signature (fakes are ignored), asks Paystack's verify API whether the payment really succeeded, checks the amount, and records Pro for 31 days plus 4 days' grace, or forever for lifetime. Renewals are matched by Paystack customer.
- **Checking:** the plugin asks `/status` when it opens. If the server can't be reached, it trusts its last answer until that runs out.
- **No double charge:** a lifetime user, or a monthly user who is still active, is refused a new checkout. The pay buttons lock while a payment is open. Buying lifetime cancels the monthly subscription automatically.
- **Privacy note:** `PLAN.terms` in `code.js` is shown under the pay buttons. Edit it to match your refund policy. Only email, Figma ID and payment references are stored. To delete someone's data, remove their `user:`, `subs:` and `customer:` entries in the KV namespace.
- **Cancelling:** done in Paystack. No more renewals means Pro ends after the paid month.

Test without Paystack: `node test/server.mjs`, and `PLAN_LIMIT=1 PRO_TEST=1 node test/run.js test/dc-import.dc.html+test/dc-base.dc.html:600:s` for the plugin flow.
