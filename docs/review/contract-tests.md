# Contract tests across the seams: what was found

Tests: `tests/contract/{stripe,hubspot,faults}.test.ts` (helper: `tests/contract/world.ts`).
Run: `npx vitest run tests/contract --maxWorkers=2`.

**Result of the last run: 48 tests, 47 passed, 1 failed.** The one failure is mismatch M1 below, left failing
on purpose. No source file was edited.

In short: the clients and the simulators fit. Every `StripeClient` and `HubSpotClient` method works against
the real simulator state, and for every outbound fault the Attempt the client records is the one the diagnosis
rules need to name the right cause. One difference was found, and it does not change any diagnosis.

## Mismatches

### M1. The fault layer's 429 body is not the simulated HubSpot's 429 body (low: nothing reads the difference today)

- **Who disagrees:** `src/faults/layer.ts` (`RATE_LIMIT_BODY`) and `src/sim/hubspot.ts` (the rate-limit branch
  of `handle`).
- **Failing test:** `faults.test.ts` > "the injected 429 body has the same fields as the simulated HubSpot's
  own 429 body".
- **The two responses to the same `GET /crm/v3/properties/contacts`:**

  | | Simulated HubSpot at its limit | Fault layer with `rate_limit` injected |
  |---|---|---|
  | status | 429 | 429 |
  | headers | `x-hubspot-ratelimit-max`, `-remaining: 0`, `-interval-milliseconds: 10000` | the same three |
  | body | `{"status":"error","message":"You have reached your ten_secondly_rolling limit.","correlationId":"sim-<seed>-<n>","category":"RATE_LIMITS","policyName":"TEN_SECONDLY_ROLLING"}` | `{"status":"error","message":"You have reached your ten_secondly_rolling limit.","errorType":"RATE_LIMIT","policyName":"TEN_SECONDLY_ROLLING","category":"RATE_LIMITS"}` |

  The fault layer adds `errorType` and has no `correlationId`.
- **What the client makes of each:** identical. Status 429, class `rate_limit`, code `RATE_LIMITS`,
  `retryAfterMs` 10000, same message. That part is its own passing test. Only `ProviderError.detail` differs.
- **Which side the agreed wire format says is wrong:** it does not say. None of the provider notes quotes a
  429 body; `provider-notes-sim-hubspot.md` only fixes the headers ("429 has no `retry-after` header, only the
  three `x-hubspot-ratelimit-*` headers"), and both sides follow that. Going by the simulator's own rule that
  every error body carries `correlationId`, the fault layer is the one to change (add `correlationId`, and
  either side decides on `errorType`). The contract `FaultLayer` comment "the product cannot tell it is there"
  is what this breaks, and only for code that reads `detail`.

## Not mismatches, but things the next module can trip on

Each is pinned by a passing test unless marked otherwise.

1. **A held delivery goes stale.** `out_of_order` holds the signed request; its `t=` is the time
   `dueDeliveries()` ran. Released up to 300 s later it verifies; at 301 s `verifyStripeSignature` answers
   `stale_timestamp`. Diagnosis has no rule for `stale_timestamp`, so the event would then be found by the
   sweep and reported as `MISSED_WEBHOOK` instead of `OUT_OF_ORDER`. Whoever calls `releaseHeld` must do it
   inside the tolerance. (`faults.test.ts` > "a held delivery verifies only if released within the 300 s
   signature tolerance".)
2. **Upsert: `id` silently beats `properties[idProperty]`.** `upsert('contacts', 'email', 'a@x', { email:
   'b@x' })` writes `a@x` and succeeds; the simulator builds the values as `{...properties, [idProperty]: id}`.
   So an email clash only shows up as a 409 when the upsert is keyed on a different unique property (the
   product's case: keyed on the Stripe id). Found by a first draft of the conflict test, which was wrong and
   was corrected; not tested on its own.
3. **An unknown `starting_after` is `validation` (400, code `resource_missing`), not `not_found`.** A sweep
   whose checkpoint event has gone from the list gets a validation error.
4. **Several missing properties in one write:** the simulator lists them all, the client's `detail.property`
   names only the first.
5. **Create property answers 201** and the client accepts it (it takes any 2xx).
6. **A redelivery after a failed one is signed afresh,** so it verifies however long the retry wait was.
7. **Read in the code, not tested:** the fault layer throws its timeout without moving the clock, so a timed
   out Attempt has `latencyMs` 0, although the client asked for a 10 second timeout. Nothing reads latency
   in diagnosis.

## What fits

- **Stripe:** `getAccount`; `getCustomer` (live, deleted as `deleted: true`, unknown as `not_found`
  `resource_missing`); `getPaymentIntent`; `getCharge` before and after a refund; `listCustomers` paged two at
  a time with deleted ones left out; `listEvents` paged, with `created[gte]`, with `types[]`, and with all
  three together as a sweep would; a wrong key as `auth` with code `null` and no key in `detail`;
  `createWebhookEndpoint` with raw `enabled_events[]` keys (only subscribed types are delivered, a URL with a
  query string and a space survives the encoding); a delivered webhook verifies with the returned secret,
  fails on a changed body, goes stale after 300 s, and fails after `rotateWebhookSecret`.
- **HubSpot:** `getTokenInfo`; `listProperties`; `createProperty` (and a repeat as `conflict`); `upsert` twice
  leaves one object, for contacts and for deals; `upsert` adopts a contact that was already there; `update`
  (and unknown id as `not_found`); `search`; `associateDealToContact` twice leaves one link (missing contact
  as `not_found`); revoked token as `auth` with no token in `detail`; rate limit as `rate_limit` with a 10 s
  wait after which calls work; archived property, archived `idProperty` and renamed property as `validation`
  `PROPERTY_DOESNT_EXIST` with `detail.property`; email clash as `conflict` with `detail.existingId`, on
  `update` and on `upsert`; a token read through a function is picked up after a reconnect.
- **Faults, client to diagnosis:** for `auth_expired`, `rate_limit`, `provider_down`, `timeout_after_success`
  and `schema_drift`, the Attempts recorded by the real client through the fault layer were given to
  `diagnose()`, which returned exactly one finding with the cause, side and provider in `FAULT_TRUTH`.
  `timeout_after_success` really writes (one contact after the timeout, still one after the retry).
  `provider_down` gives only `server` (503) or `connection`. No HubSpot fault touches the Stripe client.
- **Faults, webhooks:** `bad_signature` really rotates the secret and the secret on file rejects the delivery
  as `bad_signature`; `dropped_webhook` delivers nothing and the event is still in `listEvents`;
  `duplicate_webhook` gives 2 to 4 copies that all verify and share one event id; `out_of_order` holds, then
  releases newest first, and the released deliveries verify.

## Not covered

- **The webhook faults and `worker_crash` are only half a chain here.** `duplicateDeliveries`,
  `outOfOrderEvents`, `sweepRecovered`, `webhookRejections` and `expiredLeases` are written by the sync engine
  (`src/sync`), which did not exist when these tests were written. The tests check what the receiver would be
  handed, then pass hand-built evidence of that shape to `diagnose()`. Whether the engine records that
  evidence is not tested here.
- No database is used; nothing here touches the queue or tenancy.
- A Stripe 429 (the simulator has none), HubSpot 207 partial results, search paging, the `timeoutMs` option,
  and HubSpot scopes (not enforced by the simulator).
- Nothing was checked against the real Stripe or HubSpot APIs.
