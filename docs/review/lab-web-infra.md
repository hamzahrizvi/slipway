# Review: lab (simulators, faults), infra, web

Reviewer pass on wave 1, 2026-12-25. No source file was changed. Findings that did not survive a second
read or an experiment were dropped. Counts: **2 high, 7 medium, 6 low**.

## What was read, and how closely

| Part | Coverage |
| --- | --- |
| `src/faults/layer.ts`, `src/sim/stripe.ts`, `src/sim/hubspot.ts` | Read fully, line by line |
| `src/core/types.ts` | Lines 255-426 (faults, lab and engine contracts) read; the rest not |
| `tests/faults/layer.test.ts` | Test titles only |
| `tests/sim-stripe`, `tests/sim-hubspot` | Not read |
| `infra/deploy.tf`, `infra/service.tf`, `infra/database.tf`, `.github/workflows/deploy.yml`, `.github/workflows/nightly.yml`, `Dockerfile` | Read fully |
| `infra/network.tf` | Security groups (lines 55-106) read fully; VPC, subnets and routes only as a resource list |
| `infra/variables.tf`, `outputs.tf`, `versions.tf` | Skimmed |
| `infra/README.md`, `.github/workflows/ci.yml` | Grep only |
| `web/src/App.tsx` | Shared pieces, Break it page, Score page and the shell read fully; Connections, Go-live and Incidents not read |
| `web/src/api.ts` | Fault copy, demo score rows and the `DEMO` switch read; the demo pipeline (lines 148-478) grep only |
| `web/src/styles.css` | Grep for focus styles only |

Not done: no existing test was run, Terraform was not run (not installed), the web pages were not opened in a
browser or tried with a screen reader. The sim and fault findings marked "experiment" were checked with a
throwaway script against the real modules (script kept outside the repo); output is quoted.

Determinism check: `src/sim` and `src/faults` contain no `Math.random`, `Date.now` or `new Date()`. Randomness
is the seeded mulberry32 in each file, time is the injected clock, and every loop is over an array or a `Map`
in insertion order. Nothing to report there.

---

## High

### H1. The nightly score job goes green when the score script fails
- **Where:** `.github/workflows/nightly.yml:48`
- **Scenario:** `npm run score:nightly 2>&1 | tee score-nightly.log`. The step names no `shell`, so GitHub runs
  it with `bash -e` and no `pipefail`; the step's exit status is `tee`'s, which is 0. A score run that loses a
  record and exits 1, or that crashes on start, shows as a passed nightly run. Anything that reads the job
  status (a badge, the run list) then reports a pass that did not happen.
- **Fix:** add `shell: bash` to that step (GitHub then adds `-o pipefail`), or put `set -o pipefail` on the
  line before.
- **Checked by:** reading the whole file; there is no `defaults.run.shell`. Not run.

### H2. The image that gets deployed shows seven invented nightly runs as the score
- **Where:** `Dockerfile:10` (`RUN npx vite build`, no `VITE_API`), `web/src/api.ts:479`
  (`DEMO = import.meta.env.VITE_API !== 'real'`), `web/src/api.ts:239-251` (the rows), `web/src/App.tsx:461-463`
  (the copy).
- **Scenario:** the default build is demo mode, and the Dockerfile and `ci.yml:44` both build the default. The
  Score page then lists seven runs dated as the last seven nights (`Date.now() - n * DAY`, so they always look
  current), with seeds 48207-48213, "0 lost, 0 duplicated, 10 of 10 causes", and three written-up failures,
  under the line "Every nightly run, including the ones that failed." None of it was measured. The only
  disclosure is the page-wide banner "Demo mode: everything here is invented data" (`web/src/App.tsx:539`); the table itself says
  nothing.
- **Fix:** in demo mode return no runs and show "No nightly run has been recorded yet" (or put "Example rows,
  not measured" in the table caption), and build the image with `VITE_API=real` once `src/api` serves
  `/score/runs`.
- **Rated high** because it is the published score; a reader who notices the banner is not misled, so treat it
  as medium if the banner is judged enough.

---

## Medium

### M1. The simulated HubSpot stores any value in any field
- **Where:** `src/sim/hubspot.ts:82-104` (`refusal` checks only that the property exists and unique values).
- **Scenario (experiment):** upsert a deal with `amount: "abc"`, `dealstage: "no_such_stage"`,
  `closedate: "yesterday"`, `pipeline: "nope"`. Result: `200`, all four stored as given. The real service
  answers 400 for each (not a number, not an option of the property, not a date). A mapping that sends cents
  as text, a wrong stage id or seconds where milliseconds are wanted passes every scenario here and fails on
  the first real write.
- **Fix:** in `refusal`, reject by `p.type`: `number` must parse as a finite number, `datetime` must be epoch
  milliseconds or an ISO date, and give `dealstage`/`pipeline` a short `options` list to check `enumeration`
  values against. Same `VALIDATION_ERROR` shape as the missing-property case.

### M2. The simulated HubSpot never checks scopes
- **Where:** `src/sim/hubspot.ts:115` (`route` receives `token.scopes` and uses them only for token-info).
- **Scenario (experiment):** `issueToken(['crm.objects.contacts.read'])`, then a contact batch upsert with that
  token: `200`, contact written. The real service answers 403 `MISSING_SCOPES`. A go-live gate that forgets
  to check a write scope, or a diagnosis rule for a 403, can never be exercised.
- **Fix:** one check at the top of `route`: the object type and read/write of the call must be covered by
  `token.scopes`, else `error(403, 'MISSING_SCOPES', ...)`.

### M3. Contact email uniqueness is case-sensitive in the simulator
- **Where:** `src/sim/hubspot.ts:97` and `:159` (exact string comparison).
- **Scenario (experiment):** existing contact `ada@example.test`; upsert with `idProperty: email`,
  `id: "Ada@Example.test"`. Result: `200` and a second contact; snapshot holds both spellings. The real
  service lower-cases stored emails and matches the existing contact. So the lab reports a duplicate the
  product would not cause, and a product that compares what it sent with what comes back never sees the
  lower-casing.
- **Fix:** lower-case `email` in `values()`/`save` for contacts before comparing and storing.

### M4. `bad_signature` cannot be cured through the simulator
- **Where:** `src/sim/stripe.ts:176-178` (rotation), `:281-299` (only `POST /v1/webhook_endpoints` exists);
  `src/faults/layer.ts:103`.
- **Scenario (experiment):** after `inject('bad_signature')` the new secret is readable nowhere: not in
  `StripeSimAdmin` (keys: apiKey, createCustomer, updateCustomer, deleteCustomer, createSucceededPayment,
  refund, rotateWebhookSecret, snapshot, dueDeliveries, reportDelivery), and `GET` and `DELETE` on
  `/v1/webhook_endpoints` both answer 404. The only way to get a secret the product can be given is to
  register a second endpoint, after which every event is delivered twice (measured: 2 deliveries for one
  event), one of them signed with a secret nobody holds. Those fail the signature check for ever, so a
  "recovered" run keeps producing signature rejections after the fault was cleared.
- **Fix:** serve `DELETE /v1/webhook_endpoints/:id` (remove the endpoint and its pending deliveries), so the
  cure is what a customer does: delete the old endpoint, create a new one. Needs no change to the frozen types.

### M5. `out_of_order` can pass without reordering anything, and silently switches off `duplicate_webhook`
- **Where:** `src/faults/layer.ts:83-88` (order of the checks) and `:94` (`held.reverse()`).
- **Scenario (experiment):** with `out_of_order` and `duplicate_webhook` both on, one delivery in gives 0 out
  and 1 on release: no duplicate was ever sent, yet `truth()` lists both faults. And with a single event held
  (or held events for different records) the release is just a late delivery; nothing arrives after a newer
  event for the same record. A scenario built that way scores "handled out-of-order" without testing it.
  Separately, duplicates are always identical copies in the same step, never a late or concurrent second copy.
- **Fix:** on release, return each held delivery `2 + floor(rand() * 3)` times when `duplicate_webhook` is on;
  and make the scenario (or `releaseHeld`) require at least two held events for one record, for example by
  asserting it in the world before counting the fault as injected.

### M6. Nothing in the repository makes the apply wait for a person
- **Where:** `infra/deploy.tf:14` (trust is `repo:<repo>:environment:production`, any branch, any workflow),
  `.github/workflows/deploy.yml:24` and `:81`.
- **Scenario:** the approval is the GitHub environment's "required reviewers" setting, which lives outside the
  repository (`infra/README.md:96` asks the operator to set it). If `production` does not exist when the
  workflow first runs, GitHub creates it with no rules and `apply` runs straight after `plan`. If it exists
  without the branch limit, a workflow file edited on any branch (dropping the `if: github.ref` on line 24)
  can declare `environment: production` and take the deploy role, which holds `iam:*` on its own roles.
- **Fix:** first step of `plan`: fail unless
  `gh api repos/$GITHUB_REPOSITORY/environments/production --jq '.protection_rules[].type'` lists
  `required_reviewers`. Keep the README step that limits the environment to `main`; that is what closes the
  branch route.
- **Checked by:** reading only. Whether required reviewers are available depends on the repository's
  visibility and plan; not verified.

### M7. Break it: adding a customer throws keyboard focus back to the top of the page
- **Where:** `web/src/App.tsx`, the "Add a customer" form (`key={customers.length}`, line 205).
- **Scenario:** a keyboard or screen-reader user presses Enter on "Add customer". The next poll shows one more
  customer, the key changes, React replaces the whole form, and the focused button is removed, so focus falls
  to `<body>`. To add a second customer or reach the fault switches they tab through the header and the form
  again, every time.
- **Fix:** drop the `key`, and in the submit handler set the two inputs to the next invented person (or keep
  the key and move focus to the Name input after the remount).
- **Checked by:** reading only, not in a browser.

---

## Low

### L1. No fault ever reaches Stripe, and the simulated Stripe never refuses a call
- **Where:** `src/faults/layer.ts:51`; `src/sim/stripe.ts:247-300` (no 429, no 5xx).
- **Scenario (experiment):** with `provider_down` and `rate_limit` both on, `GET /v1/events` through
  `outbound('stripe', ...)` answers `200`. The sweep, which is the only cure for a dropped webhook, is never
  run against a failing or slow Stripe, so a sweep with no retry passes every scenario.
- **Fix:** let `provider_down` apply to the provider named in a new option, or add one scenario that wraps the
  Stripe transport with a failing one for a few calls.

### L2. The simulated Stripe ignores query parameters it does not know
- **Where:** `src/sim/stripe.ts:231-245`, `:274-279`.
- **Scenario (experiment):** `GET /v1/events?type=customer.created&created[gt]=99999999999` answers `200` with
  every event. The real service answers 400 for an unknown parameter, and `created[gt]` would have returned
  nothing. A client typo (`type` for `types[]`, `ending_before`, `created[gt]`) goes unnoticed. The current
  client sends the supported names (`src/providers/stripe.ts:38-45`), so nothing is wrong today.
- **Fix:** answer `error(400, 'Received unknown parameter: <name>', 'parameter_unknown')` for any key outside
  the handled set.

### L3. Search is instantly consistent and has no limit of its own
- **Where:** `src/sim/hubspot.ts:167-176`; the product has a search call (`src/providers/hubspot.ts:42-48`).
- **Scenario:** the real search index lags a write by seconds and has a much lower rate limit than other calls.
  A "search by email, then create" step after a `timeout_after_success` finds the record here and would miss
  it on the real service. Whether the product does this depends on `src/sync`, not built at review time.
- **Fix:** hide objects from search until the clock has moved 5 s past their `updatedAt`.

### L4. The service may send anything anywhere
- **Where:** `infra/network.tf:93-97` (egress `0.0.0.0/0`, all protocols).
- **Scenario:** the task needs HTTPS out and Postgres to the database group. A compromised task can reach any
  port on any host.
- **Fix:** two rules: tcp 443 to `0.0.0.0/0`, and tcp 5432 to `aws_security_group.db.id`.

### L5. Demo copy states product guarantees and provider behaviour as fact
- **Where:** `web/src/api.ts:467` ("Writes are keyed on the Stripe id, so a replay cannot create a second
  record"), `:160` ("The job waits for as long as HubSpot asked"), `:104-105` (fault descriptions).
- **Scenario:** the demo runs an imitation in the browser, not the product, so the first sentence is a claim
  nobody measured. Neither the simulator (`src/sim/hubspot.ts:229-234`) nor the fault layer
  (`src/faults/layer.ts:57-68`) sends a `Retry-After`, so HubSpot "asks" for nothing. "Stripe sends the next
  event twice" and "arrives after a newer event for the same record" describe the demo, not the fault layer
  (2 to 4 copies of every event while on; see M5).
- **Fix:** word them as what the demo shows ("The demo replays...", "waits 10 seconds"), and align the two
  fault descriptions with the layer once M5 is settled.

### L6. Fault switches announce their state twice
- **Where:** `web/src/App.tsx:323-330`.
- **Scenario:** the button has `aria-pressed` and its label also changes ("Rate limit: on"). A screen reader
  says "Rate limit: on, toggle button, pressed". Not a blocker.
- **Fix:** keep `aria-pressed`, drop ": on/off" from the label (show the word in a sibling `aria-hidden` span
  if it is wanted visually).

---

## Notes for the authors of `src/lab` (not counted: they depend on code that did not exist at review time)

- `inject('worker_crash')` only writes the answer key (`src/faults/layer.ts:99-107`; the test says so). Unless
  the world really stops a worker mid-job, the run counts a fault that never happened.
- `dropped_webhook` returns no delivery (`layer.ts:83`). It is only "lost for good" if the world then reports
  the delivery to the simulated Stripe as delivered, or never reports it. Reporting `'failed'` makes Stripe
  retry after 1 s, so the event arrives by itself once the fault is cleared and the sweep is never tested.
- A held delivery keeps the signature timestamp from when it was handed out (`src/sim/stripe.ts:184-196`). If
  the clock moves past the receiver's tolerance before `releaseHeld`, the late event is rejected as stale and
  shows up as a signature problem, not as out-of-order.
- `clear()` sets `endedAt` for `bad_signature`, `auth_expired` and `schema_drift` although their effect lasts
  until the customer fixes it (`layer.ts:109-115`). A recovery time measured from `endedAt` is wrong for those
  three.

## Already disclosed by the authors (not counted)

- The task runs as the database master user, not `slipway_app` (`infra/service.tf:289-291`,
  `infra/README.md` item 4). Row-level security is forced on the tables in `migrations/001_init.sql:158`.
- The plan role can read the stored database URL and the state (`infra/deploy.tf:46-52`).
- The deploy role can manage its own IAM roles (`infra/deploy.tf:88-91`).
- The database password is generated as an ephemeral value and written through write-only attributes
  (`infra/database.tf:8`, `:30`, `:53`), so it is not in the state or the plan file. Read and agreed.

## Not reached

- `tests/sim-stripe`, `tests/sim-hubspot`, the bodies of `tests/faults/layer.test.ts`.
- `infra/README.md` as a whole, `ci.yml`, the VPC and subnet half of `network.tf`.
- Monthly cost against the 25 and 40 USD alerts (`infra/deploy.tf:166-190`): not worked out.
- Connections, Go-live and Incidents pages; the demo pipeline in `web/src/api.ts`; colour contrast; any real
  keyboard or screen-reader pass.
