import Stripe from "stripe";
import catalogData from "./catalog.generated.json";
import { decryptToken, encryptToken, hash, randomToken, signDownload, verifyDownload } from "./security";

type WorkerEnv = Env & {
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  TOKEN_ENCRYPTION_KEY: string;
  DOWNLOAD_SIGNING_KEY: string;
  PAYMENT_LINK_URL?: string;
};

type CatalogDocument = { title: string; priceId: string | null; objectKey: string };
const catalog: Record<string, CatalogDocument> = catalogData;
type Intent = {
  session_id: string;
  document_id: string;
  title: string;
  object_key: string;
  price_id: string;
  status: string;
  success_expires_at: number;
};
type Purchase = { id: string; email: string; title: string; object_key: string; status: string };

function stripeClient(env: WorkerEnv): Stripe {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Missing Stripe secret key");
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
}

function json(data: object, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }
  });
}

function configuredOrigins(env: WorkerEnv): string[] {
  return [env.SITE_URL, env.API_URL].map((url) => new URL(url).origin);
}

function originAllowed(request: Request, env: WorkerEnv): boolean {
  const origin = request.headers.get("Origin");
  return !origin || configuredOrigins(env).includes(origin);
}

function withCors(response: Response, request: Request, env: WorkerEnv): Response {
  const origin = request.headers.get("Origin");
  if (origin && configuredOrigins(env).includes(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Vary", "Origin");
  }
  return response;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get("Content-Length")) > limit) throw new HttpError(413, "Request too large");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new HttpError(413, "Request too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Expected application/json");
  }
  let data: unknown;
  try { data = JSON.parse(await readBody(request, 8192)); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "Invalid request");
  return data as Record<string, unknown>;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function now(): number { return Math.floor(Date.now() / 1000); }

function paymentLinkUrl(env: WorkerEnv): string | null {
  const value = env.PAYMENT_LINK_URL?.trim();
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hostname !== "buy.stripe.com" || url.pathname === "/") {
    throw new Error("PAYMENT_LINK_URL must be a Stripe Payment Link on buy.stripe.com");
  }
  return value;
}

async function checkout(request: Request, env: WorkerEnv): Promise<Response> {
  const data = await readJson(request);
  const id = data.documentId;
  if (typeof id !== "string" || !Object.hasOwn(catalog, id)) throw new HttpError(400, "Unknown paid document");
  const document = catalog[id];
  if (!document.priceId) {
    const link = paymentLinkUrl(env);
    if (link) {
      // Shared Payment Link mode: the link holds the authoritative price and the
      // document is identified by client_reference_id in the completion webhook.
      const url = new URL(link);
      url.searchParams.set("client_reference_id", id);
      return json({ checkoutUrl: url.href });
    }
    throw new Error("Paid document has no Stripe Price and no Payment Link is configured");
  }
  const stripe = stripeClient(env);
  const price = await stripe.prices.retrieve(document.priceId);
  if (!price.active || price.currency !== "usd" || price.type !== "one_time" || price.unit_amount === null || price.unit_amount <= 0) {
    throw new Error("Configured Stripe Price is not an active, positive one-time USD price");
  }
  const successToken = randomToken();
  const base = env.SITE_URL.replace(/\/$/, "");
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [{ price: document.priceId, quantity: 1 }],
    client_reference_id: id,
    metadata: { document_id: id },
    adaptive_pricing: { enabled: false },
    success_url: `${base}/purchase/success/?session_id={CHECKOUT_SESSION_ID}#${successToken}`,
    cancel_url: `${base}/purchase/cancelled/`
  });
  if (!session.url) throw new Error("Stripe did not return a Checkout URL");
  await env.DB.prepare(
    "INSERT INTO checkout_intents (session_id, document_id, title, object_key, price_id, success_token_hash, success_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(session.id, id, document.title, document.objectKey, document.priceId, await hash(successToken), now() + 172800, now()).run();
  return json({ checkoutUrl: session.url });
}

async function processPaidSession(sessionId: string, eventId: string, env: WorkerEnv): Promise<void> {
  const session = await stripeClient(env).checkout.sessions.retrieve(sessionId, { expand: ["line_items"] });
  if (session.payment_status !== "paid") return;
  const intent = await env.DB.prepare("SELECT * FROM checkout_intents WHERE session_id = ?").bind(sessionId).first<Intent>();
  const item = session.line_items?.data;
  const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  const email = session.customer_details?.email;
  let title: string;
  let objectKey: string;
  if (intent && intent.success_expires_at !== 0) {
    if (
      session.mode !== "payment" || session.currency !== "usd" || session.client_reference_id !== intent.document_id ||
      session.metadata?.document_id !== intent.document_id || !item || item.length !== 1 ||
      item[0].price?.id !== intent.price_id || item[0].quantity !== 1 ||
      !paymentIntent || !email || session.amount_total === null
    ) throw new Error("Paid Stripe session does not match the checkout intent");
    title = intent.title;
    objectKey = intent.object_key;
  } else {
    // Payment Link session: Stripe created the Checkout Session from the shared
    // Payment Link, so the document comes from client_reference_id.
    // success_expires_at is 0 on intents materialized by an earlier attempt.
    const documentId = typeof session.client_reference_id === "string" ? session.client_reference_id : "";
    const document = Object.hasOwn(catalog, documentId) ? catalog[documentId] : undefined;
    const itemPriceId = item?.length === 1 ? item[0].price?.id : undefined;
    if (
      session.mode !== "payment" || session.currency !== "usd" || !document || document.priceId !== null ||
      !item || item.length !== 1 || item[0].quantity !== 1 || typeof itemPriceId !== "string" ||
      !paymentIntent || !email || session.amount_total === null
    ) throw new Error("Paid Payment Link session does not match the paid document catalog");
    title = document.title;
    objectKey = document.objectKey;
    if (!intent) {
      // purchases reference checkout_intents, so materialize the intent row now;
      // the empty token hash and zero expiry disable the success-token path.
      await env.DB.prepare(
        "INSERT INTO checkout_intents (session_id, document_id, title, object_key, price_id, success_token_hash, success_expires_at, status, created_at) VALUES (?, ?, ?, ?, ?, '', 0, 'pending', ?)"
      ).bind(sessionId, documentId, document.title, document.objectKey, itemPriceId, now()).run();
    }
  }

  const purchaseId = crypto.randomUUID();
  const token = randomToken();
  const tokenHash = await hash(token);
  const encryptedToken = await encryptToken(token, env.TOKEN_ENCRYPTION_KEY);
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO purchases (id, session_id, payment_intent_id, email, amount, currency, recovery_token_hash, status, created_at, updated_at, refunded_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM revoked_payments WHERE payment_intent_id = ?) THEN 'revoked' ELSE 'paid' END, ?, ?,
       (SELECT refunded_at FROM refunded_payments WHERE payment_intent_id = ?),
       (SELECT revoked_at FROM revoked_payments WHERE payment_intent_id = ?))
       ON CONFLICT(session_id) DO NOTHING`
    ).bind(purchaseId, sessionId, paymentIntent, email, session.amount_total, session.currency, tokenHash, paymentIntent, timestamp, timestamp, paymentIntent, paymentIntent),
    env.DB.prepare(
      `INSERT INTO email_outbox (purchase_id, encrypted_token)
       SELECT id, ? FROM purchases WHERE session_id = ?
       AND NOT EXISTS (SELECT 1 FROM revoked_payments WHERE payment_intent_id = purchases.payment_intent_id)
       ON CONFLICT(purchase_id) DO NOTHING`
    ).bind(encryptedToken, sessionId),
    env.DB.prepare(
      "UPDATE checkout_intents SET status = COALESCE((SELECT status FROM purchases WHERE session_id = ?), status) WHERE session_id = ?"
    ).bind(sessionId, sessionId),
    env.DB.prepare(
      "INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)"
    ).bind(eventId, timestamp)
  ]);

  const existing = await env.DB.prepare(
    `SELECT p.id, p.status, o.purchase_id AS outbox_id, o.sent_at
     FROM purchases p
     LEFT JOIN email_outbox o ON o.purchase_id = p.id
     WHERE p.session_id = ?`
  ).bind(sessionId).first<{ id: string; status: string; outbox_id: string | null; sent_at: number | null }>();
  if (existing?.status === "paid" && !existing.outbox_id) {
    throw new Error("Paid purchase is missing its recovery email outbox record");
  }
  if (existing?.status === "paid" && existing.outbox_id && existing.sent_at === null) {
    try {
      await env.EMAIL_QUEUE.send({ purchaseId: existing.id });
    } catch (error) {
      throw error;
    }
  }
}

async function revoke(paymentIntentId: string, eventId: string, env: WorkerEnv): Promise<void> {
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO revoked_payments (payment_intent_id, revoked_at) VALUES (?, ?)").bind(paymentIntentId, timestamp),
    env.DB.prepare("UPDATE purchases SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE payment_intent_id = ?").bind(timestamp, timestamp, paymentIntentId),
    env.DB.prepare("UPDATE checkout_intents SET status = 'revoked' WHERE session_id IN (SELECT session_id FROM purchases WHERE payment_intent_id = ?)").bind(paymentIntentId),
    env.DB.prepare("INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)").bind(eventId, timestamp)
  ]);
}

async function refund(paymentIntentId: string, charge: Stripe.Charge, eventId: string, env: WorkerEnv): Promise<void> {
  const timestamp = now();
  const amount = charge.amount;
  const refunded = charge.amount_refunded;
  const fullRefund = charge.refunded === true || (typeof amount === "number" && typeof refunded === "number" && refunded >= amount && amount > 0);
  if (fullRefund) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO revoked_payments (payment_intent_id, revoked_at) VALUES (?, ?)").bind(paymentIntentId, timestamp),
      env.DB.prepare(
        "UPDATE purchases SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), refunded_at = COALESCE(refunded_at, ?), updated_at = ? WHERE payment_intent_id = ?"
      ).bind(timestamp, timestamp, timestamp, paymentIntentId),
      env.DB.prepare("UPDATE checkout_intents SET status = 'revoked' WHERE session_id IN (SELECT session_id FROM purchases WHERE payment_intent_id = ?)").bind(paymentIntentId),
      env.DB.prepare("INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)").bind(eventId, timestamp)
    ]);
    return;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE purchases SET refunded_at = COALESCE(refunded_at, ?), updated_at = ? WHERE payment_intent_id = ?").bind(timestamp, timestamp, paymentIntentId),
    env.DB.prepare("INSERT OR IGNORE INTO refunded_payments (payment_intent_id, refunded_at) VALUES (?, ?)").bind(paymentIntentId, timestamp),
    env.DB.prepare("INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)").bind(eventId, timestamp)
  ]);
}

async function dispute(paymentIntentId: string, eventId: string, env: WorkerEnv): Promise<void> {
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO revoked_payments (payment_intent_id, revoked_at) VALUES (?, ?)").bind(paymentIntentId, timestamp),
    env.DB.prepare("UPDATE purchases SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE payment_intent_id = ?").bind(timestamp, timestamp, paymentIntentId),
    env.DB.prepare("UPDATE checkout_intents SET status = 'revoked' WHERE session_id IN (SELECT session_id FROM purchases WHERE payment_intent_id = ?)").bind(paymentIntentId),
    env.DB.prepare("INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)").bind(eventId, timestamp)
  ]);
}

function objectId(value: string | { id: string } | null): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

async function webhook(request: Request, env: WorkerEnv): Promise<Response> {
  const signature = request.headers.get("Stripe-Signature");
  if (!env.STRIPE_WEBHOOK_SECRET) throw new Error("Missing Stripe webhook secret");
  if (!signature) throw new HttpError(400, "Missing webhook signature");
  const body = await readBody(request, 262144);
  let event: Stripe.Event;
  try {
    event = await stripeClient(env).webhooks.constructEventAsync(body, signature, env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider());
  } catch {
    throw new HttpError(400, "Invalid webhook signature or payload");
  }
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      await processPaidSession(event.data.object.id, event.id, env);
      break;
    case "checkout.session.async_payment_failed":
      await env.DB.batch([
        env.DB.prepare("UPDATE checkout_intents SET status = 'failed' WHERE session_id = ? AND status = 'pending'").bind(event.data.object.id),
        env.DB.prepare("INSERT OR IGNORE INTO stripe_events (event_id, created_at) VALUES (?, ?)").bind(event.id, now())
      ]);
      break;
    case "charge.refunded": {
      const charge = event.data.object;
      const paymentIntentId = objectId(charge.payment_intent);
      if (!paymentIntentId) throw new Error("Refunded charge has no payment intent");
      await refund(paymentIntentId, charge, event.id, env);
      break;
    }
    case "charge.dispute.created": {
      const paymentIntentId = objectId(event.data.object.payment_intent);
      if (!paymentIntentId) throw new Error("Dispute has no payment intent");
      await dispute(paymentIntentId, event.id, env);
      break;
    }
  }
  return json({ received: true });
}

async function downloadUrl(purchaseId: string, env: WorkerEnv): Promise<string> {
  const token = await signDownload(purchaseId, env.DOWNLOAD_SIGNING_KEY);
  return `${env.API_URL.replace(/\/$/, "")}/api/download?token=${encodeURIComponent(token)}`;
}

async function purchaseStatus(request: Request, env: WorkerEnv): Promise<Response> {
  const data = await readJson(request);
  if (typeof data.sessionId !== "string" || !/^cs_(?:test|live)_[A-Za-z0-9]+$/.test(data.sessionId)) {
    throw new HttpError(400, "Invalid purchase credentials");
  }
  if (data.token === undefined) {
    // Payment Link sessions have no per-click success token; report status only
    // and never return a download URL without the emailed recovery token.
    const row = await env.DB.prepare(
      `SELECT i.status, p.id AS purchase_id FROM checkout_intents i
       LEFT JOIN purchases p ON p.session_id = i.session_id AND p.status = 'paid'
       WHERE i.session_id = ?`
    ).bind(data.sessionId).first<{ status: string; purchase_id: string | null }>();
    if (!row) return json({ status: "pending" });
    if (row.purchase_id) return json({ status: "paid" });
    return json({ status: row.status });
  }
  if (!validToken(data.token)) {
    throw new HttpError(400, "Invalid purchase credentials");
  }
  const row = await env.DB.prepare(
    `SELECT i.status, p.id AS purchase_id FROM checkout_intents i
     LEFT JOIN purchases p ON p.session_id = i.session_id AND p.status = 'paid'
     WHERE i.session_id = ? AND i.success_token_hash = ? AND i.success_expires_at > ?`
  ).bind(data.sessionId, await hash(data.token), now()).first<{ status: string; purchase_id: string | null }>();
  if (!row) throw new HttpError(403, "Purchase link is invalid or expired; use the recovery email");
  if (row.status === "paid" && row.purchase_id) return json({ status: "paid", downloadUrl: await downloadUrl(row.purchase_id, env) });
  return json({ status: row.status });
}

async function recovery(request: Request, env: WorkerEnv): Promise<Response> {
  const data = await readJson(request);
  if (!validToken(data.token)) throw new HttpError(400, "Invalid recovery link");
  const purchase = await env.DB.prepare(
    "SELECT id FROM purchases WHERE recovery_token_hash = ? AND status = 'paid'"
  ).bind(await hash(data.token)).first<{ id: string }>();
  if (!purchase) throw new HttpError(403, "Recovery link is invalid or access has been revoked");
  return json({ downloadUrl: await downloadUrl(purchase.id, env) });
}

async function download(request: Request, env: WorkerEnv): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token");
  if (!token || token.length > 200) throw new HttpError(403, "Invalid download link");
  const id = await verifyDownload(token, env.DOWNLOAD_SIGNING_KEY);
  if (!id) throw new HttpError(403, "Download link is invalid or expired");
  const purchase = await env.DB.prepare(
    `SELECT p.id, p.email, p.status, i.title, i.object_key FROM purchases p
     JOIN checkout_intents i ON i.session_id = p.session_id WHERE p.id = ? AND p.status = 'paid'`
  ).bind(id).first<Purchase>();
  if (!purchase) throw new HttpError(403, "Access has been revoked");
  const object = await env.DOCUMENTS.get(purchase.object_key);
  if (!object) throw new Error("Paid document is missing from private storage");
  const extension = purchase.object_key.match(/\.[A-Za-z0-9]+$/)?.[0] ?? ".pdf";
  const filename = `${purchase.title.replace(/[^A-Za-z0-9 _-]/g, "").trim() || "document"}${extension}`;
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function sendRecoveryEmail(purchaseId: string, env: WorkerEnv): Promise<void> {
  const timestamp = now();
  const claimed = await env.DB.prepare(
    `UPDATE email_outbox SET lease_until = ? WHERE purchase_id = ? AND sent_at IS NULL
     AND (lease_until IS NULL OR lease_until < ?) RETURNING encrypted_token`
  ).bind(timestamp + 120, purchaseId, timestamp).first<{ encrypted_token: string | null }>();
  if (!claimed) {
    const pending = await env.DB.prepare("SELECT sent_at FROM email_outbox WHERE purchase_id = ?").bind(purchaseId).first<{ sent_at: number | null }>();
    if (pending && pending.sent_at === null) throw new Error("Email delivery is already being attempted");
    if (pending) return;
    const purchaseState = await env.DB.prepare(
      "SELECT status FROM purchases WHERE id = ?"
    ).bind(purchaseId).first<{ status: string }>();
    if (!purchaseState) throw new Error("Email purchase not found");
    if (purchaseState.status === "paid") throw new Error("Paid purchase is missing its recovery email outbox record");
    return;
  }
  try {
    const purchase = await env.DB.prepare(
      `SELECT p.id, p.email, p.status, i.title, i.object_key FROM purchases p
       JOIN checkout_intents i ON i.session_id = p.session_id WHERE p.id = ?`
    ).bind(purchaseId).first<Purchase>();
    if (!purchase) throw new Error("Email purchase not found");
    if (purchase.status === "paid") {
      if (!claimed.encrypted_token) throw new Error("Missing encrypted recovery token");
      const token = await decryptToken(claimed.encrypted_token, env.TOKEN_ENCRYPTION_KEY);
      const url = `${env.SITE_URL.replace(/\/$/, "")}/purchase/download/#${token}`;
      const text = `Thank you for your purchase. Open this private link to access your document:\n\n${url}\n\nKeep this link safe.`;
      await env.EMAIL.send({
        from: env.EMAIL_FROM,
        to: purchase.email,
        subject: "Your document download",
        text,
        html: `<p>Thank you for your purchase.</p><p><a href="${url}">Access your document</a></p><p>Keep this link safe.</p>`
      });
    }
    await env.DB.prepare("UPDATE email_outbox SET sent_at = ?, encrypted_token = NULL, lease_until = NULL WHERE purchase_id = ?").bind(now(), purchaseId).run();
  } catch (error) {
    await env.DB.prepare("UPDATE email_outbox SET lease_until = NULL WHERE purchase_id = ? AND sent_at IS NULL").bind(purchaseId).run();
    throw error;
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/api/stripe/webhook" && request.method === "POST") return await webhook(request, env);
      if (!originAllowed(request, env)) throw new HttpError(403, "Origin not allowed");
      if (request.method === "OPTIONS") {
        return withCors(new Response(null, { status: 204, headers: {
          "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Cache-Control": "no-store"
        } }), request, env);
      }
      let response: Response;
      if (path === "/api/checkout" && request.method === "POST") response = await checkout(request, env);
      else if (path === "/api/purchase-status" && request.method === "POST") response = await purchaseStatus(request, env);
      else if (path === "/api/recovery" && request.method === "POST") response = await recovery(request, env);
      else if (path === "/api/download" && request.method === "GET") response = await download(request, env);
      else throw new HttpError(404, "Not found");
      return withCors(response, request, env);
    } catch (error) {
      if (error instanceof HttpError) return withCors(json({ error: error.message }, error.status), request, env);
      console.error(JSON.stringify({
        event: "paid_documents_error",
        path: new URL(request.url).pathname,
        error: error instanceof Error ? error.name : "unknown"
      }));
      return withCors(json({ error: "The service could not complete your request. Please try again or contact support." }, 500), request, env);
    }
  },
  async queue(batch: MessageBatch<{ purchaseId: string }>, env: WorkerEnv): Promise<void> {
    for (const message of batch.messages) {
      try {
        await sendRecoveryEmail(message.body.purchaseId, env);
        message.ack();
      } catch (error) {
        console.error(JSON.stringify({ event: "recovery_email_failed", error: error instanceof Error ? error.name : "unknown" }));
        message.retry({ delaySeconds: 120 });
      }
    }
  }
} satisfies ExportedHandler<WorkerEnv, { purchaseId: string }>;
