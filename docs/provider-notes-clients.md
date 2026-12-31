# Provider clients: notes for whoever wires them up

Code: `src/providers/{http,fetch,stripe,hubspot,webhook}.ts`. Tests: `tests/providers`, and `tests/contract` over the network. Everything follows the
agreed wire format; the points below are where that format left a choice, and what was chosen.

## The transport over the network

`fetchTransport` in `src/providers/fetch.ts`, on Node's own `fetch`. The tests run it against web servers on the same PC.

- **The time limit covers the whole answer**, body included. Past it: `timeout`.
- **Every other failure to get a complete answer is `connection`**: refused, no such host, broken before or during the
  answer, an answer that is not HTTP. A write whose connection broke may still have been carried out, as with a timeout.
- **Redirects are not followed.** The 3xx comes back as the answer (class `unknown`).
- **A key or address with a character HTTP does not allow** (a line break inside a pasted key) is a plain `Error`, so class
  `unknown`: nothing was sent, and trying again does not help.
- **Node's own errors are dropped**, because some quote the authorization header or the answer. So the log does not say
  why a connection failed (no such host, refused, certificate).

## Choices another module may trip over

- **Routes keep the object type.** HubSpot routes read `POST /crm/v3/objects/contacts/batch/upsert` and
  `PATCH /crm/v3/objects/deals/:id`. `contacts` and `deals` are not ids and say which flow failed. Only real
  ids are templated (`:id`, `:dealId`, `:contactId`). Match on the route's start if you do not care which.
- **Brackets in Stripe keys are sent raw**: `created[gte]=`, `types[]=`, `enabled_events[]=`. Values are
  percent-encoded (a space is `%20`, not `+`). `URLSearchParams` reads both forms.
- **`Attempt.at` is when the call started**; `latencyMs` is the Clock's time from then to the answer.
- **The attempt sink is awaited and not guarded.** If it throws, the call fails with the sink's error, even
  when the provider call itself worked or failed with a `ProviderError`.
- **`ProviderError.message` is always the default** (`hubspot validation PROPERTY_DOESNT_EXIST`). The
  provider's own text is only in `detail`, with our key or token replaced by `[redacted]` if it was echoed.
- **`code`**: Stripe `error.code` only (a 401 has none, so `null`; `error.type` is not used). HubSpot
  `category`, except a 400 whose message carries `PROPERTY_DOESNT_EXIST`, which gets that as its code.
- **`detail`**: the parsed error body, or `undefined` if it was not JSON. Two cases replace it, as agreed:
  `{ properties }` for missing properties and `{ existingId }` for a 409 that names one. `properties` has only names that
  the call itself sent, all that the answer lists as missing, and is empty when it lists none. A 409 without
  "Existing ID: n" (a property that already exists) keeps the whole body.
- **`retryAfterMs`**: a numeric `retry-after` header is honoured on any error status and is at least 1 second. The interval header
  and the 10 second default apply to a 429 only. A `retry-after` given as a date is ignored.
- **An empty id throws a plain `Error` before anything is sent** (no Attempt), because
  `GET /v1/customers/` would list every customer.
- **A 2xx whose body is not JSON** is a `ProviderError` with that status and class `unknown`, without a `cause`: the
  parser's message quotes the body, which may echo the key. An empty 2xx body gives `undefined`.
- **`updateCustomer` needs an idempotency key** and throws a plain `Error` without one, before anything is sent. The caller
  makes the key, keeps it with the change and sends the same one on every retry. Stripe advises against personal data in it.
- **`createWebhookEndpoint` takes an idempotency key too**, optional. The same key gives the first answer again, secret included,
  also when that endpoint was deleted since: after a delete, use a new key.
- **A transport that throws something other than `TransportError`** becomes class `unknown`, status `null`,
  with the original error as `cause`.
- **Header names are trusted to be lower-case**, as the `Transport` contract says. They are not normalised.

## Signature check: Stripe

- Signature first, age second: a wrongly signed old delivery is `bad_signature`, not `stale_timestamp`.
- A timestamp more than the tolerance in the *future* is also `stale_timestamp`.
- The hex is compared as text, so an upper-case signature is `bad_signature`.
- Parts other than `t` and `v1` (such as `v0`) are ignored. With no `t` or no `v1` the header is `malformed`.

## Signature check: HubSpot

Written from HubSpot's page on request validation, read on 31 December 2026
(https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/request-validation). Not tried on a real webhook.

- **The address is decoded as a whole**, as the page's text says and the simulator does. The page's own code samples decode only
  the part after the question mark. The two differ only when the path has an encoded character, so give HubSpot an
  address without one.
- **`req.url` has to be the address that HubSpot was given**, `https://` and the public name included. Behind a proxy the server
  sees another one, and every v3 signature then fails.
- Signature first, age second, as for Stripe. A v3 or v1 that does not have the form of a signature is `malformed`.
- HubSpot's guide does not say which values `changeSource` can have. `INTEGRATION` is read as an app, `CRM_UI` as a person, the
  rest as `unknown`. Its page on signatures shows `CRM`, the guide `ACADEMY` and `IMPORT`.
- `contact.privacyDeletion` and `contact.restore` are kinds of their own in the guide, and left out here.

## Known ceilings

- Responses are cast to their types, not validated. A provider that returns the wrong shape is found by the
  caller, not here. `zod` is installed if this needs tightening.
- `upsert` with a 2xx and no result throws `unknown` with status 200, but the Attempt for that call was
  already recorded as a success.
- `search` returns the first 10 matches and does not page.
- `changedContacts` does not slow itself down. HubSpot allows five searches a second for the whole account; past that comes the usual 429,
  which ends the question.
- The timeout is a constant 10 seconds (`DEFAULT_TIMEOUT_MS`); the client options have no way to change it.

## Doubts about the real APIs (not checked against them)

- Real HubSpot batch upsert can answer 207 with per-input errors. The agreed format only has 200.
- `getTokenInfo` sends the Bearer header as well as `tokenKey` in the body. The real endpoint may not need
  the header.
- Stripe's 429 handling was not specified. It gets the same rule: `retry-after`, else 10 seconds.
