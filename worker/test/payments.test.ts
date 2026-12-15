import { env } from "cloudflare:workers";
import { applyD1Migrations, reset } from "cloudflare:test";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { hash, randomToken, signDownload } from "../src/security";

vi.mock("../src/catalog.generated.json", () => ({
  default: {
    guide: { title: "Test Guide", priceId: "price_test123", objectKey: "private/guide.pdf" },
    sharedGuide: { title: "Shared Guide", priceId: null, objectKey: "private/shared-guide.pdf" }
  }
}));

import worker from "../src/index";

const webhookSecret = "whsec_test_secret";
const secret = "a".repeat(48);
const BASE = "https://www.boundless-tallawah.com";
const API_BASE = "https://boundless-tallawah.com";
const sessionId = "cs_test_abc123";
let session: Record<string, unknown>;
let successUrl: string;
let queue: ReturnType<typeof vi.fn>;
let email: ReturnType<typeof vi.fn>;
let price: Record<string, unknown>;

const testEnv = (overrides: Record<string, unknown> = {}) => ({
  ...env,
  STRIPE_SECRET_KEY: "sk_test_example",
  STRIPE_WEBHOOK_SECRET: webhookSecret,
  TOKEN_ENCRYPTION_KEY: secret,
  DOWNLOAD_SIGNING_KEY: secret,
  PAYMENT_LINK_URL: "",
  EMAIL_QUEUE: { send: queue },
  EMAIL: { send: email },
  ...overrides
});

function post(path: string, body: object): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify(body)
  });
}

async function call(path: string, body: object, overrides: Record<string, unknown> = {}): Promise<Response> {
  return worker.fetch(post(path, body), testEnv(overrides));
}

async function sendEvent(type: string, object: object, eventId = "evt_123"): Promise<Response> {
  const body = JSON.stringify({ id: eventId, type, data: { object } });
  const timestamp = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  const hex = [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return worker.fetch(new Request(`${BASE}/api/stripe/webhook`, {
    method: "POST",
    headers: { "Stripe-Signature": `t=${timestamp},v1=${hex}` },
    body
  }), testEnv());
}

async function startCheckout(): Promise<string> {
  const response = await call("/api/checkout", { documentId: "guide", price: 1 });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ checkoutUrl: "https://checkout.stripe.com/test" });
  return new URL(successUrl).hash.slice(1);
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  queue = vi.fn().mockResolvedValue({});
  email = vi.fn().mockResolvedValue({ messageId: "message" });
  price = { id: "price_test123", active: true, currency: "usd", type: "one_time", unit_amount: 1999 };
  successUrl = "";
  session = {
    id: sessionId,
    object: "checkout.session",
    payment_status: "paid",
    mode: "payment",
    currency: "usd",
    client_reference_id: "guide",
    metadata: { document_id: "guide" },
    line_items: { object: "list", data: [{ price: { id: "price_test123" }, quantity: 1 }] },
    payment_intent: "pi_123",
    customer_details: { email: "customer@example.com" },
    amount_total: 1999
  };
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/prices/price_test123") {
      return Response.json(price);
    }
    if (url.pathname === "/v1/checkout/sessions" && init.method === "POST") {
      const params = new URLSearchParams(init.body);
      expect(params.get("line_items[0][price]")).toBe("price_test123");
      expect(params.get("line_items[0][quantity]")).toBe("1");
      successUrl = params.get("success_url");
      return Response.json({ id: sessionId, url: "https://checkout.stripe.com/test" });
    }
    if (url.pathname === `/v1/checkout/sessions/${sessionId}`) return Response.json(session);
    throw new Error(`Unexpected Stripe request: ${url.pathname}`);
  }));
});

afterEach(() => vi.unstubAllGlobals());

describe("paid documents", () => {
  it("only creates sessions for configured documents with a server-controlled USD price", async () => {
    expect((await call("/api/checkout", { documentId: "free-document" })).status).toBe(400);
    await startCheckout();
    expect(successUrl).toContain("session_id={CHECKOUT_SESSION_ID}#");
  });

  it("returns the shared Payment Link with the document as client_reference_id when configured", async () => {
    const response = await call("/api/checkout", { documentId: "sharedGuide" }, { PAYMENT_LINK_URL: "https://buy.stripe.com/test_abc" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ checkoutUrl: "https://buy.stripe.com/test_abc?client_reference_id=sharedGuide" });
  });

  it("uses a per-document Price instead of the shared Payment Link", async () => {
    const response = await call("/api/checkout", { documentId: "guide" }, { PAYMENT_LINK_URL: "https://buy.stripe.com/test_abc" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ checkoutUrl: "https://checkout.stripe.com/test" });
    expect(successUrl).toContain("session_id={CHECKOUT_SESSION_ID}#");
  });

  it("rejects a configured Payment Link outside buy.stripe.com", async () => {
    expect((await call("/api/checkout", { documentId: "sharedGuide" }, { PAYMENT_LINK_URL: "https://attacker.example/pay" })).status).toBe(500);
    expect((await call("/api/checkout", { documentId: "sharedGuide" }, { PAYMENT_LINK_URL: "http://buy.stripe.com/test_abc" })).status).toBe(500);
  });

  it("accepts www and bare storefront origins on the configured API origin", async () => {
    for (const origin of [BASE, API_BASE]) {
      const response = await worker.fetch(new Request(`${API_BASE}/api/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ documentId: "sharedGuide" })
      }), testEnv({ API_URL: API_BASE, PAYMENT_LINK_URL: "https://buy.stripe.com/test_abc" }));
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    }

    const preflight = await worker.fetch(new Request(`${API_BASE}/api/checkout`, {
      method: "OPTIONS",
      headers: { Origin: BASE, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
    }), testEnv({ API_URL: API_BASE }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(BASE);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");

    const rejected = await worker.fetch(new Request(`${API_BASE}/api/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
      body: JSON.stringify({ documentId: "guide" })
    }), testEnv({ API_URL: API_BASE }));
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("fulfills payment-link sessions from client_reference_id and reports status without a token", async () => {
    session.client_reference_id = "sharedGuide";
    await env.DOCUMENTS.put("private/shared-guide.pdf", "PDF content");
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    const intent = await env.DB.prepare(
      "SELECT success_expires_at, success_token_hash, status FROM checkout_intents WHERE session_id = ?"
    ).bind(sessionId).first<{ success_expires_at: number; success_token_hash: string; status: string }>();
    expect(intent?.success_expires_at).toBe(0);
    expect(intent?.success_token_hash).toBe("");
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "paid" });
    expect((await (await call("/api/purchase-status", { sessionId })).json()).downloadUrl).toBeUndefined();

    const purchaseId = queue.mock.calls[0][0].purchaseId;
    const message = { body: { purchaseId }, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] }, testEnv());
    expect(email).toHaveBeenCalledOnce();
    const recoveryUrl = new URL(email.mock.calls[0][0].text.match(/https:\/\/\S+/)[0]);
    expect(recoveryUrl.origin).toBe(BASE);
    const recoveryToken = recoveryUrl.hash.slice(1);
    const recovery = await (await call("/api/recovery", { token: recoveryToken })).json();
    expect(new URL(recovery.downloadUrl).origin).toBe(API_BASE);
    const file = await worker.fetch(new Request(recovery.downloadUrl), testEnv());
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("PDF content");
  });

  it("does not fulfill a per-document Price through the shared Payment Link", async () => {
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(500);
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "pending" });
    expect(queue).not.toHaveBeenCalled();
  });

  it("does not fulfill a payment-link session with an unknown client_reference_id", async () => {
    session.client_reference_id = "not-in-catalog";
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(500);
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "pending" });
    expect(queue).not.toHaveBeenCalled();
  });

  it("reports pending and failed payment-link sessions without a token", async () => {
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "pending" });
    session.payment_status = "unpaid";
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "pending" });
    session.payment_status = "paid";
    expect((await sendEvent("checkout.session.async_payment_failed", { id: sessionId }, "evt_failed")).status).toBe(200);
    expect(await (await call("/api/purchase-status", { sessionId })).json()).toEqual({ status: "pending" });
    expect(queue).not.toHaveBeenCalled();
  });

  it("does not create Checkout Sessions for non-USD or inactive prices", async () => {
    price.currency = "eur";
    expect((await call("/api/checkout", { documentId: "guide" })).status).toBe(500);
    price.currency = "usd";
    price.active = false;
    expect((await call("/api/checkout", { documentId: "guide" })).status).toBe(500);
    expect(successUrl).toBe("");
  });

  it("rejects forged webhooks and does not fulfill unpaid asynchronous payments", async () => {
    const token = await startCheckout();
    const invalid = await worker.fetch(new Request(`${BASE}/api/stripe/webhook`, {
      method: "POST", headers: { "Stripe-Signature": "bad" }, body: "{}"
    }), testEnv());
    expect(invalid.status).toBe(400);
    session.payment_status = "unpaid";
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "pending" });
    expect(queue).not.toHaveBeenCalled();
    expect((await sendEvent("checkout.session.async_payment_failed", { id: sessionId }, "evt_failed")).status).toBe(200);
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "failed" });
  });

  it("does not grant access if the paid session line item differs from the intended price", async () => {
    const token = await startCheckout();
    session.line_items = { object: "list", data: [{ price: { id: "price_wrong" }, quantity: 1 }] };
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(500);
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "pending" });
    expect(queue).not.toHaveBeenCalled();
  });

  it("fulfills idempotently, sends recovery email, streams the file and revokes refunded access", async () => {
    const successToken = await startCheckout();
    await env.DOCUMENTS.put("private/guide.pdf", "PDF content");
    const event = { id: sessionId };
    expect((await sendEvent("checkout.session.completed", event)).status).toBe(200);
    expect((await sendEvent("checkout.session.completed", event)).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM purchases").first()).count).toBe(1);
    expect((await call("/api/purchase-status", { sessionId, token: randomToken() })).status).toBe(403);
    const status = await (await call("/api/purchase-status", { sessionId, token: successToken })).json();
    expect(status.status).toBe("paid");
    const file = await worker.fetch(new Request(status.downloadUrl), testEnv());
    expect(file.status).toBe(200);
    expect(file.headers.get("Cache-Control")).toBe("private, no-store");
    expect(file.headers.get("Content-Type")).toBe("application/pdf");
    expect(file.headers.get("Content-Disposition")).toBe('attachment; filename="Test Guide.pdf"');
    expect(await file.text()).toBe("PDF content");

    const purchaseId = queue.mock.calls[0][0].purchaseId;
    const message = { body: { purchaseId }, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] }, testEnv());
    expect(message.ack).toHaveBeenCalledOnce();
    expect(email).toHaveBeenCalledOnce();
    const recoveryToken = new URL(email.mock.calls[0][0].text.match(/https:\/\/\S+/)[0]).hash.slice(1);
    const saved = await env.DB.prepare("SELECT recovery_token_hash FROM purchases WHERE id = ?").bind(purchaseId).first();
    expect(saved.recovery_token_hash).toBe(await hash(recoveryToken));
    expect((await env.DB.prepare("SELECT encrypted_token FROM email_outbox WHERE purchase_id = ?").bind(purchaseId).first()).encrypted_token).toBeNull();
    expect((await call("/api/recovery", { token: recoveryToken })).status).toBe(200);
    await worker.queue({ messages: [message] }, testEnv());
    expect(email).toHaveBeenCalledOnce();

    expect((await sendEvent("charge.refunded", { refunded: true, payment_intent: "pi_123" }, "evt_refund")).status).toBe(200);
    expect((await call("/api/recovery", { token: recoveryToken })).status).toBe(403);
    expect((await worker.fetch(new Request(status.downloadUrl), testEnv())).status).toBe(403);
  });

  it("downloads ZIP purchases with their stored content type and extension", async () => {
    const successToken = await startCheckout();
    await env.DB.prepare(
      "UPDATE checkout_intents SET title = ?, object_key = ? WHERE session_id = ?"
    ).bind("Test Kit", "private/guide.zip", sessionId).run();
    await env.DOCUMENTS.put("private/guide.zip", "ZIP content", {
      httpMetadata: { contentType: "application/zip" }
    });
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);

    const status = await (await call("/api/purchase-status", { sessionId, token: successToken })).json();
    const file = await worker.fetch(new Request(status.downloadUrl), testEnv());
    expect(file.status).toBe(200);
    expect(file.headers.get("Content-Type")).toBe("application/zip");
    expect(file.headers.get("Content-Disposition")).toBe('attachment; filename="Test Kit.zip"');
    expect(await file.text()).toBe("ZIP content");
  });

  it("retries enqueue failures without creating another purchase", async () => {
    const token = await startCheckout();
    queue.mockRejectedValueOnce(new Error("queue down"));
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(500);
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM purchases").first()).count).toBe(1);
    expect((await call("/api/purchase-status", { sessionId, token })).status).toBe(200);
  });

  it("rolls back fulfillment when the recovery outbox insert fails", async () => {
    const token = await startCheckout();
    await env.DB.prepare(
      "CREATE TRIGGER fail_email_outbox BEFORE INSERT ON email_outbox BEGIN SELECT RAISE(FAIL, 'outbox failure'); END;"
    ).run();
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(500);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM purchases").first()).count).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM email_outbox").first()).count).toBe(0);
    expect(queue).not.toHaveBeenCalled();

    await env.DB.prepare("DROP TRIGGER fail_email_outbox").run();
    expect((await sendEvent("checkout.session.completed", { id: sessionId }, "evt_retry")).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM purchases").first()).count).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM email_outbox").first()).count).toBe(1);

    const purchaseId = queue.mock.calls[0][0].purchaseId;
    await worker.queue({
      messages: [{ body: { purchaseId }, ack: vi.fn(), retry: vi.fn() }]
    }, testEnv());
    expect(email).toHaveBeenCalledOnce();
  });

  it("preserves the recovery token across queue retries", async () => {
    await startCheckout();
    queue.mockRejectedValueOnce(new Error("queue down"));
    expect((await sendEvent("checkout.session.completed", { id: sessionId }, "evt_queue")).status).toBe(500);
    const before = await env.DB.prepare(
      "SELECT p.recovery_token_hash, o.encrypted_token FROM purchases p JOIN email_outbox o ON o.purchase_id = p.id"
    ).first<{ recovery_token_hash: string; encrypted_token: string }>();
    expect(before).toBeTruthy();
    expect(before.encrypted_token).toBeTruthy();

    expect((await sendEvent("checkout.session.completed", { id: sessionId }, "evt_queue_retry")).status).toBe(200);
    const after = await env.DB.prepare(
      "SELECT p.recovery_token_hash, o.encrypted_token FROM purchases p JOIN email_outbox o ON o.purchase_id = p.id"
    ).first<{ recovery_token_hash: string; encrypted_token: string }>();
    expect(after.recovery_token_hash).toBe(before.recovery_token_hash);
    expect(after.encrypted_token).toBe(before.encrypted_token);
  });

  it("retries failed email delivery without losing the recovery token", async () => {
    await startCheckout();
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    const purchaseId = queue.mock.calls[0][0].purchaseId;
    const message = { body: { purchaseId }, ack: vi.fn(), retry: vi.fn() };
    email.mockRejectedValueOnce(new Error("email unavailable"));
    await worker.queue({ messages: [message] }, testEnv());
    expect(message.retry).toHaveBeenCalledOnce();
    expect((await env.DB.prepare("SELECT encrypted_token FROM email_outbox WHERE purchase_id = ?").bind(purchaseId).first()).encrypted_token).toBeTruthy();
    await worker.queue({ messages: [message] }, testEnv());
    expect(message.ack).toHaveBeenCalledOnce();
    expect(email).toHaveBeenCalledTimes(2);
  });

  it("reports a paid purchase with a missing recovery outbox instead of acknowledging it", async () => {
    await startCheckout();
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    const purchaseId = queue.mock.calls[0][0].purchaseId;
    await env.DB.prepare("DELETE FROM email_outbox WHERE purchase_id = ?").bind(purchaseId).run();
    const message = { body: { purchaseId }, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] }, testEnv());
    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.ack).not.toHaveBeenCalled();
  });

  it("records full refunds, partial refunds, disputes and duplicate refund events", async () => {
    const token = await startCheckout();
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    const purchaseId = queue.mock.calls[0][0].purchaseId;

    expect((await sendEvent("charge.refunded", {
      refunded: false,
      amount: 1999,
      amount_refunded: 500,
      payment_intent: "pi_123"
    }, "evt_partial")).status).toBe(200);
    let purchase = await env.DB.prepare(
      "SELECT status, refunded_at, updated_at, revoked_at FROM purchases WHERE id = ?"
    ).bind(purchaseId).first<{ status: string; refunded_at: number | null; updated_at: number | null; revoked_at: number | null }>();
    expect(purchase.status).toBe("paid");
    expect(purchase.refunded_at).toBeTruthy();
    expect(purchase.updated_at).toBeTruthy();
    expect(purchase.revoked_at).toBeNull();
    expect((await call("/api/purchase-status", { sessionId, token })).status).toBe(200);

    expect((await sendEvent("charge.refunded", {
      refunded: true,
      amount: 1999,
      amount_refunded: 1999,
      payment_intent: "pi_123"
    }, "evt_full")).status).toBe(200);
    expect((await sendEvent("charge.refunded", {
      refunded: true,
      amount: 1999,
      amount_refunded: 1999,
      payment_intent: "pi_123"
    }, "evt_full_duplicate")).status).toBe(200);
    purchase = await env.DB.prepare(
      "SELECT status, refunded_at, updated_at, revoked_at FROM purchases WHERE id = ?"
    ).bind(purchaseId).first();
    expect(purchase.status).toBe("revoked");
    expect(purchase.refunded_at).toBeTruthy();
    expect(purchase.revoked_at).toBeTruthy();
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "revoked" });
  });

  it("revokes on disputes without setting refunded_at", async () => {
    const token = await startCheckout();
    expect((await sendEvent("checkout.session.completed", { id: sessionId })).status).toBe(200);
    expect((await sendEvent("charge.dispute.created", {
      payment_intent: "pi_123"
    }, "evt_dispute")).status).toBe(200);
    const purchase = await env.DB.prepare(
      "SELECT status, refunded_at, updated_at, revoked_at FROM purchases"
    ).first<{ status: string; refunded_at: number | null; updated_at: number | null; revoked_at: number | null }>();
    expect(purchase.status).toBe("revoked");
    expect(purchase.refunded_at).toBeNull();
    expect(purchase.updated_at).toBeTruthy();
    expect(purchase.revoked_at).toBeTruthy();
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "revoked" });
  });

  it("fulfills simultaneous duplicate events only once", async () => {
    await startCheckout();
    const results = await Promise.all([
      sendEvent("checkout.session.completed", { id: sessionId }, "evt_one"),
      sendEvent("checkout.session.async_payment_succeeded", { id: sessionId }, "evt_two")
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM purchases").first()).count).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM email_outbox").first()).count).toBe(1);
  });

  it("does not grant access when a refund arrives before fulfillment", async () => {
    const token = await startCheckout();
    expect((await sendEvent("charge.refunded", { refunded: true, payment_intent: null }, "evt_incomplete")).status).toBe(500);
    expect((await sendEvent("charge.refunded", { refunded: true, payment_intent: "pi_123" }, "evt_refund")).status).toBe(200);
    expect((await sendEvent("checkout.session.async_payment_succeeded", { id: sessionId }, "evt_paid")).status).toBe(200);
    expect(await (await call("/api/purchase-status", { sessionId, token })).json()).toEqual({ status: "revoked" });
    expect(queue).not.toHaveBeenCalled();
  });

  it("rejects altered, expired or unowned download tokens", async () => {
    const token = await signDownload(crypto.randomUUID(), secret);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect((await worker.fetch(new Request(`${BASE}/api/download?token=${tampered}`), testEnv())).status).toBe(403);
    expect((await worker.fetch(new Request(`${BASE}/api/download?token=${token}`), testEnv())).status).toBe(403);
    vi.useFakeTimers();
    vi.advanceTimersByTime(601_000);
    expect((await worker.fetch(new Request(`${BASE}/api/download?token=${token}`), testEnv())).status).toBe(403);
    vi.useRealTimers();
  });
});
