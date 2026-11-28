# Tag documents as paid

The Documents page reads [`_data/documents.yml`](../_data/documents.yml). Entries without `payment_required` (or with `payment_required: false`) remain free and continue to use their public `file` links. No current catalog entries are paid.

Before publishing a paid document, configure the separate Stripe test and live environments as described in [Configure Stripe](./README-stripe-configuration.md).

## 1. Create prices and update the catalog

Create an active, positive, one-time USD Stripe Price in **each** mode. In `_data/documents.yml`, add or update the entry:

```yaml
- id: example-paid-guide
  title: Example Paid Guide
  description: A premium guide.
  payment_required: true
  stripe_price_id: price_liveExample123
  msrp: "19.99"
```

Replace the example Price ID with the actual **live** Price ID. The fields mean:

- `id`: stable, unique among paid documents; use lowercase letters and digits separated by single hyphens. Keep it stable across updates.
- `payment_required`: the boolean `true`, not a quoted string.
- `stripe_price_id`: live Stripe Price ID, beginning with `price_`. The backend, not the browser, chooses the price.
- `msrp`: optional, quoted USD amount with two decimal places. It is labelled MSRP and does not control the checkout price; omit it if not applicable.
- Do **not** set `file` on a paid entry. Paid cards show a purchase button rather than public View and Download links.

All entries belong to the same YAML list. Preserve the existing free entries unless intentionally changing them.

## 2. Add the private mapping

Add a matching entry to [`worker/private-documents.json`](../worker/private-documents.json), preserving other entries:

```json
{
  "example-paid-guide": {
    "object_key": "guides/example-paid-guide.pdf",
    "test_stripe_price_id": "price_testExample123"
  }
}
```

Use the actual **test-mode** Price ID. `object_key` is the exact key inside R2, not a URL; staging and production use separate buckets but the same key. The file is a server-side mapping and must not contain credentials. Every mapping must correspond to a paid catalog entry. Deployment generates the Worker catalog from both files: staging selects the test Price ID, and production selects the live Price ID.

## 3. Upload the PDF privately

Upload the PDF under the configured object key to both private R2 buckets. For example, from `worker/`, replacing the local file path as needed:

```sh
npx wrangler r2 object put boundless-paid-documents-staging/guides/example-paid-guide.pdf --file /path/to/example-paid-guide.pdf --content-type application/pdf --remote --env staging
npx wrangler r2 object put boundless-paid-documents/guides/example-paid-guide.pdf --file /path/to/example-paid-guide.pdf --content-type application/pdf --remote --env ""
```

These commands upload to remote buckets; confirm the target and file before running them. Never put paid PDFs under `assets/documents/`, commit them to the repository, or expose them through a public bucket. If a PDF has already been published, removing its catalog link does not make previously published copies, Git history, caches, or downloaded copies private. Use a new private file or assess exposure before selling it.

## 4. Validate and publish

From `worker/`, run:

```sh
npm run typecheck
npm test
npm run dry-run:staging
npm run dry-run
```

The catalog generator checks paid IDs, Price ID formats, MSRP format, and the private mappings; it does not verify that Stripe Prices or R2 objects actually exist. From the repository root, build the Jekyll site with `bundle exec jekyll build`. Deploy the staging Worker and matching staging site, then test checkout and recovery as described in the [Stripe guide](./README-stripe-configuration.md). Deploy the production Worker and matching site only when the live price and private PDF are ready.

Deploy the Worker whenever catalog or private mapping values change, and rebuild and publish the Jekyll site whenever the visible catalog changes. Coordinate these releases so the storefront does not advertise an unavailable paid document.
