# Copilot instructions

## Cloudflare deployment credentials

- Prefer a Cloudflare **Account API Token** for CI/CD and Wrangler automation instead of a personal user token.
- For deployment of the existing `boundless-paid-documents` Worker with routes, grant the token **Editor** access to that Worker and **Zone > Workers Routes > Write** for every affected zone. Grant **Zone Read** where the workflow needs to discover zones or inspect their routes. Follow Cloudflare's current [Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/) guidance.
- Keep token permissions scoped to the required Worker and zones; do not recommend broad account administration when scoped Worker Editor and route permissions are sufficient.
- Store the token as the GitHub Actions `CLOUDFLARE_API_TOKEN` secret. Pass the non-secret `CLOUDFLARE_ACCOUNT_ID` as a repository variable; do not store credentials in source or documentation.
- Separate deployment permissions from resource validation and provisioning permissions. Listing D1, R2, or Queues requires their corresponding read/list access; provisioning them requires the relevant create/write access.
- When diagnosing Wrangler authorization errors, inspect the endpoint in the error and check the permission scope required for that operation. A successful Worker upload or route-list read does not prove that route changes are authorized. Do not infer the exact missing permission when the error does not distinguish it.
