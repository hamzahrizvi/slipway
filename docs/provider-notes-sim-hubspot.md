# Simulated HubSpot: notes

`createHubSpotSim({ clock, seed })` in `src/sim/hubspot.ts`. State is in memory. It follows the wire format
agreed for this project; where that differs from what the real API is believed to do, the agreed format wins
and the doubt is listed here. Nothing below was checked against the live API; the webhooks and the search follow
HubSpot's public documentation, read on 26 December 2026.

## What it serves

| Call | Answer |
|---|---|
| `POST /oauth/v2/private-apps/get/access-token-info` | 200 `{userId, hubId, appId, scopes}` |
| `GET /crm/v3/properties/{type}` | 200 `{results}` |
| `POST /crm/v3/properties/{type}` | **201** with the property; 409 if the name exists |
| `POST /crm/v3/objects/{type}/batch/upsert` | 200 `{status: "COMPLETE", results}` each with `new` |
| `GET /crm/v3/objects/{type}/{id}` | 200 with the object and the `properties` asked for; 404 if missing. With `idProperty` the id is that unique property's value |
| `POST /crm/v3/objects/{type}/batch/read` | 200 `{status: "COMPLETE", results}` with the `properties` asked for, for 1 to 100 `inputs: [{id}]`. An optional top-level `idProperty` names the unique field to read by. **207** with `numErrors` and `errors` as well when some ids do not exist. With `propertiesWithHistory: [name]` each record also has the history of those properties, `{name: [{value, timestamp, sourceType}]}`, newest first and `[]` when it never had a value |
| `PATCH /crm/v3/objects/{type}/{id}` | 200 with the object; 404 if missing |
| `POST /crm/v3/objects/{type}/search` | 200 `{total, results}`, and `paging.next.after` while there are more |
| `PUT /crm/v4/objects/deals/{dealId}/associations/default/contacts/{contactId}` | 200 `{}`; 404 if either is missing |
| `DELETE /crm/v4/objects/deals/{dealId}/associations/contacts/{contactId}` | 204 even if the link was already gone |

The token is checked first (401), then the rate limit (429). A valid CRM request without its permissions gets
403 `MISSING_SCOPES` and changes nothing. Token info needs no CRM permission.

| Operation | Required for each type (`contacts` or `deals`) |
|---|---|
| List or create properties | `crm.schemas.{type}.read` or `crm.schemas.{type}.write`, respectively |
| Get, batch read or search | `crm.objects.{type}.read` |
| Upsert or patch | `crm.objects.{type}.write` |
| Add or remove a deal association | Object write permission for both types |

## Values and reads

Upserts and patches return 400 `VALIDATION_ERROR` for the following values. Validation runs before any record in
the request changes. An empty string or null can clear a field.

- A number that is not a finite decimal number. Signs, fractional parts and exponents are allowed.
- A date or datetime outside the supported forms of integer milliseconds since the epoch, an ISO calendar date,
  or an ISO timestamp with a time zone. Impossible dates such as 30 February are refused.
- An enumeration value absent from the field's `options`. This account uses the `default` pipeline and stages
  `appointmentscheduled`, `qualifiedtobuy`, `presentationscheduled`, `decisionmakerboughtin`, `contractsent`,
  `closedwon` and `closedlost`. Its currencies are EUR, USD, GBP, JPY and KWD, the five used by the score.

Single and batch reads are immediate. Search omits a new or changed record for exactly ten seconds from its last
write. All three return `null` for an explicitly requested field that exists but has never been filled. Unknown
and archived fields are omitted from the result.

**Still to compare with a real account** are the permissions per route (especially associations), error bodies,
accepted number and date formats, field options and the exact delay and visibility of old values during indexing.
Also check nulls, batch reads by email or a custom id, and the answer when none of a batch exists. In particular,
reading a contact by a nonexistent `idProperty` gives 400 with `PROPERTY_DOESNT_EXIST` here. The real reply is unknown.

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
- **A uniqueness conflict changes nothing on the refused record.** In a batch, earlier inputs can stay written
  on a 409. Slipway upserts one at a time.

- **A property made through the API has `createdAt`.** Slipway tells by it that a field was removed and made anew. The
  reference lists it for every property but does not require it
  (https://developers.hubspot.com/docs/api-reference/legacy/crm/properties/get-properties); the default ones here have none.
- **Upsert and PATCH answer with every property the record has.** Slipway remembers from that answer what HubSpot holds, and
  reads the mapped fields that it leaves out within a minute. The real API may answer with little more than the properties
  that were written: then nearly every changed record is read again, 100 in a call.
- **The history of a property** has the shape of the reference
  (https://developers.hubspot.com/docs/api-reference/latest/crm/objects/objects/batch/get-objects, read on 30 December 2026).
  Its order is not documented, so Slipway sorts it. Batch calls are limited to 100 records in the guide, which names no smaller
  number for a read with history: look at that with the first real account.
- **No two changes share a time.** When the lab's clock stands still, `createdAt`, `updatedAt` and the times in a history are
  still each a millisecond later than the one before, because in a real account two changes are never made at one moment.
- **Search returns only the default properties** (email and names for contacts) plus those named in `properties`, as
  HubSpot's documentation says. The docs disagree on whether dates and `hs_object_id` are among the defaults.
- **Batch upsert keyed on our own property answers 409 with the other contact's id when the email is taken.** Users
  report the same of the real service on HubSpot's forum, though its documentation does not mention it.

## A removed property that comes back

`admin.archiveProperty` removes a property and `admin.restoreProperty` is the Restore button in HubSpot's settings.

What HubSpot's page says (https://knowledge.hubspot.com/properties/organize-and-export-properties, read on 28 December 2026):
a property can be archived although records have values, it can be restored from the Archived tab, and after 90 days it is
deleted for good. The API reference calls the removal a move "to the recycling bin"
(https://developers.hubspot.com/docs/api-reference/latest/crm/properties/delete-property).

**Not confirmed**, because neither page says it. Look at each with the first real account:

- That a restored property has its old values again on every record, and its old `createdAt`. Here it has both. If the real
  one came back with a new `createdAt`, Slipway would take it for a new field and remember it as empty until each record's next sync.
- That a property made anew under the same name starts empty, with a new `createdAt`, and that the old one is then gone for
  good. It is so here. On HubSpot's forum one user says that the old values came back this way
  (https://community.hubspot.com/t5/APIs-Integrations/Deleting-company-property-group-and-then-recreating-reemerges/m-p/309189),
  and another that the name of a removed property stays taken
  (https://community.hubspot.com/t/deleted-custom-property-internal-name-still-reserved/160300).
- That restoring gives no webhooks and does not move the time of a record's last change. Here it does neither.
- That a restored property has its old history, with the old times. It has here. If the real one gave the values the time at which
  they were restored, Slipway would take them for typed by a person after its last write.

The 90 days are not simulated.

## Webhooks

`admin.registerWebhook(url)` gives the app's client secret. From then on `admin.dueDeliveries()` hands out what is due,
signed, and `admin.reportDelivery(id, status)` says how it was answered, as in the simulated Stripe. Without a listener
nothing is kept or sent, and a change from before it was registered is never sent. Contacts only, not deals.

Pages this follows:

- Payload, batches, retries: https://developers.hubspot.com/docs/api-reference/legacy/webhooks/guide and its newer copy
  https://developers.hubspot.com/docs/api-reference/latest/webhooks/guide
- Signatures: https://developers.hubspot.com/docs/api/webhooks/validating-requests and
  https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/request-validation
- Private apps, whose webhooks can only be set up by hand in the app's settings:
  https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/create-and-edit-webhook-subscriptions-in-private-apps
- Search: https://developers.hubspot.com/docs/api-reference/search/guide
- Ids after a merge: https://developers.hubspot.com/changelog/breaking-change-primary-record-id-now-preserved-after-merge

**An event id is not promised to be unique.** Both guides say of `eventId`: "This value is not guaranteed to be unique."
They also say a notification can arrive twice, and that order is not guaranteed (`occurredAt` gives it). The simulator's own
ids are unique and in order, so a receiver that relies on that passes here and can lose a change on the real service.

| What | Here |
|---|---|
| Kinds | `contact.creation`, `contact.deletion`, `contact.merge`, `contact.propertyChange` |
| Every event | `objectId`, `subscriptionType`, `changeSource`, `eventId`, `subscriptionId`, `portalId`, `appId`, `occurredAt` (ms), `attemptNumber` (0 at first) |
| An edit | one event for each changed field, with `propertyName` and `propertyValue`; an emptied field has `''` |
| A merge | `primaryObjectId` (the one that stays), `mergedObjectIds`, `numberOfPropertiesMoved`; no `newObjectId`, because no new contact is made |
| One delivery | a JSON array of up to 100 events, of any kinds and contacts |
| Signature | `x-hubspot-signature-v3`: base64 HMAC-SHA256, keyed with the client secret, of method + decoded address + body + `x-hubspot-request-timestamp` (ms). Also the older `x-hubspot-signature`: hex SHA-256 of secret + body, with `x-hubspot-signature-version: v1` |
| Not answered with a 2xx | the whole delivery again, same events, `attemptNumber` one higher; ten retries within 24 hours, then given up |

- **Every field of a contact is subscribed to.** On the real service each field is a subscription of its own.
- **`changeSource` is `INTEGRATION` for any write through the API and `CRM_UI` for a person.** It does not say which app
  wrote, so another app's edit looks exactly like our own write coming back.
- **A write of the value that is already there gives no event**, though it does move the time of the last change.

Could not be confirmed in the documentation:

- That an app hears about its own API writes. A HubSpot employee once wrote on the forum that it does not; users there
  report that it does. The simulator sends them, which is the harder case.
- That a new contact also gives one `contact.propertyChange` for each field it was made with. Users report it, and the
  simulator does it.
- That a write of an unchanged value gives no event, and what `propertyValue` is for an emptied field.
- The values of `changeSource`: the guide's examples only show `ACADEMY` and `IMPORT`; the two used here come from the forum.
- The name `subscriptionType`: the table of fields has it, but the guide's example has `eventType` in its place.
- That v3 is sent with these webhooks. The guide describes only v1 for them; the signature page calls v3 the latest and
  says requests also carry older versions. A receiver should check v3, since v1 does not cover the time.
- What `objectId` is in a merge (here the contact that stays), and whether the other contact also gives a
  `contact.deletion` (here it does not).
- When the ten retries come (the times here are ours, from 10 seconds to 6 hours, without HubSpot's random spread), and
  whether a 3xx is retried: the guide names 4xx, 5xx, no connection and no answer in five seconds. Here anything but a 2xx is.
- A merge keeps the id of the contact that stays. The changelog makes that the rule from 1 March 2027; until then the real
  service makes a new contact with a new id unless the account has opted in.

## The time of the last change

Every write to a contact, a merge included, moves `updatedAt`. The same time can be read as the property
`lastmodifieddate`, on a get or a search that names it, and searched on:

    {"filterGroups": [{"filters": [{"propertyName": "lastmodifieddate", "operator": "GTE", "value": "<ms>"}]}],
     "sorts": [{"propertyName": "lastmodifieddate", "direction": "ASCENDING"}], "limit": 100, "after": "100"}

- 10 results a page unless `limit` says otherwise, at most 200. `paging.next.after` is there only while there are more.
  Paging stops at 10,000 results with a 400, as documented. A contact that changes between two pages moves to the end,
  so the others move up one and one of them can be missed.
- Without `sorts` the order is that of creation, as documented.
- **A deleted or merged-away contact is in no search**, so polling alone never learns of it.
- The real search is a few moments behind and takes five calls a second. Here the delay is fixed and only the
  ordinary rate limit counts.
- `lastmodifieddate` is not in the list of properties, so writing it is refused as an unknown property. The real API lists
  it as read-only. Deals have `hs_lastmodifieddate` on the real service and nothing here.

## Left out on purpose

- Boolean validation, date-only midnight restrictions, and separate limits for search are left out.
- Objects carry only the properties written to them (no `hs_object_id`, `createdate`), apart from
  `lastmodifieddate` as above.
- Search supports `EQ`, and `GTE` on a contact's `lastmodifieddate`. Any other operator or sort is a 400.
- Links between deals and contacts give no webhook. A contact that was deleted cannot be restored, and one that was merged
  away is a 404 (the real API answers with the contact that stays).
- Archiving a property takes its values off every record until it is restored (see above). Renaming moves them to the new name.
- `opts.timeoutMs` is ignored: the simulator always answers. Timeouts belong to the fault layer.
- The seed only shapes tokens (`pat-sim-<seed>-<n>`), correlation ids and `hubId`. Nothing is random.
