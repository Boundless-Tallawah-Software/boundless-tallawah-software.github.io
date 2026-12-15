---
layout: page
title: Documents
permalink: /documents/
subtitle: Brochures, product information, and other resources from Boundless Tallawah Software.
---

<div class="grid gap-6 md:grid-cols-2">
  {% for document in site.data.documents %}
    <article class="rounded-xl border border-surface-container-high {% if document.payment_required %}bg-secondary-fixed/30{% else %}bg-white{% endif %} p-8 editorial-shadow">
      <span class="material-symbols-outlined text-brand-green" aria-hidden="true">description</span>
      <h2 class="mt-4 text-2xl font-bold text-primary">{{ document.title | escape }}</h2>
      <p class="mt-3 text-on-surface-variant">{{ document.description | escape }}</p>
      {% if document.payment_required %}
        <p class="mt-3 font-medium text-primary">Paid document</p>
      {% endif %}
      <div class="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
        {% if document.payment_required %}
        <button class="rounded bg-primary px-5 py-2.5 font-medium text-white transition-colors hover:bg-primary-container disabled:opacity-60" type="button" data-buy-document="{{ document.id | escape }}">Buy with Stripe</button>
        <p class="font-medium text-primary">Price: ${{ document.price | escape }} USD{% if document.msrp %} <span class="ml-3 text-on-surface-variant">MSRP: ${{ document.msrp | escape }} USD</span>{% endif %}</p>
        {% else %}
        <a class="rounded bg-primary px-5 py-2.5 font-medium text-white transition-colors hover:bg-primary-container" href="{{ document.file | relative_url }}" target="_blank" rel="noopener noreferrer">View brochure</a>
        <a class="rounded border border-primary px-5 py-2.5 font-medium text-primary transition-colors hover:bg-surface-container" href="{{ document.file | relative_url }}" download>Download</a>
        {% endif %}
      </div>
      {% if document.payment_required %}<p class="mt-3 text-on-surface-variant" data-payment-error role="status"></p>{% endif %}
    </article>
  {% endfor %}
</div>
<p class="mt-8 text-on-surface-variant">Prices are displayed in USD. Stripe Checkout displays the authoritative charge before payment; optional MSRP values are display-only and do not change the charge. Read the <a class="font-medium text-primary underline" href="{{ '/purchase-policies/' | relative_url }}">purchase policies</a> for delivery, tax, refund, dispute, and support terms.</p>
<noscript><p class="mt-6">JavaScript is required to purchase paid documents.</p></noscript>
<script defer src="{{ '/assets/js/payments.js' | relative_url }}" data-api-base="{{ site.payments_api_url | default: '' | escape }}"></script>
