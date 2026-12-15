# Paid Documents with Stripe Design

## Overview

Add the ability to charge for certain documents using Stripe as the payment processor. This design extends the existing Jekyll static site with a Cloudflare Worker backend for payment processing, document delivery, and entitlement management.

## Core Principles

- **Jekyll remains the storefront** — catalog rendering, free documents, and navigation continue unchanged.
- **Cloudflare Worker handles payments** — Checkout Sessions, webhook verification, download authorization.
- **Stripe is the authoritative price source** — Never accept amounts or Price IDs from the browser.
- **Private R2 storage** — Paid PDFs are stored in a private R2 bucket, never publicly accessible.
- **Recoverable, expiring download URLs** — Guest access via email links; short-lived signed URLs for file delivery.
- **No accounts or carts for v1** — Single-document checkout, guest flow only.

## 1. Document Catalog Extension

Add payment metadata in `_data/documents.yml`. Each document entry may include:

```yaml
- id: ios-executive
  title: The iOS Executive
  description: Digital product brochure for The iOS Executive.
  payment_required: true
  stripe_price_id: price_example123
  msrp: "19.99"

- id: google-maps-business-guide
  title: Google Maps Business Guide
  description: Learn how to claim and update your Google Maps Business Profile.
  file: /assets/documents/google-maps-business-guide-boundless-tallawah-software.pdf
  payment_required: false
```

### Catalog Rules

| Field | Required? | Default | Semantics |
|-------|-----------|---------|-----------|
| `id` | Yes (paid) | N/A | Stable document identifier; used by the Worker to look up the Price ID. |
| `payment_required` | No | `false` | When absent or `false`, the document is free and behaves as today. |
| `stripe_price_id` | Yes (if `payment_required: true`) | N/A | Server-controlled Stripe Price ID for the one-time charge. |
| `msrp` | No | omit from UI | Optional MSRP displayed as "MSRP $19.99" — **display-only**; Stripe controls the actual charge. |
| `file` | Yes (free only) | N/A | Relative path under `assets/documents/` for free PDFs. Paid entries must **not** have `file` set. |

### Catalog Synchronization

- The Worker's allowlist of paid-document IDs and Price IDs should be generated from this YAML during deployment.
- Validate that every `id` used by a paid document has a corresponding `stripe_price_id`.
- Guard against drift: a CI check can compare the Jekyll-rendered catalog against the Worker's bundled allowlist.

## 2. Documents Page UI Updates

Modify `documents.md` to render two branches:

### Free documents (existing behavior)

- **View brochure** link → opens PDF in a new tab.
- **Download** link → downloads the PDF.

### Paid documents

- Show a **"Paid document"** badge on the card.
- Display `MSRP $19.99` when `msrp` is supplied, clearly labelled as **MSRP** rather than the checkout amount.
- Show a **"Buy with Stripe"** button.
- **Do not** render the original PDF URL.
- The Buy button sends only the document `id` to the Worker and redirects to the returned Stripe Checkout URL.

### Static Pages

Add these Jekyll pages (or static HTML) under the site:

- `/purchase/success.html` — Shows "Preparing your download" and checks purchase status.
- `/purchase/cancelled.html` — Friendly cancellation message.
- `/purchase/download.html` — Presents the recoverable download link.

## 3. Stripe Checkout Flow

### 3.1 Create Checkout Session (Worker `POST /api/checkout`)

Request body:

```json
{ "documentId": "ios-executive" }
```

Worker logic:

1. Validate that `documentId` exists in the catalog and `payment_required` is `true`.
2. Look up the server-controlled `stripe_price_id` from the catalog.
3. Create a **one-time** Stripe Checkout Session:
   - `line_items[].price` = the looked-up `stripe_price_id`
   - `line_items[].quantity` = 1
   - `mode` = `payment`
   - `success_url` = `{site_url}/purchase/success?session_id={CHECKOUT_SESSION_ID}`
   - `cancel_url` = `{site_url}/purchase/cancelled.html`
   - `client_email` = collect guest email from Stripe
   - `metadata` = `{ "document_id": documentId }` (server-generated, never from the browser)
4. Return `{ checkout_url: <Stripe-hosted-url> }` to the browser.
5. **Redirect** the browser to the returned `checkout_url`.

**Never** accept an amount, MSRP, or arbitrary Price ID from the browser. The Worker always uses the catalog's `stripe_price_id`.

### 3.2 Stripe Webhook (`POST /api/stripe/webhook`)

- Verify `Stripe-Signature` against the **raw request body** using the endpoint's signing secret.
- Handle these event types idempotently (unique Stripe event ID check):

| Event | Action |
|-------|--------|
| `checkout.session.completed` | Mark payment succeeded; create/update purchase record in D1; queue recovery email. |
| `checkout.session.async_payment_succeeded` | Same as `checkout.session.completed` (Stripe sends this when payment succeeds asynchronously). |
| `checkout.session.async_payment_failed` | Mark payment failed; do **not** grant access; optionally send a "payment failed" email. |
| `payment_intent.payment_failed` | Same as async payment failed. |

- **Idempotency**: Use the Stripe `event.id` and `checkout.session.id` to skip duplicate webhook deliveries. Record processed IDs in D1.
- **Purchase record** (D1) — at minimum:
  - Document ID
  - Stripe Price ID
  - Checkout Session ID
  - Payment Intent ID
  - Customer email
  - Amount paid and currency (as recorded by Stripe)
  - Purchase status (`succeeded`, `failed`, `refunded`)
  - Recovery-token hash
  - Timestamps (created, updated, refunded)
- **Never** grant download access based solely on a browser redirect to the success URL. Fulfillment requires a verified webhook or a server-side Stripe API verification.

### 3.3 Shared Payment Link mode

When `PAYMENT_LINK_URL` is configured (wrangler.jsonc), `/api/checkout` uses the shared Stripe Payment Link for paid documents without `stripe_price_id`. It validates the document ID against the paid catalog and returns the link with `?client_reference_id=<document id>` appended. The link holds the authoritative price for those documents.

- Configure the link's **After the payment** confirmation to redirect to `{site origin}/purchase/success/?session_id={CHECKOUT_SESSION_ID}`.
- Disable **Adaptive Pricing** on the link so charges remain USD; the webhook rejects sessions in other currencies.
- The webhook fulfills link sessions by resolving `client_reference_id` against the paid catalog; unknown references are rejected. It materializes the checkout-intent row (empty success-token hash, zero expiry) so purchases and downloads keep working.
- Payment Link sessions have no per-click success token, so `/api/purchase-status` accepts a session ID alone and reports status without a download URL; the download is delivered through the emailed recovery link only.
- Paid catalog entries may omit `stripe_price_id` in this mode; the link's price is authoritative. Entries with `stripe_price_id` always use the Worker-created Checkout Session flow above, even when the shared link is configured, and the webhook rejects attempts to fulfill them through the shared link. Setting `PAYMENT_LINK_URL` to empty requires every paid document to have its own Price.

#### Passing the document identity to Stripe

The document name is display data; fulfillment needs a stable mapping from the payment back to the document. Options, in order of preference:

1. **`client_reference_id` URL parameter (implemented).** Documented for Payment Links: values up to 200 characters of alphanumerics, dashes, and underscores are attached to the Checkout Session and delivered in the `checkout.session.completed` webhook. Pass the stable document `id`, not the human title (titles contain spaces and punctuation that Stripe silently drops).
2. **One Payment Link per document.** Each link gets its own product and price; the webhook maps `session.payment_link` (the `plink_...` ID) to the document. Removes the shared-price constraint but requires maintaining one link per document in both test and live mode.
3. **Metadata on API-created Payment Links.** `metadata` can be attached when a link is created through the API. Verify in testing that it surfaces on the resulting Checkout Session before relying on it — `session.payment_link` and `client_reference_id` are the documented, guaranteed handles.
4. **UTM parameters** (`utm_campaign`, `utm_content`, ...) are echoed to the confirmation redirect for analytics only; they never reach the webhook and must not be used for fulfillment.
5. **Worker-created Checkout Sessions** (the fallback flow) accept arbitrary server-side metadata per session and remain the most flexible option when per-click context is needed.

`client_reference_id` values must stay free of sensitive information: Payment Links are shared URLs and the reference is not a secret.

## 4. Protected Document Delivery

### 4.1 Recovery URL (long-lived, revocable)

- Generated after verified checkout.
- Contains a cryptographically random token (e.g., 32-byte base64url value).
- Only its **hash** is stored in D1; the plain token is sent to the customer via email.
- The recovery page (`/purchase/download.html`) presents this link to the customer.

### 4.2 File URL (short-lived, signed)

- Generated on-demand by the recovery page.
- Valid for a short window (e.g., 15–30 minutes).
- Identifies the purchase and document without exposing the R2 key.
- When requested, the Worker:
  1. Verifies the signature and expiration.
  2. Confirms the purchase is still entitled to the document.
  3. Retrieves the PDF through the private R2 binding.
  4. Streams the response without buffering the entire PDF into Worker memory.
  5. Sends `Content-Disposition: attachment; filename="..."` and `Cache-Control: private, no-store` headers.

### 4.3 R2 Storage

- Paid PDFs are uploaded directly to a **private** R2 bucket.
- No public bucket policy; no public document URLs.
- The Worker binding (`env.MY_BUCKET`) grants access only to authorized Workers.

## 5. Operational & Legal Requirements

### 5.1 Secrets (Worker binding, never in Jekyll/Git)

| Secret | Purpose |
|--------|---------|
| `STRIPE_SECRET_KEY` | Create Checkout Sessions, verify webhooks. |
| `STRIPE_WEBHOOK_SECRET` | Verify `Stripe-Signature` header. |
| `R2_BUCKET_NAME` | Private bucket for paid PDFs. |
| `R2_SIGNING_KEY` | Sign/verify recovery/file URLs (HMAC). |
| `D1_DATABASE_ID` | D1 database ID for purchase records. |

### 5.2 Stripe Environment Separation

- Use **separate** test/live Price IDs, secrets, webhook endpoints, and Cloudflare environments.
- Do not promote a test Price ID to live without re-validation.

### 5.3 Logging & Traces

- Enable structured Workers logs and traces.
- Exclude access tokens, customer email (mask or omit), and sensitive metadata from log output.
- Flag missing logs or traces during reviews.

### 5.4 Legal & Compliance

- Stripe is the authoritative source for the amount charged; MSRP is display-only and does not imply a contract price.
- Provide a Stripe payment receipt separately (Stripe sends this automatically).
- Include standard e-commerce disclosures: currency, tax handling (not yet decided), refund policy, and MSRP vs. actual charge notice.

## 6. Testing Plan

| Test | Description |
|------|-------------|
| Free document access | Ensure free documents render View/Download as before; no Stripe flow triggered. |
| Paid document UI | Verify the "Paid document" badge, MSRP label, and "Buy with Stripe" button appear only for paid entries. |
| Checkout Session creation | Mock the Stripe API; verify the Worker creates a session with the correct `stripe_price_id`, success/cancel URLs, and metadata. |
| Webhook signature verification | Present an incorrectly signed payload; verify the Worker rejects it with 400. |
| Idempotent webhook delivery | Deliver the same event twice; verify the Worker skips the duplicate (D1 check). |
| Successful payment → download | Simulate a `checkout.session.completed` event; verify D1 purchase record is created and the recovery page presents a valid file URL. |
| Expired file URL | Request a file URL after its expiry window; verify the Worker returns 410 Gone or redirects to renew via the recovery page. |
| R2 private access | Verify the Worker can stream a PDF from a private R2 bucket; the PDF is not downloadable via a direct R2 URL. |
| MSRP display | Verify that when `msrp` is absent, the MSRP line is omitted from the card. |

## 7. Launch Checklist

- [ ] Add `payment_required`, `stripe_price_id`, and optional `msrp` to `_data/documents.yml` for all paid documents.
- [ ] Create the Cloudflare Worker with `/api/checkout` and `/api/stripe/webhook` endpoints.
- [ ] Configure Worker secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `R2_BUCKET_NAME`, `R2_SIGNING_KEY`, `D1_DATABASE_ID`).
- [ ] Enable the Stripe Email Service binding (or configure REST API credentials) for recovery emails.
- [ ] Add `/purchase/success.html`, `/purchase/cancelled.html`, and `/purchase/download.html` pages.
- [ ] Add D1 schema/migrations for purchase records and processed event IDs.
- [ ] Add R2 bucket with paid PDFs uploaded (private, no public access).
- [ ] Run the full test plan; fix any failures.
- [ ] Promote to production environment with live Stripe Price IDs.
- [ ] Update this design document with any runtime adjustments.

## References

- Stripe Checkout Docs: <https://stripe.com/docs/payments/checkout>
- Cloudflare Workers + Stripe: <https://developers.cloudflare.com/workers/examples/stripe-checkout/>
- Cloudflare R2: <https://developers.cloudflare.com/r2/>
- Cloudflare D1: <https://developers.cloudflare.com/d1/>
- Cloudflare Email Service: <https://developers.cloudflare.com/email-service/>
- Jekyll _data docs: <https://jekyllrb.com/docs/datafiles/>