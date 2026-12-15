import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";

const source = await readFile(new URL("../../assets/js/payments.js", import.meta.url), "utf8");

function element() {
  return {
    hidden: true,
    disabled: false,
    textContent: "",
    dataset: {},
    addEventListener(type, handler) { this[type] = handler; }
  };
}

function storefront({ buttons = [], section = null, responses = [], token = "secret-token", hash = "", origin = "https://example.com", apiBase = "" } = {}) {
  const requests = [];
  const redirects = [];
  const timers = [];
  const window = {
    location: {
      origin,
      search: "?session_id=cs_test_abc",
      hash,
      assign(url) { redirects.push(url); }
    },
    documentAccessToken: token
  };
  const document = {
    currentScript: { dataset: { apiBase } },
    querySelectorAll: () => buttons,
    querySelector: () => section
  };
  async function fetch(url, options) {
    requests.push({ url, ...options });
    const response = responses.shift();
    assert.ok(response, "Unexpected API request");
    return { ok: response.ok !== false, json: async () => response.body };
  }
  runInNewContext(source, {
    document, window, fetch, URL, URLSearchParams,
    setTimeout(callback) { timers.push(callback); }
  });
  return { requests, redirects, timers };
}

function purchaseSection(isSuccess) {
  const message = element();
  const download = element();
  const retry = element();
  return {
    message, download, retry,
    hasAttribute: (name) => isSuccess && name === "data-purchase-success",
    querySelector(selector) {
      return { "[data-message]": message, "[data-download]": download, "[data-retry]": retry }[selector];
    }
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("checkout sends only the document ID and redirects to Stripe", async () => {
  const error = element();
  const button = element();
  button.dataset.buyDocument = "guide";
  button.closest = () => ({ querySelector: () => error });
  const app = storefront({
    buttons: [button],
    responses: [{ body: { checkoutUrl: "https://checkout.stripe.com/c/pay/test" } }]
  });
  await button.click();
  assert.equal(app.requests[0].url, "https://example.com/api/checkout");
  assert.deepEqual(JSON.parse(app.requests[0].body), { documentId: "guide" });
  assert.deepEqual(app.redirects, ["https://checkout.stripe.com/c/pay/test"]);
});

test("www production storefront sends checkout to the configured Worker API", async () => {
  const config = parse(await readFile(new URL("../../_config.yml", import.meta.url), "utf8"));
  const error = element();
  const button = element();
  button.dataset.buyDocument = "guide";
  button.closest = () => ({ querySelector: () => error });
  const app = storefront({
    origin: config.url,
    apiBase: config.payments_api_url,
    buttons: [button],
    responses: [{ body: { checkoutUrl: "https://buy.stripe.com/test_abc" } }]
  });
  await button.click();
  assert.equal(config.url, "https://www.boundless-tallawah.com");
  assert.equal(app.requests[0].url, "https://boundless-tallawah.com/api/checkout");
  assert.deepEqual(app.redirects, ["https://buy.stripe.com/test_abc"]);
});

test("checkout redirects to Payment Links hosted on buy.stripe.com", async () => {
  const error = element();
  const button = element();
  button.dataset.buyDocument = "guide";
  button.closest = () => ({ querySelector: () => error });
  const link = "https://buy.stripe.com/test_abc?client_reference_id=guide";
  const app = storefront({
    buttons: [button],
    responses: [{ body: { checkoutUrl: link } }]
  });
  await button.click();
  assert.deepEqual(app.redirects, [link]);
});

test("success page without an access token reports the emailed download link", async () => {
  const section = purchaseSection(true);
  const app = storefront({
    section,
    token: "",
    responses: [{ body: { status: "paid" } }]
  });
  await flush();
  assert.match(section.message.textContent, /Payment confirmed/);
  assert.equal(section.download.hidden, true);
  assert.deepEqual(JSON.parse(app.requests[0].body), { sessionId: "cs_test_abc" });
});

test("success page without an access token polls until the payment is confirmed", async () => {
  const section = purchaseSection(true);
  const app = storefront({
    section,
    token: "",
    responses: [
      { body: { status: "pending" } },
      { body: { status: "paid" } }
    ]
  });
  await flush();
  assert.match(section.message.textContent, /processing/);
  assert.equal(app.timers.length, 1);
  app.timers[0]();
  await flush();
  assert.match(section.message.textContent, /Payment confirmed/);
  assert.equal(app.requests[1].url, "https://example.com/api/purchase-status");
});

test("checkout reports errors and rejects redirects outside Stripe", async () => {
  const error = element();
  const button = element();
  button.dataset.buyDocument = "guide";
  button.closest = () => ({ querySelector: () => error });
  const app = storefront({
    buttons: [button],
    responses: [{ body: { checkoutUrl: "https://attacker.example/checkout" } }]
  });
  await button.click();
  assert.equal(button.disabled, false);
  assert.equal(error.textContent, "Invalid checkout address.");
  assert.equal(app.redirects.length, 0);
});

test("success page waits for confirmed payment before showing the download", async () => {
  const section = purchaseSection(true);
  const app = storefront({
    section,
    responses: [
      { body: { status: "pending" } },
      { body: { status: "paid", downloadUrl: "https://example.com/api/download?token=signed" } }
    ]
  });
  await flush();
  assert.equal(section.download.hidden, true);
  assert.match(section.message.textContent, /processing/);
  assert.deepEqual(JSON.parse(app.requests[0].body), { sessionId: "cs_test_abc", token: "secret-token" });
  assert.equal(app.timers.length, 1);
  app.timers[0]();
  await flush();
  assert.equal(section.download.hidden, false);
  assert.equal(section.download.href, "https://example.com/api/download?token=signed");
});

test("recovery page reports errors and allows a retry", async () => {
  const section = purchaseSection(false);
  const app = storefront({
    section,
    responses: [
      { ok: false, body: { error: "Recovery link is invalid" } },
      { body: { downloadUrl: "https://example.com/api/download?token=signed" } }
    ]
  });
  await flush();
  assert.equal(section.message.textContent, "Recovery link is invalid");
  assert.equal(section.retry.hidden, false);
  section.retry.click();
  await flush();
  assert.equal(section.download.hidden, false);
  assert.equal(app.requests[1].url, "https://example.com/api/recovery");
  assert.deepEqual(JSON.parse(app.requests[1].body), { token: "secret-token" });
});

test("recovery page reads the token from the URL fragment", async () => {
  const section = purchaseSection(false);
  const app = storefront({
    section,
    token: "",
    hash: "#fragment-token",
    responses: [{ body: { downloadUrl: "https://example.com/api/download?token=signed" } }]
  });
  await flush();
  assert.equal(section.download.hidden, false);
  assert.deepEqual(JSON.parse(app.requests[0].body), { token: "fragment-token" });
});

test("Jekyll purchase disclosure is linked and document cards remain public or paid", async () => {
  const documents = await readFile(new URL("../../documents.md", import.meta.url), "utf8");
  const catalog = await readFile(new URL("../../_data/documents.yml", import.meta.url), "utf8");
  const policy = await readFile(new URL("../../purchase-policies.md", import.meta.url), "utf8");

  assert.match(documents, /Prices are displayed in USD/);
  assert.match(documents, /\/purchase-policies\//);
  assert.match(documents, /MSRP values are display-only/);
  assert.match(policy, /Full refunds revoke access/);
  assert.match(policy, /Partial refunds keep access active/);

  const freeDocuments = catalog.match(/^- title:/gm) ?? [];
  const paidDocuments = catalog.match(/^  payment_required: true$/gm) ?? [];
  assert.equal(freeDocuments.length, 4);
  assert.equal(paidDocuments.length, 2);
  assert.doesNotMatch(documents, /href="#"/);
  assert.match(catalog, /id: complete-receipt-capture-checklist/);
  assert.match(catalog, /id: paper-to-digital-task-kit/);
  assert.match(catalog, /^  price: "16\.28"$/m);
  assert.match(catalog, /^  msrp: "27\.00"$/m);
  assert.match(documents, /Price: \$\{\{ document\.price \| escape \}\} USD/);
  assert.match(documents, /MSRP: \$\{\{ document\.msrp \| escape \}\} USD/);
});
