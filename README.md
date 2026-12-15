# boundless-tallawah-software.github.io

Main website for Boundless Tallawah Software — Engineering digital resilience with Caribbean soul.

## Design System: Digital Atelier

This site uses a custom **Digital Atelier** design system that combines corporate professionalism with Caribbean regional character.

### Key Design Elements

**Color Palette:**

- **Navy** (#00113a, #002366) - Primary brand color for authority and trust
- **Gold** (#FFD100) - Secondary accent for CTAs and highlights
- **Green** (#009639) - Tertiary accent for active states and emphasis
- Warm neutral surfaces (#f8f9fa, #ffffff)

**Typography:**

- **Literata** (serif) - Headlines and display text for editorial authority
- **Hanken Grotesk** (sans-serif) - Body text, labels, and UI elements

**Technical Stack:**

- Jekyll 4.3+ (static site generator)
- Tailwind CSS via CDN (utility-first styling)
- Custom layouts and includes (no theme dependency)
- Material Symbols for icons

### Development

```bash
# Install dependencies
bundle install

# Run development server with live reload
bundle exec jekyll serve --livereload

# Build for production
bundle exec jekyll build
```

The site will be available at `http://localhost:4000`

### Project Structure

```
├── _includes/          # Reusable HTML components
│   ├── head.html      # Tailwind config and fonts
│   ├── navigation.html # Top navigation bar
│   ├── footer.html    # Site footer
│   ├── hero.html      # Homepage hero section
│   ├── about-section.html
│   ├── services-grid.html
│   ├── services/      # Shared content for service pages and the homepage panel
│   ├── service-consultation.html
│   ├── cta-horizon.html
│   └── fab.html       # Floating action button
├── _layouts/          # Page templates
│   ├── default.html   # Base layout with nav/footer
│   ├── home.html      # Homepage layout
│   └── page.html      # Standard page layout
├── assets/
│   ├── css/
│   │   └── style.scss # Additional custom styles
│   ├── documents/     # Publicly hosted brochures and documents
│   ├── images/        # Site images and logo
│   └── js/            # Custom JavaScript
├── _data/
│   └── documents.yml  # Titles, descriptions, and paths for the Documents page
├── _config.yml        # Jekyll configuration
├── index.md           # Homepage (uses home layout)
├── about.md           # About page
├── app-websites.md    # App websites and web apps service
├── offline-web-apps.md # Offline-capable web apps service
└── ai-integration.md  # AI integration service

```

### Design Credits

- Design System: Digital Atelier
- Fonts: Literata (serif), Hanken Grotesk (sans-serif)
- Icons: Material Symbols
- Framework: Tailwind CSS

---

We serve the Caribbean. We build web applications, usable in office or when mobile, to custom fit business needs and the local environment. Human friendly interactions that allow for offline use cases.

## Publishing documents

Place each public PDF in `assets/documents/`, then add its title, description, and site-relative file path to `_data/documents.yml`. The Documents page and navigation link update automatically when the site is built.

For paid documents, set `payment_required: true`, give the document a stable `id`, and add a quoted USD `price` such as `"16.28"` for display beside the purchase button. Set Stripe `stripe_price_id` only for per-document Prices, which take precedence over the shared Payment Link; the shared Payment Link does not need it. Optionally add a quoted USD `msrp` such as `"27.00"`. Price and MSRP are informational; Stripe determines the amount charged. Do not set `file` for a paid document. Upload the private file to R2 and add its object key and test Price ID to `worker/private-documents.json`. All existing documents remain free until explicitly changed.

Per-document checkout and all payment fulfillment require matching Stripe API and webhook secrets configured directly on each Cloudflare Worker environment. Adding Stripe secrets only to GitHub Actions does not configure the Worker runtime.

See [Configure Stripe](docs/README-stripe-configuration.md) and [Tag documents as paid](docs/README-paid-documents.md) for setup, deployment, and verification.

The homepage service cards display their shared content in one expandable panel. Without JavaScript, the cards link directly to the individual service pages.

## Offer

### Offer code

The offer page's floating contact button sends the `offer_code` in `offer.md` to the prospect form as the `offer` URL parameter. Replace `TO_BE_DETERMINED` with the actual code when it is available.

## Local development

```bash
bundle config set --local path 'vendor/bundle'
bundle install
bundle exec jekyll build
```
