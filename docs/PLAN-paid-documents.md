Based on your choices, I’d keep the Jekyll site as the storefront and add a small Cloudflare payment backend. Existing free documents would continue working unchanged.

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

Paid PDFs should be uploaded directly to private R2 and never committed under [assets/documents/](/## Recommended design

Keep the Jekyll site as the storefront and add a separate Cloudflare Worker API. Use:

- **Stripe Checkout** for hosted payment collection.
- **Cloudflare Workers** for Checkout Sessions, webhooks, authorization, and downloads.
- **D1** for purchases, webhook idempotency, and recovery-token records.
- **R2** for paid PDFs in a **private bucket**.
- **Queues + Cloudflare Email Service** for retryable recovery-link emails.

No accounts, cart, or Durable Objects are needed for this first release.

### 1. Extend the document catalog

Use a stable document ID and add payment metadata in `documents.yml`:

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

Rules:

- Missing `payment_required` defaults to `false`, preserving existing entries.
- Paid documents require `id` and `stripe_price_id`.
- `msrp` is optional, display-only, and denominated in USD.
- The **Stripe Price controls the actual pre-tax charge**. Never accept an amount, MSRP, or arbitrary Price ID from the browser.
- `file` is only used for free documents. Paid R2 object keys remain in the backend catalog.
- When MSRP is absent, omit it from the card; Stripe Checkout will show the selling price.

The Worker and Jekyll catalog should be generated from the same source during deployment, or otherwise validated against each other, to prevent mismatched document IDs and Price IDs.

### 2. Update the Documents UI

Add a paid/free branch in `documents.md`:

- **Free:** retain the current View and Download buttons.
- **Paid:** show a “Paid document” badge, optional “MSRP $19.99,” and a **Buy with Stripe** button.
- Do not render the original PDF URL for paid documents.
- The Buy button sends only the document ID to the Worker and redirects to the returned Stripe Checkout URL.

Add static success, cancellation, and purchase/download pages. The success page should handle the short delay between Stripe redirecting the customer and the webhook being processed.

### 3. Implement the purchase flow

1. The browser calls `POST /api/checkout` with `{ documentId }`.
2. The Worker:
   - Rejects unknown or free document IDs.
   - Looks up the server-controlled Stripe Price ID.
   - Creates a one-time Stripe Checkout Session.
   - Sets success and cancellation URLs.
   - Adds the document ID to server-created Stripe metadata.
3. Stripe collects the customer’s email and payment details.
4. Stripe calls `POST /api/stripe/webhook`.
5. The Worker verifies the signature against the **raw request body**, then handles:
   - `checkout.session.completed`, only when payment is confirmed.
   - `checkout.session.async_payment_succeeded`.
   - `checkout.session.async_payment_failed`.
6. A successful payment creates or updates the purchase in D1 and queues the recovery email.
7. Duplicate webhook deliveries must not create duplicate purchases or entitlements.

The success page may query purchase status using the Stripe Checkout Session ID, but a query parameter alone must never grant access. The Worker must verify the session with Stripe or find the webhook-created paid purchase.

### 4. Deliver protected documents

Use two levels of access:

- **Recovery URL:** a long-lived, revocable link containing a cryptographically random token. Store only its hash in D1 and email the link to the customer.
- **File URL:** a short-lived signed URL generated by the recovery page, valid for only a few minutes.

When the file URL is requested, the Worker:

1. Verifies its signature and expiration.
2. Confirms the purchase is still entitled to the document.
3. Retrieves the PDF through the private R2 binding.
4. Streams the response without buffering the entire PDF.
5. Sends appropriate download and `Cache-Control: private, no-store` headers.

Do not enable public access on the R2 bucket. An expired file URL should be renewable through the recovery page.

D1 should record at least:

- Document ID and Stripe Price ID.
- Checkout Session and Payment Intent IDs, with uniqueness constraints.
- Customer email.
- Payment/entitlement status.
- Amount paid and currency.
- Recovery-token hash.
- Purchase, update, refund, and revocation timestamps.

Store processed Stripe event IDs separately for webhook idempotency.

### 5. Add operational and legal requirements

- Store Stripe secret keys, webhook secrets, and URL-signing secrets as **Worker secrets**, never in Jekyll configuration or Git.
- Use separate Stripe test/live Price IDs, secrets, webhook endpoints, and Cloudflare environments.
- Enable structured Workers logs and traces, excluding access tokens and sensitive customer data.
