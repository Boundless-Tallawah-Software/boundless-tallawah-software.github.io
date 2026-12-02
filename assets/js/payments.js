(function () {
  "use strict";

  const script = document.currentScript;
  const apiBase = script.dataset.apiBase || window.location.origin;
  const api = (path) => new URL(path, apiBase).href;

  async function post(path, body) {
    const response = await fetch(api(path), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Unable to complete your request.");
    return data;
  }

  document.querySelectorAll("[data-buy-document]").forEach((button) => {
    button.addEventListener("click", async () => {
      const message = button.closest("article").querySelector("[data-payment-error]");
      message.textContent = "";
      button.disabled = true;
      try {
        const result = await post("/api/checkout", { documentId: button.dataset.buyDocument });
        const checkout = new URL(result.checkoutUrl);
        if (checkout.protocol !== "https:" || !/^(?:checkout|buy)\.stripe\.com$/.test(checkout.hostname)) throw new Error("Invalid checkout address.");
        window.location.assign(checkout.href);
      } catch (error) {
        message.textContent = error.message || "Unable to start checkout. Please try again.";
        button.disabled = false;
      }
    });
  });

  const section = document.querySelector("[data-purchase-success], [data-purchase-recovery]");
  if (!section) return;
  const message = section.querySelector("[data-message]");
  const download = section.querySelector("[data-download]");
  const retry = section.querySelector("[data-retry]");
  const isSuccess = section.hasAttribute("data-purchase-success");
  const sessionId = new URLSearchParams(window.location.search).get("session_id");
  const token = window.documentAccessToken || (window.location.hash || "").replace(/^#/, "");
  let attempts = 0;

  async function check() {
    retry.hidden = true;
    download.hidden = true;
    if ((!isSuccess && !token) || (isSuccess && !sessionId)) {
      message.textContent = "This link is incomplete. Please use the recovery link in your email or contact support.";
      return;
    }
    message.textContent = "Preparing your download…";
    try {
      const result = await post(isSuccess ? "/api/purchase-status" : "/api/recovery",
        isSuccess ? (token ? { sessionId, token } : { sessionId }) : { token });
      if (result.downloadUrl) {
        download.href = result.downloadUrl;
        download.hidden = false;
        message.textContent = isSuccess
          ? "Your document is ready. A recovery link will also be sent to your email."
          : "Your document is ready. This download link expires in 10 minutes; reload this page for a new one.";
      } else if (result.status === "paid") {
        message.textContent = "Payment confirmed. Your download link has been emailed to you; open that email to download your document.";
      } else if (result.status === "pending") {
        message.textContent = "Payment is processing. We will email your recovery link when payment is confirmed.";
        if (++attempts < 12) setTimeout(check, 5000);
        else retry.hidden = false;
      } else {
        message.textContent = "This payment is not available for download. Please contact support if you need help.";
      }
    } catch (error) {
      message.textContent = error.message || "Unable to prepare your download. Please try again.";
      retry.hidden = false;
    }
  }

  retry.addEventListener("click", () => { attempts = 0; check(); });
  check();
}());
