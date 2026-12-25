# Simulated HubSpot: notes

`createHubSpotSim({ clock, seed })` in `src/sim/hubspot.ts`. State is in memory. It follows the wire format
agreed for this project; where that differs from what the real API is believed to do, the agreed format wins
and the doubt is listed here. Nothing below was checked against the live API.

## What it serves

| Call | Answer |
|---|---|
| `POST /oauth/v2/private-apps/get/access-token-info` | 200 `{userId, hubId, appId, scopes}` |
| `GET /crm/v3/properties/{type}` | 200 `{results}` |
| `POST /crm/v3/properties/{type}` | **201** with the property; 409 if the name exists |
| `POST /crm/v3/objects/{type}/batch/upsert` | 200 `{status: "COMPLETE", results}` each with `new` |
| `PATCH /crm/v3/objects/{type}/{id}` | 200 with the object; 404 if missing |
| `POST /crm/v3/objects/{type}/search` | 200 `{total, results}` |
| `PUT /crm/v4/objects/deals/{dealId}/associations/default/contacts/{contactId}` | 200 `{}`; 404 if either is missing |

Order of checks on every call: token (401), rate limit (429), then the route.

## Choices a client writer should know

- **Create property returns 201**, as the real API is believed to. The agreed format gives no status for it.
  A client that accepts only 200 will fail here.
- **Token info** reads the token from `tokenKey` in the body, and falls back to the Bearer header when the
  body has none. It counts toward the rate limit like any other call.
- **429 has no `retry-after` header**, only the three `x-hubspot-ratelimit-*` headers, so a client waits the
  full 10 seconds even when the window frees sooner. The same three headers are on every authenticated
  response. Calls refused with 429 do not count toward the window; 401s do not either.
- **Every 409 uses category `CONFLICT`**, including a property name that exists. The real API is believed to
  use `OBJECT_ALREADY_EXISTS` for the property case.
- **Unique value clash is a 409 for any unique property**, with message `Contact already exists. Existing ID:
  N` (or `Deal already exists. ...`), on upsert and on PATCH. The real API is believed to answer 400
  `CONFLICTING_UNIQUE_VALUE` for custom unique properties and 409 only for contact email.
- **`email` is listed with `hasUniqueValue: true`** so it can be an `idProperty`. The real API lists it as
  false and treats it as unique anyway.
- **A missing or archived `idProperty` returns the 400 `PROPERTY_DOESNT_EXIST` body** naming it. An existing
  but non-unique one returns a plain 400 `VALIDATION_ERROR`.
- **Several unknown properties in one write** are all listed in the one 400 message.
- **A refused write changes nothing**, but a batch is not atomic: with several inputs, the ones before the
  refused input stay written.

- **Search returns only the default properties** (email and names for contacts) plus those named in `properties`, as
  HubSpot's documentation says. The docs disagree on whether dates and `hs_object_id` are among the defaults.
- **Batch upsert keyed on our own property answers 409 with the other contact's id when the email is taken.** Users
  report the same of the real service on HubSpot's forum, though its documentation does not mention it.

## Left out on purpose

- Scopes are returned by token info but not enforced: no 403.
- Property values are not checked against the property type; everything is stored as a string.
- Emails are compared exactly; the real API lower-cases them.
- Objects carry only the properties written to them (no `hs_object_id`, `createdate`, `lastmodifieddate`).
- Search supports `EQ` only (anything else is a 400), has no paging.
- Archiving a property also drops its values from existing objects. Renaming moves them to the new name.
- `opts.timeoutMs` is ignored: the simulator always answers. Timeouts belong to the fault layer.
- The seed only shapes tokens (`pat-sim-<seed>-<n>`), correlation ids and `hubId`. Nothing is random.
