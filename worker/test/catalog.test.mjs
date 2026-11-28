import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../scripts/catalog.mjs";

const paid = { id: "guide", title: "Guide", payment_required: true, stripe_price_id: "price_live123", msrp: "19.99" };
const privateFiles = { guide: { object_key: "guide.pdf", test_stripe_price_id: "price_test123" } };

test("generates environment-specific prices without including free documents", () => {
  const documents = [{ title: "Free", file: "/free.pdf" }, paid];
  assert.deepEqual(createCatalog(documents, privateFiles, "live"), {
    guide: { title: "Guide", priceId: "price_live123", objectKey: "guide.pdf" }
  });
  assert.equal(createCatalog(documents, privateFiles, "test").guide.priceId, "price_test123");
});

test("rejects public paid files, malformed MSRP, duplicate IDs and missing test prices", () => {
  assert.throws(() => createCatalog([{ ...paid, file: "/public.pdf" }], privateFiles, "live"), /public file/);
  assert.throws(() => createCatalog([{ ...paid, msrp: 19.99 }], privateFiles, "live"), /msrp/);
  assert.throws(() => createCatalog([paid, paid], privateFiles, "live"), /duplicate/);
  assert.throws(() => createCatalog([paid], { guide: { object_key: "guide.pdf" } }, "test"), /test Stripe Price/);
});
