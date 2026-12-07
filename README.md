# Localization Release Desk

A retailer corrects its return window from **14 days after delivery** to **14 days after purchase** while a Russian translation is under review. The number stays the same; the promise does not. This demo keeps the decision to publish in the CMS that owns the English policy.

## Working today

`GET /api/policy` reads the synthetic English starter policy over the Supabase Data API. It takes no case identifier, exposes no credentials, is not cached, and returns `503` rather than substitute copy when the CMS is unavailable. This first milestone is an API, not yet a reviewer screen.

The CMS has one migration and five case operations: `create_case`, `read_case`, `edit_source`, `publish_translation`, and `lookup_receipt`. Only the server role can invoke them. Each case starts with a previously approved Russian translation, counted separately from new publications. A source edit leaves that translation live until its replacement is approved. This is a synthetic pilot policy, not a recommendation to serve outdated terms in every market.

Source edits and publication both lock the case row. A publish first checks its key against the exact approved payload. A matching retry recovers the original receipt and commit time, even after the English source advances. Changed content under the same key is a conflict. Only a new key proceeds to the revision check. The CMS commits the receipt and storefront pointer together. Read-only lookup never publishes.

## Reproduce locally

Requires Node 24+, pnpm 12.26.0 and Docker with Compose. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test:contract
```

The contract suite starts the production Next.js handler and uses isolated, disposable Postgres 17 and PostgREST containers. The local gateway listens only on loopback; no cloud credentials or existing databases are used. The build must run before the test so that `next start` serves the current application.

**Observed locally:** type check and production build passed; Node reported 7 passing tests, 0 failures. The suite exercised the real HTTP read and a CMS outage, stale approval, same-key replay after a source change, conflicting text, simultaneous duplicate requests, eight edit/publish races, and rejection of direct calls from anonymous and signed-in non-service clients. Russian text in these tests is fixed data, not model output.

## Connect an isolated CMS

1. Apply `supabase/migrations/001_release_desk.sql` to a fresh disposable Supabase database. The migration expects Supabase's standard `anon`, `authenticated`, and `service_role` roles.
2. Copy `.env.example` to `.env.local`. For the starter read, set `CMS_URL` to the project's HTTPS origin and `CMS_SERVER_KEY` to its server-only secret key or legacy service-role credential. Do not use a `NEXT_PUBLIC_` variable.
3. Run `pnpm dev` and open `/api/policy`. A successful response contains `revision: 1` and the English delivery policy. Never point a preview at a production CMS.

**Not yet verified or implemented:** hosted Vercel-to-Supabase read, reviewer sessions and screen, Workflow approval/retry, AI Gateway drafts and publishing flag. Database replay is verified; it is not evidence of a Workflow retry. No hosted latency, cost or translation-quality results are claimed.
