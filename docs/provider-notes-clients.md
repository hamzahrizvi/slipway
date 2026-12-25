# Provider clients: notes for whoever wires them up

Code: `src/providers/{http,stripe,hubspot,webhook}.ts`. Tests: `tests/providers`. Everything follows the
agreed wire format; the points below are where that format left a choice, and what was chosen.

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
  `{ property }` for a missing property and `{ existingId }` for a 409 that names one. A 409 without
  "Existing ID: n" (a property that already exists) keeps the whole body.
- **`retryAfterMs`**: a numeric `retry-after` header is honoured on any error status. The interval header
  and the 10 second default apply to a 429 only. A `retry-after` given as a date is ignored.
- **An empty id throws a plain `Error` before anything is sent** (no Attempt), because
  `GET /v1/customers/` would list every customer.
- **A 2xx whose body is not JSON** is a `ProviderError` with that status and class `unknown`. An empty 2xx
  body gives `undefined`.
- **A transport that throws something other than `TransportError`** becomes class `unknown`, status `null`,
  with the original error as `cause`.
- **Header names are trusted to be lower-case**, as the `Transport` contract says. They are not normalised.

## Signature check

- Signature first, age second: a wrongly signed old delivery is `bad_signature`, not `stale_timestamp`.
- A timestamp more than the tolerance in the *future* is also `stale_timestamp`.
- The hex is compared as text, so an upper-case signature is `bad_signature`.
- Parts other than `t` and `v1` (such as `v0`) are ignored. With no `t` or no `v1` the header is `malformed`.

## Known ceilings

- Responses are cast to their types, not validated. A provider that returns the wrong shape is found by the
  caller, not here. `zod` is installed if this needs tightening.
- `upsert` with a 2xx and no result throws `unknown` with status 200, but the Attempt for that call was
  already recorded as a success.
- `search` returns the first 10 matches and does not page.
- The timeout is a constant 10 seconds (`DEFAULT_TIMEOUT_MS`); the client options have no way to change it.

## Doubts about the real APIs (not checked against them)

- Real HubSpot batch upsert can answer 207 with per-input errors. The agreed format only has 200.
- `getTokenInfo` sends the Bearer header as well as `tokenKey` in the body. The real endpoint may not need
  the header.
- Stripe's 429 handling was not specified. It gets the same rule: `retry-after`, else 10 seconds.
