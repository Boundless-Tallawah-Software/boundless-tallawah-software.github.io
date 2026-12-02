# Paid documents implementation and launch plan

Keep the Jekyll site as the storefront and add a small Cloudflare payment backend. Existing free documents must continue working unchanged. Do not enable live paid documents until the code, policy, infrastructure, and end-to-end gates in this plan are complete.

Current launch constraints:

- All documents in `_data/documents.yml` are free; `worker/private-documents.json` is empty.
- Both remote D1 database IDs in `worker/wrangler.jsonc` are placeholders.
- Local automated tests, TypeScript checking, and the Jekyll build pass.
- No real Stripe/Cloudflare/email transaction has been verified.

## Proposed architecture

```text
Documents page
    │ document ID only
    ▼
Cloudflare Worker ──────► Stripe-hosted Checkout
    │                          │
    │                          └── signed webhook
    │                               ▼
    │                         Verify payment
    │                               │
    ├── D1 ◄────────────────────────┘
    │   Purchase and entitlement records
    │
    ├── Private R2 bucket
    │   Paid PDFs, streamed only after authorization
    │
    └── Queue → Email Service
        Recovery email containing the purchase/download page URL
```

- **Worker:** Creates Checkout Sessions, verifies webhooks, authorizes downloads.
- **D1:** Stores purchases, Stripe event IDs, and recovery-token hashes.
- **R2:** Stores paid PDFs privately; no public bucket or public document URL.
- **Email Service:** Sends the guest recovery link. A queue provides retries without delaying webhook acknowledgement.
- **Jekyll:** Continues rendering the catalog and free documents.

## 1. Extend the document catalog

Add stable IDs and payment metadata in `documents.yml`:

```yaml
- id: example-paid-guide
  title: Example Paid Guide
  description: A premium guide.
  payment_required: true
  stripe_price_id: price_1234567890
  msrp: "19.99"

- id: existing-free-guide
  title: Existing Free Guide
  description: An existing public guide.
  payment_required: false
  file: /assets/documents/existing-free-guide.pdf
```

Semantics:

- Missing `payment_required` defaults to `false`, preserving existing entries.
- Paid documents require `stripe_price_id`.
- `msrp` is optional and **display-only**.
- All Stripe Prices are validated as USD.
- Paid entries do not expose `file`; their R2 object keys remain server-side.
- The Worker receives only a document ID from the browser and looks up the Stripe Price itself. It never accepts a browser-supplied amount.
- Generate or synchronize the Worker’s paid-document allowlist from this catalog during deployment to prevent pricing/catalog drift.

When MSRP is absent, omit it from the card. Stripe Checkout will still display the authoritative selling price and any applicable taxes.

## 2. Update the Documents page

Modify `documents.md` to render two cases:

**Free documents**

- Preserve the current **View brochure** and **Download** links.

**Paid documents**

- Show a “Paid document” badge.
- Show `MSRP $19.99` when supplied, clearly labelled as MSRP rather than the checkout amount.
- Show a **Buy with Stripe** button.
- Do not render the original PDF URL.

Add static success, cancellation, and purchase/download pages. The success page should handle the short race where Stripe has redirected the customer but the webhook is still being processed—for example, by showing “Preparing your download” and checking again.

## 3. Implement Stripe Checkout

Add a Worker endpoint such as:

```http
POST /api/checkout
Content-Type: application/json

{ "documentId": "example-paid-guide" }
```

The Worker would:

1. Validate that the document exists and is paid.
2. Look up its server-side Stripe Price ID and R2 key.
3. Create a one-time Stripe Checkout Session with quantity one.
4. Collect the guest’s email through Stripe.
5. Attach the document ID as server-generated Stripe metadata.
6. Return or redirect to the hosted Checkout URL.

Using hosted Checkout avoids handling card details and does not require embedding Stripe.js.

## 4. Verify payment before granting access

Add a Stripe webhook endpoint that:

- Verifies `Stripe-Signature` against the **raw request body**.
- Handles successful immediate and asynchronous payments.
- Handles failed asynchronous payments without granting access.
- Uses unique Stripe event and Checkout Session IDs for idempotency.
- Records the purchase in D1 before acknowledging the event.
- Queues the transactional recovery email.

A suggested purchase record includes:

```text
purchase ID
document ID
Stripe Checkout Session ID
Stripe PaymentIntent ID
customer email
Stripe Price ID
amount and currency recorded by Stripe
purchase status
recovery-token hash
created/updated timestamps
```

The recovery email should contain a **purchase-page link**, not the PDF as an attachment. Stripe can separately send its normal payment receipt.

**Critical rule:** loading the Stripe success URL must never by itself unlock a document. Fulfillment requires a verified webhook or a server-side Stripe API verification.

## 5. Provide recoverable, expiring downloads

Use two levels of access:

1. **Recoverable purchase URL**
   - Contains a cryptographically random, revocable token.
   - Only its hash is stored in D1.
   - Sent by email and available after verified checkout.

2. **Short-lived file URL**
   - Generated whenever the authorized purchase page is opened.
   - Expires after a short period.
   - Identifies the purchase and document without exposing the R2 key.

When the file URL is requested, the Worker verifies its signature, expiry, and purchase status, then streams the private R2 object with appropriate attachment and `Cache-Control: private, no-store` headers. Large PDFs should be streamed rather than buffered in Worker memory.

This provides repeatable guest access without making the underlying PDF URL permanently usable.

## 6. Protect the paid files

- Upload paid PDFs directly to private R2; never commit them under `assets/documents/` or enable public bucket access.
- Keep R2 object keys server-side and renew expired file URLs through the recovery page.
- Before removing a previously public file, assess Git history, caches, and already distributed copies.

D1 should record at least:

- Document ID and Stripe Price ID.
- Checkout Session and Payment Intent IDs, with uniqueness constraints.
- Customer email.
- Payment/entitlement status.
- Amount paid and currency.
- Recovery-token hash.
- Purchase, update, refund, and revocation timestamps.

Store processed Stripe event IDs separately for webhook idempotency. No accounts, cart, or Durable Objects are needed for this first release.

## 7. Make fulfillment and recovery-email scheduling durable

- Use one `DB.batch` transaction for the purchase insert, paid-purchase outbox insert, checkout-intent status update, and Stripe event insert. A failure at any statement must roll back all four writes.
- Keep `ON CONFLICT` protection on Checkout Session and outbox purchase IDs. Insert the outbox row by selecting the persisted purchase using `session_id`, rather than assuming the newly generated purchase UUID was inserted.
- Preserve the original encrypted recovery token when an outbox row already exists; repeated events must not replace it.
- After the transaction commits, query for the paid purchase's unsent outbox entry and enqueue that purchase ID.
- Do not delete the Stripe event record when queue submission fails. Return an error so Stripe retries, and allow a duplicate event to re-attempt an unsent outbox submission rather than returning early solely because the event ID exists.
- After an email is sent, subsequent duplicate events must not enqueue it again. Concurrent messages for an unsent outbox entry remain safe because the consumer's lease prevents duplicate delivery.

Update `sendRecoveryEmail` so a paid purchase with no outbox record is not silently acknowledged. Retry/report that inconsistent state; continue acknowledging revoked purchases without sending email. Keep tokens, email addresses, and recovery URLs out of logs.

Add permanent regression coverage in `worker/test/payments.test.ts`:

- Inject failure at the outbox insert. Assert the first webhook fails, no partial purchase survives, a retry creates one purchase/outbox, and exactly one recovery email is sent.
- Inject queue failure after the event transaction commits. Assert the same event retry schedules the existing outbox without creating another purchase or replacing its token.
- Deliver identical and different success events concurrently. Assert one purchase, one outbox, and one email; duplicate queue submissions are acceptable only when the consumer lease suppresses duplicate email.
- Assert a missing outbox for a paid purchase is retried/reported rather than silently acknowledged.
- Retain the existing signature, unpaid-session, wrong-price, expired-token, revoked-download, and private-streaming tests.

Before production deployment, query for paid purchases without an outbox or with an old unsent outbox. There should be none in the current unlaunched configuration. If real purchases are ever affected, issue a new recovery token through an audited recovery procedure; the original plaintext token cannot be reconstructed from its hash.

## 8. Add the required purchase timestamps

- Add nullable `updated_at` and `refunded_at` columns to `purchases` for backward-compatible deployment.
- Backfill `updated_at` from `created_at` for existing rows.
- Do not infer historical `refunded_at` from `revoked_at`, because revocation can also represent a dispute.
- Set `created_at` and `updated_at` together when fulfilling a purchase.
- Set `updated_at` on every subsequent entitlement/refund transition.
- On a full refund, record `refunded_at` and `revoked_at`, and revoke access.
- On a partial refund, record `refunded_at`/`updated_at` but keep access paid; retain this behavior in the published policy.
- On a dispute, record `revoked_at`/`updated_at` without incorrectly setting `refunded_at`.
- Preserve idempotency and safe handling of refunds received before fulfillment.

Migration and worker tests must:

- Apply the migration to a database containing a version-1 purchase and verify data preservation/backfill.
- Cover full refund, partial refund, dispute, duplicate refund events, and refund-before-fulfillment ordering.
- Assert existing signed and recovery URLs stop working after full refund/dispute but remain valid after a partial refund.

## 9. Publish purchase disclosures

- Obtain owner approval for the actual tax and refund wording before publishing; do not invent legal or tax treatment.
- Update `documents.md` with a concise notice that prices are in USD, Stripe Checkout displays the authoritative charge, and optional MSRP is display-only.
- Add a linked purchase-policies page covering digital delivery/recovery links, tax treatment, full/partial refunds, disputes and access revocation, and the support contact.
- Link the policy from the Documents page and relevant purchase pages.
- State that the Worker currently does not enable Stripe automatic tax calculation unless Stripe Tax is separately configured and verified.
- Update the privacy policy to disclose purchase/payment processing, customer email use for fulfillment/recovery, and the applicable retention practice once approved.
- Keep policy text consistent with actual Worker behavior.

Add a Jekyll rendering check for the disclosure link and paid-card notice. Verify the existing four free cards still expose only their original public View/Download links.

## 10. Configure and verify staging

Follow `docs/README-stripe-configuration.md` and `docs/README-paid-documents.md`; commands that create or modify remote resources require operator confirmation.

- Provision staging D1, private R2, email queues/dead-letter queue, Worker route, and verified Email Sending address.
- Replace the staging placeholder D1 ID and apply both migrations remotely.
- Set separate test Stripe, webhook, token-encryption, and download-signing secrets. Confirm no secrets enter Git or Jekyll output.
- Create the test webhook with all five supported event types and verify its signing secret.
- Select the document(s) to sell with the owner. Create active, positive, one-time USD test/live Prices and configure matching IDs/object keys.
- Upload the PDF only to private R2. Remove a previously public file only after assessing Git history, caches, and already distributed copies.
- Deploy the staging Worker before publishing its matching paid catalog, then test the real flow:
  1. Successful test-mode Stripe Checkout.
  2. Webhook processing and exactly one recovery email.
  3. Success-page polling and private PDF download.
  4. Recovery-link reuse and renewal of an expired file URL.
  5. Unpaid/failed checkout and a forged success URL receiving no access.
  6. Full/partial refund and dispute behavior matching the policy.
  7. Worker and dead-letter-queue logs with no tokens or sensitive customer data.

Dry-run bundles and mocked tests do not substitute for these external checks.

## 11. Production launch gates

- Repeat resource, secret, migration, webhook, Price, R2, and email setup independently for production.
- Obtain owner approval for catalog entries, prices, policies, and support/refund operations.
- Run the automated checks and production dry-run, deploy the Worker, then publish the matching Jekyll site.
- Perform an owner-authorized controlled live purchase/refund and verify recovery email, entitlement, and revocation. Do not make unapproved financial transactions.
- Keep a rollback path that hides paid purchase buttons while preserving webhook processing and existing customers' valid recovery access.

## 12. Acceptance criteria

- The outbox-failure regression fails against the current implementation and passes after remediation.
- All Worker/frontend/catalog tests, TypeScript checking, Jekyll build, and staging/production dry-runs pass.
- Fulfillment records are atomic; retries preserve one purchase, one recovery token, and at most one recovery email.
- Required timestamps and refund/revocation behavior are migrated and tested.
- Approved disclosures match runtime behavior.
- Real staging checkout, email, private download, recovery, and revocation succeed.
- Production placeholders are replaced, no paid document is enabled accidentally, and all four existing free documents remain unchanged.

## 13. Operational and legal requirements

- Store Stripe secret keys, webhook secrets, and URL-signing secrets as **Worker secrets**, never in Jekyll configuration or Git.
- Use separate Stripe test/live Price IDs, secrets, webhook endpoints, and Cloudflare environments.
- Enable structured Workers logs and traces, excluding access tokens and sensitive customer data.
