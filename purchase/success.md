---
layout: page
title: Your purchase
permalink: /purchase/success/
payment_link: true
---

<div data-purchase-success>
  <p data-message role="status" aria-live="polite">Preparing your download&hellip;</p>
  <a data-download hidden class="mt-6 rounded bg-primary px-5 py-2.5 font-medium text-white" href="#">Download document</a>
  <button data-retry hidden class="mt-6 rounded border border-primary px-5 py-2.5 font-medium text-primary" type="button">Check again</button>
</div>
<p class="mt-6 text-on-surface-variant">By continuing, you agree to the <a class="font-medium text-primary underline" href="{{ '/purchase-policies/' | relative_url }}">purchase policies</a>.</p>
<noscript>JavaScript is required to access your download. Please use the recovery link sent to your email.</noscript>
<script defer src="{{ '/assets/js/payments.js' | relative_url }}" data-api-base="{{ site.payments_api_url | default: '' | escape }}"></script>
