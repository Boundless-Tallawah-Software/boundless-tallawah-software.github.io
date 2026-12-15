# Configure Stripe for paid documents

In the examples below, replace `HOST` with your bare domain (for example, `example.com`). Add the appropriate `www.` or `staging.` prefix where shown.

The site uses Stripe-hosted Checkout and a Cloudflare Worker. Do not enable paid documents for customers until the Worker, private storage, email delivery, and Stripe webhook have been configured and tested together. See [Tag documents as paid](./README-paid-documents.md) for catalog and private-file setup.

## 1. Prepare test and live Stripe settings

1. Activate the Stripe account for live payments and use Stripe's test mode while setting up staging.
2. In each mode, create a product and an **active, positive, one-time USD price** for each document. Copy the `price_...` ID, not the product ID. The Worker checks these price properties before creating a Checkout Session.
3. Obtain the test and live secret API keys from [Stripe Dashboard → Developers → API keys](https://dashboard.stripe.com/apikeys). Turn **Test mode** off to reveal the live `sk_live_...` key and on to reveal the test `sk_test_...` key. Use each key only with Prices and webhook endpoints from the same mode. Never commit keys, webhook signing secrets, or token-signing secrets to Git or place them in Jekyll configuration.
4. Configure Stripe's receipt settings if payment receipts are desired. Recovery emails are separate and are sent by the Worker.

The Stripe Price is the actual checkout price; the optional catalog MSRP is display-only. The Worker does not enable automatic tax calculation. Decide and disclose tax, refund, and privacy policies before accepting live payments.

### Shared Payment Link

Paid documents default to the shared Stripe Payment Link in `PAYMENT_LINK_URL` ([wrangler.jsonc](../worker/wrangler.jsonc)); the Worker appends `?client_reference_id=<document id>` and the webhook maps the payment back to the document. For each mode:

1. Create the Payment Link in the Stripe Dashboard with the correct one-time USD price and disable **Adaptive Pricing** so charges stay USD (the webhook rejects other currencies).
2. Under **After the payment**, choose **Redirect to your website** and set the URL to `{site origin}/purchase/success/?session_id={CHECKOUT_SESSION_ID}` (for example `https://www.HOST/purchase/success/?session_id={CHECKOUT_SESSION_ID}`).
3. Put the **live** link URL in the top-level `PAYMENT_LINK_URL` and a **test-mode** link URL in the staging environment's `PAYMENT_LINK_URL`. Leave the value empty to fall back to Worker-created Checkout Sessions.

Paid documents without `stripe_price_id` share the link and therefore the same price. A document with `stripe_price_id` uses its own Worker-created Checkout Session instead, even when `PAYMENT_LINK_URL` is configured; its Price must exist and have the required properties in the matching Stripe mode. Keep `client_reference_id` values free of sensitive information; Payment Links are shared URLs.

## 2. Prepare Cloudflare

The configuration is in [`worker/wrangler.jsonc`](../worker/wrangler.jsonc). Run commands below from `worker/` after installing its dependencies with `npm ci` and authenticating Wrangler with Cloudflare.

- Provision separate staging and production D1 databases, private R2 buckets, email queues, and dead-letter queues with the names in the corresponding configuration. Replace **both** placeholder D1 database IDs in `wrangler.jsonc` with the IDs of the appropriate databases.
- Configure Cloudflare Email Sending for the `EMAIL` binding and verify the domain/address used by `EMAIL_FROM`. Check delivery and monitor the dead-letter queue for failures.
- Prefer an **Account API Token** for CI/CD instead of a personal user token. Store it as the GitHub Actions `CLOUDFLARE_API_TOKEN` secret and set the non-secret `CLOUDFLARE_ACCOUNT_ID` repository variable; the Cloudflare Infrastructure workflow passes both to Wrangler. Grant the token **Editor** access to the existing `boundless-paid-documents` Worker and, for every route zone in `worker/wrangler.jsonc`, **Zone Read** and **Workers Routes Write** (for production, `boundless-tallawah.com`). Wrangler requires both Worker Editor and zone Workers Routes Write when changing routes. The recent deployment reached `/accounts/<account-id>/workers/scripts/boundless-paid-documents/routes` and failed with `No access to the specified resource`; the error does not distinguish which of these permissions is missing. The current preflight checks zone route access, but a successful read does not prove the token can write routes. The CI resource validator also lists D1 databases, R2 buckets, and Queues, so the token needs the corresponding read/list access for those checks. If using the manual resource-provisioning job, grant the additional create/write permissions that provisioning those resources requires. After rotating the token, update the `CLOUDFLARE_API_TOKEN` secret wherever it is stored.
- Configure the Worker routes and DNS for each environment. The configured staging site must serve this Jekyll site and its purchase pages; production uses `https://www.HOST`. The production Worker routes include both the bare domain and `www` so existing webhook endpoints keep working. `SITE_URL` must match the storefront origin and `API_URL` must be the public Worker origin. If they differ, set Jekyll's `payments_api_url` to the Worker origin when building the site. In the current production setup, GitHub Pages serves `www.HOST` and returns 405 for API POSTs, so `API_URL` and `payments_api_url` both use `https://HOST`. The Worker accepts both configured origins and uses `API_URL` for download links; do not point either setting back at `www` unless that hostname's `/api/*` route actually reaches the Worker.
- Keep each R2 bucket private; do not enable public access or a public custom domain.

Apply the database migrations to each configured remote database:

```sh
npx wrangler d1 migrations apply DB --remote --env staging
npx wrangler d1 migrations apply DB --remote --env ""
```

These commands modify the selected Cloudflare databases. Confirm the account and environment before running them.

## 3. Register webhook endpoints

Create separate Stripe webhook endpoints for test and live mode:

| Environment       | Endpoint                                  |
| ----------------- | ----------------------------------------- |
| Staging / test    | `https://staging.HOST/api/stripe/webhook` |
| Production / live | `https://HOST/api/stripe/webhook`         |

Use the actual Worker API origin if you changed it. Subscribe each endpoint to:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `charge.refunded`
- `charge.dispute.created`

In [Stripe Workbench → Webhooks](https://dashboard.stripe.com/webhooks), choose **Create an event destination**, select **Your account**, and use the **Snapshot** payload format because the Worker reads the full `event.data.object`. Select the events above, choose **Webhook endpoint** as the destination type, and enter the appropriate URL. After creating the endpoint, open its settings and choose **Reveal secret** beside **Signing secret**.

Copy each endpoint's `whsec_...` **signing secret** separately from the API secret key. Test and live endpoints have different signing secrets. The Worker verifies the signature and checks the Checkout Session with Stripe before granting access. A full refund or a dispute revokes access; a partial refund does not.

## 4. Set Worker secrets

Set these separately for staging and production:

| Secret                  | Value                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`     | Stripe secret API key for the matching test or live mode                                    |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for that environment's webhook endpoint                                      |
| `TOKEN_ENCRYPTION_KEY`  | Independent, randomly generated secret, at least 32 characters, for pending recovery emails |
| `DOWNLOAD_SIGNING_KEY`  | Different randomly generated secret, at least 32 characters, for download URLs              |

### Cloudflare Worker secrets are not GitHub Actions secrets

These values must be configured directly on each **Cloudflare Worker environment**. Adding `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET` only as GitHub Actions secrets does not make them available to the running Worker. The current Cloudflare Infrastructure workflow passes only `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to Wrangler; it does not synchronize Stripe secrets.

Use either **Cloudflare → Workers & Pages → the environment's Worker → Settings → Variables and Secrets**, or the Wrangler commands below. The production Worker is `boundless-paid-documents`; staging is `boundless-paid-documents-staging`. Use the live `sk_live_...` key, live Price ID, and live endpoint's signing secret together in production, and their test-mode counterparts together in staging.

Per-document checkout calls Stripe before redirecting the customer, so a missing API key or a test/live key and Price mismatch produces the storefront's generic service error. A shared Payment Link redirect can still work without an API call, but payment fulfillment and recovery always require the API key and the correct webhook signing secret.

For each secret, run the appropriate command and enter the value at Wrangler's prompt; replace `SECRET_NAME` with one of the names above:

```sh
npx wrangler secret put SECRET_NAME --env staging
npx wrangler secret put SECRET_NAME --env ""
```

Generate separate high-entropy values for each signing/encryption secret and environment (for example with `openssl rand -base64 32`). Treat the output as a secret. Do not put secret values in command arguments, screenshots, logs, or repository files. Preserve the encryption key while recovery emails are pending; changing it prevents decryption of pending tokens. Changing the download signing key invalidates existing short-lived download URLs.

## 5. Deploy and verify

After adding a paid document and its private object as described in the [document guide](./README-paid-documents.md), validate and deploy from `worker/`:

```sh
npm run typecheck
npm test
npm run dry-run:staging
npm run deploy:staging
```

Publish the matching Jekyll catalog and purchase pages to the staging site. Make a test-mode purchase with a Stripe test payment method and verify the webhook delivery, success page, PDF download, and emailed recovery link. Confirm unpaid or failed sessions do not unlock the PDF. Test a full refund or dispute and confirm access is revoked. Inspect Stripe webhook deliveries and Cloudflare Worker/queue logs when troubleshooting; do not share access links or customer data.

Once staging is verified and the live keys, prices, resources, policies, and production site are ready, deploy the production Worker with:

```sh
npm run dry-run
npm run deploy:production
```

In CI, the Cloudflare Infrastructure workflow also runs `npm run deploy:production` automatically on pushes to the default branch that change `worker/**` or the workflow file, after validation succeeds.

Publish the matching production Jekyll site and verify a controlled live purchase and recovery email. A deployment alone does not provision these external resources or configure Stripe.
