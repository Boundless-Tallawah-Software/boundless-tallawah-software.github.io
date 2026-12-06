export function createCatalog(documents, privateDocuments, mode) {
  if (!["live", "test"].includes(mode)) throw new Error("CATALOG_MODE must be live or test");
  if (!Array.isArray(documents)) throw new Error("documents.yml must contain a list");
  if (!privateDocuments || typeof privateDocuments !== "object" || Array.isArray(privateDocuments)) {
    throw new Error("private-documents.json must contain an object");
  }
  const catalog = {};
  const ids = new Set();
  for (const document of documents) {
    if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("Each document must be an object");
    if (document.payment_required !== undefined && typeof document.payment_required !== "boolean") {
      throw new Error("payment_required must be a boolean");
    }
    if (!document.payment_required) continue;
    const { id, title, stripe_price_id: priceId, price, msrp } = document;
    if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)) {
      throw new Error(`Invalid or duplicate paid document id: ${id}`);
    }
    ids.add(id);
    if (typeof title !== "string" || !title.trim()) throw new Error(`${id}: title is required`);
    if (document.file) throw new Error(`${id}: paid documents must not have a public file`);
    if (priceId !== undefined && (typeof priceId !== "string" || !/^price_[A-Za-z0-9]+$/.test(priceId))) {
      throw new Error(`${id}: stripe_price_id must be a valid Stripe Price ID when present`);
    }
    if (typeof price !== "string" || !/^(?:0|[1-9]\d*)\.\d{2}$/.test(price)) {
      throw new Error(`${id}: price must be a quoted USD amount such as "19.99"`);
    }
    if (msrp !== undefined && (typeof msrp !== "string" || !/^(?:0|[1-9]\d*)\.\d{2}$/.test(msrp))) {
      throw new Error(`${id}: msrp must be a quoted USD amount such as "19.99"`);
    }
    const privateDocument = privateDocuments[id];
    if (!privateDocument || typeof privateDocument.object_key !== "string" || !privateDocument.object_key.trim()) {
      throw new Error(`${id}: add object_key to worker/private-documents.json`);
    }
    // Paid documents without a stripe_price_id are fulfilled through the shared
    // Stripe Payment Link configured as PAYMENT_LINK_URL; the link holds the price.
    const selectedPrice = priceId === undefined
      ? null
      : mode === "test" ? privateDocument.test_stripe_price_id : priceId;
    if (selectedPrice !== null && (typeof selectedPrice !== "string" || !/^price_[A-Za-z0-9]+$/.test(selectedPrice))) {
      throw new Error(`${id}: a valid ${mode} Stripe Price ID is required`);
    }
    catalog[id] = { title, priceId: selectedPrice, objectKey: privateDocument.object_key };
  }
  for (const id of Object.keys(privateDocuments)) {
    if (!ids.has(id)) throw new Error(`${id}: private document has no paid catalog entry`);
  }
  return catalog;
}
