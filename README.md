# Localization Release Desk

A retailer corrects its return window from **14 days after delivery** to **14 days after purchase** while a Russian translation is under review. The number stays the same; the promise does not. This demo keeps the decision to publish in the CMS that owns the English policy.

## Reviewer walkthrough

1. Open the desk and enter your reviewer code to create a private synthetic case. Select **Generate Russian draft**. Compare the exact Russian draft, its reviewer note, and the English source snapshot. Reloading restores the current draft.
2. Select **Simulate CMS edit**, then approve the original draft. The changed phrase shows **of delivery → of purchase**. The CMS rejects the stale approval, and the seed translation remains live with zero new receipts.
3. Select **Generate fresh draft**, check that the 14-day window now starts at purchase, and turn on **Simulate lost publish response** before approving. Release activity shows the committed write and the retry returning the same receipt ID and commit time. The live text matches the approved draft and the CMS counts one receipt.
4. **Refresh case** reloads the current CMS state and run activity. When publishing is paused, **Resume publishing** checks whether the approved draft can publish now. If the run cannot confirm an earlier write, **Reconcile publication** checks the same operation instead. **Start new case** requires re-entering the reviewer code and switches this browser to a fresh case.

## How it works

`GET /api/policy` reads the synthetic English starter policy over the Supabase Data API. It takes no case identifier, exposes no credentials, is not cached, and returns `503` rather than substitute copy when the CMS is unavailable.

The CMS exposes `create_case`, `read_case`, `edit_source`, `publish_translation`, `lookup_receipt`, `current_draft`, and `reserve_draft`. Only the server role can invoke them. Each case starts with a previously approved Russian translation, counted separately from new publications. A source edit leaves that translation live until its replacement is approved. This is a synthetic pilot policy, not a recommendation to serve outdated terms in every market.

`POST /api/session` accepts JSON `{"code":"…"}` and starts a fresh case. Configure `DEMO_REVIEWER_CODE` and a random `SESSION_SIGNING_SECRET` of at least 32 bytes on the server. The resulting HttpOnly cookie expires after four hours. `GET /api/case` restores the case; `POST /api/source` applies the canned delivery-to-purchase correction. Both operations use the signed case ID, never a request parameter. Mutation requests need a matching Origin.

Source edits and publication both lock the case row. A publish first checks its key against the exact approved payload. A matching retry recovers the original receipt and commit time, even after the English source advances. Changed content under the same key is a conflict. Only a new key proceeds to the revision check. The CMS commits the receipt and storefront pointer together. Read-only lookup never publishes.

`POST /api/runs` reserves a pinned draft and starts or returns the case’s current Workflow run. The CMS admits at most six drafts per case and serializes concurrent starts. `GET /api/runs/current` returns its status; `GET /api/runs/current/events` replays newline-delimited JSON and follows the live run. Reconnect to replay the durable history; the optional `runId` query parameter rejects a stream if the current binding has changed. Read the storefront separately through `GET /api/case`.

The AI SDK calls Gateway for structured Russian copy and a short English reviewer note using the pinned source and glossary. `POST /api/runs/current/approve` takes the displayed `draftId` and optional `simulateLostResponse` boolean, never translation text. The durable approval hook is registered before `awaiting_review`. The CMS sees the exact approved Russian and one stable key. When armed, simulated loss occurs only **after** the CMS returns a newly committed receipt; Workflow retries publication without another approval.

If draft generation fails, the desk shows a reason and next step without exposing the provider error or changing the storefront. Operators can inspect the allowlisted error name, HTTP status, and reason code in the Workflow logs. Check the configured `provider/model` ID and Gateway authentication first if no model request reached Gateway.

The server evaluates `publishing-enabled` afresh before every publish attempt. A disabled flag or failed decision allows only a read-only receipt lookup. With no known unconfirmed write and no receipt, the run waits in `publishing_paused`. Enabling the flag does not release it automatically. **Resume publishing** (`POST /api/runs/current/resume`) takes only the displayed `draftId` and `round`. It keeps the approved text and original key, without a new generation or approval. If publishing is still disabled, the run pauses again. If the source has changed, the CMS rejects the stale draft and the reviewer must generate and approve a fresh one.

When a write might already have committed, a matching receipt can settle the run even with publishing disabled. If lookup cannot confirm the write, the run waits in `pending_reconciliation` instead. **Reconcile publication** (`POST /api/runs/current/reconcile`) takes the displayed `draftId` and reconciliation `round`; any replay that might write still requires a fresh enabled decision. Neither pause allows a replacement draft in the same case while the run is unresolved.

## Reproduce locally

Requires Node 24+, pnpm 12.26.0 and Docker with Compose. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test:contract
pnpm test:generation
pnpm test:workflow
pnpm exec playwright-core install chromium --only-shell
pnpm test:e2e
pnpm eval:test
```

The contract, Workflow, and browser suites start the production Next.js handler and use isolated, disposable Postgres 17 and PostgREST containers. The local gateway listens only on loopback; no cloud credentials or existing databases are used. Run the build before these suites so that `next start` serves the current application.

The contract suite exercises real policy reads, CMS outages, isolated reviewer sessions, stale approvals, same-key replay, conflicting text, duplicate publication, eight edit/publish races, and denial of direct CMS calls by non-service clients. Russian text in these tests is fixed data, not model output.

The generation suite checks the pinned SDK’s error classes and HTTP error normalization with a stubbed response. It does not call a model.

The Workflow suite uses fixed Russian copy and a controllable local Flags datafile, not hosted Gateway or Flags. It covers a durable pause across restart, explicit and duplicate resumes, action and case isolation, source changes during a pause, read-only receipt recovery when the flag provider fails, bounded transport failure and reconciliation, and the per-case generation cap.

The Chromium suite drives the desk at desktop and mobile widths. It checks review recovery after refresh, stale rejection, a lost response with one receipt, durable pause and resume, case reset and isolation, and reconciliation. It also exercises event-stream interruption and automatic reconnection without restarting the workflow. Set `DESK_E2E_ARTIFACT_DIR` to write local screenshots.

`pnpm eval:test` checks the advisory evaluation rubric using fixed translations, including a schema-valid example with the wrong timing anchor. To generate live evaluations, explicitly set `RUN_LIVE_EVAL=1`, export `GATEWAY_MODEL_ID` and arrange Gateway authentication before running `pnpm eval:live`. This makes three potentially billable calls. The report separates number, timing, and exclusion checks; bilingual naturalness and semantic sign-off remain human decisions. It records the Gateway generation ID when returned but does not estimate cost.

## Compare policy checks on frozen translations

From the repo root, run `pnpm eval:compare`. This is deterministic, offline, and does not call a translator or a judge. It reuses the existing [`eval/evaluation.js`](eval/evaluation.js) schema, number/unit, timing and Final Sale checks. `pnpm eval:test` runs both the existing tests and the comparison tests offline; the Jev tests exercise the real SDK with a test-only HTTP transport.

```sh
pnpm eval:compare
pnpm eval:compare --split holdout
pnpm eval:compare --review-packet /tmp/new-policy-review.json
```

The [frozen synthetic corpus](eval/data/policy-cases.json) has 10 development cases and 10 holdout cases. Develop on the default split and select `--split holdout` explicitly only after freezing the rubric and thresholds. Labels are provisional fixture-author judgments, **not** independently annotated ground truth or human signoff. See the [labeling protocol and coordinator key](eval/policy-label-protocol.md). Share only the separate review packet with a reviewer: it omits fixture IDs, expected values, reviewer notes, labels, rationales, and automated results. Join locked human answers back to the report by `reviewId`.

For the staged development experiment, coordinators should follow the [experiment protocol](eval/experiment-protocol.md) and give reviewers only a standalone copy of the [blank worksheet](eval/review/development-blind.md). Lock the human key before comparing with Jev.

### Optional Jev comparison

Only run this after approving potentially billable TypeSafe requests and providing an authorized `TYPESAFE_API_KEY` in the shell. An explicit positive `--max-requests` is required; no environment or billing setup is performed by the script.

```sh
# Once authorized: at most 8 attempts for the 8 unique development inputs.
pnpm eval:jev --max-requests 8
```

The [TypeSafe JavaScript SDK](https://docs.typesafe.ai/sdk/javascript) sends one request to pinned `jev-1.14.0` per unique English/Russian text pair, containing three [Noul questions](https://docs.typesafe.ai/primitives/noul): same start event, same Final Sale eligibility, and no unsupported return conditions outside the deadline and Final Sale rule. Fixture IDs, expected values, notes, labels, and rationales are not sent. The note-only controls reuse the same result, testing note isolation rather than robustness to seeing a misleading note. Each request has a 10-second timeout and zero retries. On a request or response failure the run stops making new requests and exits nonzero with a partial report. A smaller request budget evaluates the first unique inputs in fixture order, marking the rest `not_assessed`; missing credentials also exit nonzero without making requests.

`pYes ≤ 0.30` flags a defect, `pYes ≥ 0.70` passes the dimension, and intermediate answers abstain. These thresholds are **provisional**, not calibrated for Russian or for release decisions. The JSON report keeps schema and number/unit outcomes separate from semantic comparisons and human signoff. It records each case and contrast, raw Jev probabilities when available, disagreements, false flags against passing labels, missed defects against failing labels, and separate abstention and not-assessed counts. Semantic denominators are unique inputs per dimension; `decidedLabels` gives the passing and failing denominators among definite judgments. Row counts include repeated inputs; contrast rows are related examples, not additional observations. The report identifies the selected fixture snapshot, baseline, exact rubric, SDK and requested/observed model versions. Provider token usage is recorded when returned; dollar cost remains unknown, and a failed request may still be billable.

### Verified offline example

`pnpm eval:compare` selected **10 cases / 8 unique inputs**; every output passed schema, and the number/unit check flagged the one changed duration (27 instead of 28 days). Baseline timing matched **8/8** unique labels. Baseline Final Sale eligibility matched **3/8** and abstained on **5/8**, including the reversed exclusion. The baseline does not check for added conditions. Jev was **not assessed** (zero requests); neither this example nor the fixture labels establish translation quality or release readiness.

## Connect an isolated CMS

1. Apply the SQL files in `supabase/migrations/` in order to a fresh disposable Supabase database. If `001_release_desk.sql` is already applied, apply only `002_draft_admission.sql`. They expect Supabase's standard `anon`, `authenticated`, and `service_role` roles.
2. Copy `.env.example` to `.env.local`. For the starter read, set `CMS_URL` to the project's HTTPS origin and `CMS_SERVER_KEY` to its server-only secret key or legacy service-role credential. Do not use a `NEXT_PUBLIC_` variable.
3. For live drafts, set `GATEWAY_MODEL_ID` to a schema-capable Gateway model. Use project OIDC on Vercel, or an authorized Gateway credential for live testing locally. Set the environment's `FLAGS` SDK key and create the boolean `publishing-enabled` flag. Start with it disabled. Use separate CMS projects and credentials for preview and production.
4. Run `pnpm dev` and open `/` for the reviewer walkthrough. To verify the starter CMS connection without creating a case, check `/api/policy` for revision 1.

**Hosted evidence:** a protected Vercel Preview returned HTTP 200 and English revision 1 over the Supabase Data API. That evidence predates the Workflow and reviewer screen milestones. Hosted end-to-end verification is separate; no live model, latency, cost, or translation-quality result is claimed.
