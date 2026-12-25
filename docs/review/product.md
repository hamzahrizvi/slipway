# Review: providers, mapping, diagnosis

Reviewed 2026-12-25, 18:28 to 18:36, against the working tree as it stood then.

Surviving findings: **1 high, 5 medium, 8 low.**

Every "Shown by" line below is the output of a throwaway probe script run with Node against the real modules
(no source file was edited, the script lived outside the repo). Where a finding depends on code that did not
exist yet (`src/sync` was not in the tree), it says so.

## What was read

- **Read fully:** `src/providers/webhook.ts`, `http.ts`, `stripe.ts`, `hubspot.ts`; `src/mapping/mapping.ts`;
  `src/diagnosis/diagnose.ts`; `src/core/types.ts`.
- **Read fully:** `tests/diagnosis/diagnose.test.ts`.
- **Skimmed:** the test names only (not the bodies) of `tests/providers/webhook.test.ts`,
  `tests/mapping/mapping.test.ts`, `tests/providers/clients.test.ts`; `src/faults` outbound layer (lines 45-80),
  to see what evidence the lab produces.
- **Not reached:** `SPEC.md`, `docs/provider-notes-*.md`,
  `docs/api-contract.md`, `src/api/server.ts` (so: whether the receiver hands `verifyStripeSignature` the raw
  body bytes untouched is unchecked).
- **Tests run:** `npx vitest run tests/providers tests/mapping tests/diagnosis` at 18:33: 4 files, 92 tests, all
  passed. So every finding below is behaviour the present tests accept.
- **Could not check:** any caller of `verifyStripeSignature`, `diagnose` or `createWebhookEndpoint`. None exists
  in `src` yet (`src/sync` was an empty folder at 18:34).

## High

### H1. An empty signing secret accepts a forged webhook
`src/providers/webhook.ts:24`

- **Scenario:** a tenant row whose webhook secret is `''` (connected before the endpoint was created, or
  `reconnect(..., { webhookSecret: '' })`). Anyone posts a body with `t=<now>,v1=<HMAC-SHA256 with an empty key>`.
  Result: `{ ok: true }`. An HMAC with an empty key is something any sender can compute.
- **Shown by:** `verifyStripeSignature(body, 't=1700000000,v1=' + hmac('', ...), '', now)` returned `{ ok: true }`.
- **Depends on:** a caller passing `''`. No caller exists yet, so this is unverified at the call site.
- **Fix:** first line of the function: `if (!secret) return { ok: false, reason: 'bad_signature' };`

## Medium

### M1. One unauthenticated POST raises a SIGNATURE_MISMATCH incident and hides a real missed webhook
`src/diagnosis/diagnose.ts:41-48`

- **Scenario A (healthy traffic):** no fault. A scanner posts once to the webhook URL with a made-up
  `stripe-signature`. Evidence: one `bad_signature` rejection. Result: an `incident`, side `customer_config`,
  telling the customer their signing secret is wrong.
- **Scenario B (two causes not told apart):** the same stray POST, and Stripe really drops one webhook that the
  sweep recovers. Result: SIGNATURE_MISMATCH with count 2 and **no** MISSED_WEBHOOK.
- **Shown by:** `[SIGNATURE_MISMATCH/stripe/incident/1]` and `[SIGNATURE_MISMATCH/stripe/incident/2]`.
  The test case "a bad signature" (`tests/diagnosis/diagnose.test.ts:42-46`) expects scenario A as correct, and
  "precedence: a bad signature explains the events the sweep recovered" expects B. Both need changing with the fix.
- **Fix:** a real mismatch leaves rejected events in Stripe's log, a forged POST does not. Use
  `const mismatch = badSignatures > 0 && swept > 0;` in place of `badSignatures ?` on lines 43 and 46.
  Cost: the incident waits for the first sweep. B stays ambiguous when a real mismatch and a real drop overlap
  (a rejection carries no event id, and the type is frozen).

### M2. An outage that shows up as timeouts is reported as AMBIGUOUS_TIMEOUT
`src/diagnosis/diagnose.ts:66-74`

- **Scenario:** HubSpot stops answering; 20 calls in a row time out, none gets a 5xx. `down` is 0, so `outage`
  is false. Result: "AMBIGUOUS_TIMEOUT ... nothing to do, the retry is safe", and no PROVIDER_OUTAGE. Likewise
  two 503s plus timeouts gives only AMBIGUOUS_TIMEOUT.
- **Why the lab does not catch it:** the `provider_down` fault only ever produces a 503 or a connection error
  (`src/faults`, lines 53-55), never a timeout. The rule looks for exactly that shape.
- **Shown by:** 20 timeouts gave `[AMBIGUOUS_TIMEOUT/hubspot/incident/20]`; 2x503 + 1 timeout gave
  `[AMBIGUOUS_TIMEOUT/hubspot/incident/1]`. The tests only ever give the outage rule server and connection
  errors; none gives it an outage made of timeouts.
- **Fix:** also call it an outage when nothing answered at all:
  `const ok = attempts.filter((a) => a.errorClass === null).length;`
  `const outage = down >= OUTAGE_AT || (ok === 0 && down + timeouts >= OUTAGE_AT);`
  (During `timeout_after_success` reads and retries still succeed, so `ok > 0` and that case is unchanged.)

### M3. `cents_to_units` writes the wrong amount for zero-decimal and three-decimal currencies
`src/mapping/mapping.ts:41-42` (used by the default payment mapping, line 127)

- **Scenario:** a succeeded payment of 5000 JPY (`amount: 5000`) becomes a deal of `50.00` JPY. 1.234 KWD
  (`amount: 1234`) becomes `12.34` KWD. `validateMapping` raises nothing.
- **Shown by:** both outputs above. Zero (`0.00`) and negative (`-5.00`) amounts are correct.
- **Note:** the `ponytail:` comment names the zero-decimal case; the three-decimal case (BHD, JOD, KWD, OMR, TND)
  is not named and is wrong in the other direction.
- **Fix:** `applyMapping` passes `read(source, 'currency')` to `transform`; divide by 1, 100 or 1000 from two
  short lists and use the matching `toFixed`.

### M4. A value cleared in Stripe is never cleared in HubSpot
`src/mapping/mapping.ts:53` and `:55`

- **Scenario:** customer "Ada Lovelace" is renamed "Cher", and the phone is removed. The mapping output is
  `{ stripe_customer_id, email, firstname: 'Cher' }`: no `lastname`, no `phone`. HubSpot leaves properties it is
  not sent unchanged, so the contact reads "Cher Lovelace" with the old phone, for good.
- **Shown by:** the output above. `tests/mapping/mapping.test.ts:78` pins the current behaviour.
- **Depends on:** the engine sending only the mapped properties (no engine exists yet).
- **Fix:** when the source key is present but null or empty, or `last_name` gives `''`, write `''` (HubSpot
  clears on an empty string). Decide deliberately for contacts adopted by `matchBy: 'email'`: this would also
  blank a CRM value Stripe never had.

### M5. A retried `createWebhookEndpoint` leaves two endpoints with two secrets
`src/providers/stripe.ts:47-51`

- **Scenario:** the POST reaches Stripe, the answer times out, the caller (or the person clicking Connect again)
  repeats it. Stripe now has two endpoints, each with its own secret; one secret is stored. Every event arrives
  twice, and the copy from the other endpoint fails the signature check on every delivery and every Stripe retry:
  a standing SIGNATURE_MISMATCH incident on a correctly configured account.
- **Shown by:** the request carries only `authorization` and `content-type`; no idempotency key.
- **Depends on:** a caller that retries. None exists yet.
- **Fix:** let `call` take extra headers and send `idempotency-key: <sha256 of url + events>` on this one call.

## Low

### L1. A 2xx upsert with no result is recorded as a successful Attempt, and its `detail` is not redacted
`src/providers/hubspot.ts:37`

- **Scenario:** HubSpot answers 207 with `results: []`. The Attempt is stored as `207, errorClass null`, so
  diagnosis sees a healthy call for a write that failed. The thrown error says `status: 200`, and `detail` is the
  raw body: if that body echoes the token, the token is in `detail`.
- **Shown by:** Attempt `POST /crm/v3/objects/contacts/batch/upsert 207 null`; `detail` contained the token.
  (A token inside a 2xx body is unlikely; the 4xx path redacts correctly.)
- **Fix:** do the "no result" check inside `call` (before the Attempt is written), with `status: res.status`
  and the same `replaceAll(secret, ...)`.

### L2. A transport that throws anything but `TransportError` turns a timeout into `unknown`
`src/providers/http.ts:113`

- **Scenario:** a real fetch transport lets an `AbortError` through on timeout. Result: `errorClass: 'unknown'`,
  `status: null`; the "may have succeeded" meaning of `timeout` is lost.
- **Shown by:** a thrown `AbortError` gave `cls: unknown, status: null`.
- **Fix:** when `status === null` and the error is not a `TransportError`, class it `timeout` (the cautious one).

### L3. `retry-after: 0` (or negative) gives a wait of 0 ms or less
`src/providers/http.ts:68`

- **Shown by:** a 429 with `retry-after: 0` gave `retryAfterMs: 0`.
- **Fix:** `Math.max(1000, Number(retryAfter) * 1000)`.

### L4. Dot paths: a metadata key with a dot cannot be mapped, and inherited keys are read
`src/mapping/mapping.ts:4-22`

- **Scenario:** Stripe metadata `{ "crm.owner": "kim" }`, mapping `from: 'metadata.crm.owner'`: nothing is
  written, silently (validation only objects when samples are given). And `from: 'metadata.toString'` writes
  `function toString() { [native code] }` to HubSpot.
- **Shown by:** output `{ x: 'function toString() { [native code] }' }`, no `owner`.
- **Fix:** in `read` and `hasPath`, use `Object.hasOwn`, and at each step try the rest of the path as one key first.

### L5. Names are split on the plain space only
`src/mapping/mapping.ts:27`, `:36-39`

- **Shown by:** `"Ada\tLovelace"` and `"Ada\u00a0Lovelace"` both land whole in `firstname`, no `lastname`.
  Several plain spaces are handled (`"Ada  Lovelace"` gives Ada / Lovelace).
- **Fix:** `const space = text.search(/\s/)`.

### L6. `validateMapping` passes two date mappings that will be wrong
`src/mapping/mapping.ts:92`, `:94`

- **Scenario:** `unix_to_ms` into a `date` property, and `created` (unix seconds) with no transform into
  `closedate`. Both return no problems. The second writes a 1970 date. The first: HubSpot rejects a `date` value
  that is not midnight UTC (from memory of the HubSpot API, **not verified here**).
- **Shown by:** `validateMapping` returned `[]` for both.
- **Fix:** allow `unix_to_ms` only for `datetime`/`number`; flag `identity` into `date`/`datetime`.

### L7. A single 429 or a single timed-out call is an `incident`
`src/diagnosis/diagnose.ts:55-58`, `:72-74`

- **Scenario:** a backfill burst passes HubSpot's 100 per 10 s once (the simulator's default limit is 100), or
  one GET is slow. Result: an incident with nothing injected. If the scorer counts an incident with no matching
  truth as wrong, a clean run loses points. **Not run** to see whether a clean seeded run does this.
- **Fix:** raise `note` below a small count, `incident` at or above it.

### L8. Three scattered 5xx in the whole window is an outage
`src/diagnosis/diagnose.ts:66-68` (marked `ponytail:`)

- **Shown by:** 3x503 among 10,000 successful calls gave `[PROVIDER_OUTAGE/hubspot/incident/3]`, with a fix line
  that says jobs are held.
- **Fix:** the caller keeps the window short, or the rule also requires `down > ok / 10`. Check when the engine
  chooses its window.

## Checked and found sound

- **Signature:** header parsing (missing `=`, `v0` only, a non-digit `t`), constant-time compare, signature
  checked before age, tolerance applied both ways (a timestamp 299 s ahead passes, by design), upper-case hex
  rejected, a second `t=` wins but is the one signed. A replay inside 300 s passes here by design; dropping it
  is the inbox's job (not in scope, not present).
- **Credentials:** the Attempt holds a templated route only (no id, no token); a 401 body that echoes the token
  comes out as `[redacted]` in `detail`; the error message is built from class and code only.
- **Classification:** 401/403 `auth`, 404 `not_found`, 409 `conflict`, 429 `rate_limit`, 5xx `server`,
  `TransportError` kinds kept as `timeout`/`connection`. 408 gives `unknown`.
- **Blind score:** no import of lab code or `FAULT_TRUTH` in `src/providers`, `src/mapping` or `src/diagnosis`
  (grep). `diagnose.ts` imports types only. The three test files skimmed import nothing from the lab either.
- A validation 400 other than `PROPERTY_DOESNT_EXIST` raises no finding. The frozen `Cause` list has no slot for
  it, so this is a gap in the contract, not in the rule.
