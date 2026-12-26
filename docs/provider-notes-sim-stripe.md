# Simulated Stripe: notes

`src/sim/stripe.ts` exports `createStripeSim({ clock, seed, retryScheduleMs? })`. Lab code only. Tests:
`npx vitest run tests/sim-stripe`.

## What it serves

Every route needs `authorization: Bearer <admin.apiKey()>`; anything else gets 401 with no `code`. The host
is not checked, only the path.

| Route | Answer |
|---|---|
| `GET /v1/account` | `{id: "acct_..", object: "account"}` |
| `GET /v1/customers/:id` | the customer; a deleted one is 200 `{id, object: "customer", deleted: true}`; unknown is 404 `resource_missing` |
| `GET /v1/customers?email=&limit=&starting_after=` | list, newest first, deleted customers left out; `email` matches exactly, upper and lower case included, as Stripe documents it |
| `GET /v1/payment_intents/:id`, `GET /v1/charges/:id` | the object, or 404 `resource_missing` |
| `GET /v1/events?limit=&starting_after=&created[gte]=&types[]=` | list, newest first |
| `POST /v1/webhook_endpoints` (form body) | the endpoint with its `secret` |
| anything else | 404 without a `code` |

`limit` defaults to 10 and is held between 1 and 100. Repeated keys are read as `types[]=a` and as
`types[0]=a` (same for `enabled_events`).

## Choices the brief left open

- **A delivery handed out by `dueDeliveries()` is in flight** and is not handed out again until
  `reportDelivery` is called for it. A delivery that is never reported is never retried. So to model a webhook
  that Stripe believes arrived but that never reached us, report 200; to make Stripe retry, report a non-2xx
  status or `'failed'`.
- **Retries:** the first failure waits 1s, then 5s, 30s, 2min; the fifth failure gives the delivery up
  (`retryScheduleMs` changes this). The wait counts from the moment of the report. Reporting an unknown or
  already settled delivery id does nothing.
- **Signature time** is `clock.now()` when `dueDeliveries()` runs, not when the event was made, and the secret
  is the endpoint's secret at that same moment. A delivery queued before a rotation is signed with the new
  secret.
- **`rotateWebhookSecret()` rotates every endpoint.** The admin interface takes no endpoint id.
- **An event goes only to endpoints that existed when it was emitted.** An endpoint made later does not get
  older events; the events list still has them.
- **`customer.deleted`** carries the customer's full last fields plus `deleted: true` in `data.object`.
  `snapshot().customers` keeps deleted customers the same way, so a scorer can see who was deleted.
- **A payment makes one payment intent and one charge** and emits only `payment_intent.succeeded` (no
  `charge.succeeded`). `refund` emits `charge.refunded` with the charge; the payment intent is not changed.
- **Admin calls throw** a plain `Error` for an unknown or deleted customer, an unknown payment intent, or a
  refund larger than what is left.
- Events made in the same second keep their emit order; the list returns the later one first.

## Doubts about the real API

- Real Stripe signs with the secret current when each attempt is sent, as here, but keeps the old secret valid
  for a chosen time after a roll. The sim cuts over at once.
- Real Stripe's `customer.deleted` event may not include `deleted: true` in `data.object`. Consumers should
  go by the event `type`.
- Real Stripe answers `limit=0` or a non-numeric limit with 400. The sim falls back to 10.
- Real Stripe's retry schedule runs over days with its own timings. The default here is the brief's.
- An unknown `starting_after` is answered 400 `resource_missing` here; the real message and code were not
  checked.
- Real events also carry `api_version`, `pending_webhooks` and `request`. The sim sends only the fields in
  `StripeEvent`.
