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
| `POST /v1/customers/:id` (form body) | the changed customer, and one `customer.updated` event. Takes `name`, `email`, `phone` and `address[line1, line2, city, state, postal_code, country]`; empty means `null`; any other field is 400 `parameter_unknown`. A deleted or unknown customer is 404 `resource_missing` |
| `GET /v1/payment_intents?limit=&starting_after=` | list, newest first |
| `GET /v1/payment_intents/:id`, `GET /v1/charges/:id` | the object, or 404 `resource_missing` |
| `GET /v1/events?limit=&starting_after=&created[gte]=&types[]=` | list, newest first |
| `POST /v1/webhook_endpoints` (form body) | the endpoint with its `secret` |
| `GET /v1/webhook_endpoints?limit=&starting_after=` | list, newest first, without the secrets: Stripe tells one at creation only |
| `DELETE /v1/webhook_endpoints/:id` | `{id, object, deleted: true}`, and nothing more is sent there; unknown is 404 `resource_missing` |
| anything else | 404 without a `code` |

`limit` defaults to 10 and is held between 1 and 100. Repeated keys are read as `types[]=a` and as
`types[0]=a` (same for `enabled_events`).

Every POST takes an `idempotency-key`. The same request with a key that was used less than 24 hours ago gets the first
answer again, with the header `idempotent-replayed: true`, and nothing else happens. Another path or body under that key is
400 with type `idempotency_error` and no `code`. Only a 200 is remembered.

## Changing a customer and listing payments: the pages followed

Read on 27 December 2026. Nothing was tried on a real account.

Customer updates refuse a name over 256 characters, an email over 512 or a phone over 20, the limits in the
customer update reference. The simulator counts Unicode code points and returns 400 `invalid_request_error`
with code `parameter_invalid_string_length`. Nothing in the form is applied, no event is emitted and the
idempotency key stays free. The lab admin can still make test data directly.

| Page | What it settles |
|---|---|
| https://docs.stripe.com/api/customers/update | the call and its fields; "Any parameters not provided are left unchanged" |
| https://stripe.dev/stripe-java/com/stripe/param/CustomerUpdateParams.Address.Builder.html | each part of the address can be sent empty by itself (`EmptyParam`) |
| https://docs.stripe.com/api/customers/delete | a deleted customer can still be read; no further operations on it |
| https://docs.stripe.com/api/idempotent_requests and https://docs.stripe.com/error-low-level | the header, 24 hours, the saved answer, `Idempotent-Replayed`, a key reused with other parameters is an error, refused input is not saved |
| https://docs.stripe.com/api/errors | `idempotency_error` |
| https://docs.stripe.com/api/payment_intents/list and https://docs.stripe.com/api/pagination | `limit` 1 to 100, default 10; `starting_after`; newest first |

Not confirmed, to be tried on a real test account before anything writes to one:

- The exact error code and message for overlong fields, how characters are counted and behaviour at the limits.
- **Whether the unnamed parts of an address keep their value.** The client sends only `address[city]` or
  `address[country]`. "Not provided are left unchanged" and the separate `EmptyParam` for each part say they are kept, but no
  page says it of the parts of an address. If Stripe replaces the whole address, a new city would wipe the street.
- That a field sent empty comes back as `null`. The page says so for `metadata` only.
- The status and `code` for changing a deleted customer (404 `resource_missing` here).
- The status of an `idempotency_error` (400 without a `code` here), and whether a 404 is remembered under its key.
- Whether a change that changes nothing makes an event. It does here.
- Two requests with one key at the same moment: real Stripe answers 409 `idempotency_key_in_use`. The sim answers one
  request at a time, so this never happens here.

The simulator does not check email syntax.
Real lists also hold payments that did not succeed; the sim only makes succeeded ones.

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
