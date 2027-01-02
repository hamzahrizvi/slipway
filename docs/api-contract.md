# API contract for the web UI

Written by the web module so the server (`src/api`) can be built to it. The TypeScript source of truth is
`web/src/api.ts`: the types below are defined there, and `realApi` in that file makes exactly these calls.

All paths are under `/api`. Bodies and responses are JSON. Times are ISO 8601 strings. Money amounts are in
the smallest currency unit. A failed call answers with a non-2xx status and `{ "error": "one plain sentence" }`,
which the UI shows as written. A refused change (a `POST`, `PATCH` or `DELETE` the page made) keeps its message in
view until a change pressed after it is answered or the visitor closes it; a reload of the page's data does not clear it,
nor does a late answer to an earlier press. A
`POST /api/lab/payments` above 100,000,000 (1000000.00 EUR) is refused with a sentence that names that largest amount.

An answer counts as the server's own when it is a 2xx with one of the shapes below, or an error whose body has `error` and
nothing else. A 502 or a 504 never does, and a 503 only from `POST /api/sandbox` (every sandbox is in use). Anything else, a
loading page or a server that is stopping included, is no answer, like no connection, and the UI uses its own words: the
demo cannot be reached, or, for a change, no answer came, so it may not have been made. After five seconds without an answer
it says that the demo may be waking up, or that a go-live check is still running. After two minutes it gives the call up.

## Endpoints

| Method and path | Request body | Response |
|---|---|---|
| `POST /api/sandbox` | none | `{ expiresAt: string }` and a `slipway_session` cookie that names the visitor's sandbox |
| `GET /api/connections` | none | `Connection[]`, one per provider |
| `POST /api/connections/:provider/reconnect` | none | `Connection` (the reconnected one); `409` for `stripe` while Stripe refuses our key, and then nothing was renewed |
| `GET /api/golive` | none | `Gate[]`, all eight, in checklist order |
| `POST /api/golive/:gate/check` | `{ signedOffBy?: string }` (required for `sign_off`) | `Gate[]` after the check; `409` if an earlier gate has not passed |
| `GET /api/golive/documents/:name` | none | An HTML page: `mapping`, `test-report` or `runbook`. Its `401` is a page too: the demo has ended, with a link back |
| `GET /api/lab` | none | `LabState` |
| `POST /api/lab/customers` | `{ name: string, email: string }` | `LabState` |
| `PATCH /api/lab/customers/:id` | `{ name?: string, email?: string }` | `LabState` |
| `POST /api/lab/payments` | `{ customerId: string, amount: number }` | `LabState` |
| `POST /api/lab/payments/:id/refund` | none | `LabState`; `409` when it has already been refunded in full. No page uses it |
| `POST /api/lab/faults/:faultId` | none | `LabState` (fault switched on) |
| `DELETE /api/lab/faults/:faultId` | none | `LabState` (fault switched off) |
| `GET /api/incidents` | none | `Incident[]`, newest first |
| `POST /api/incidents/:id/replay` | none | `Incident` after its affected records were queued again; `409` when it touched none |
| `GET /api/score/runs` | none | `NightlyRun[]`, newest first, failed runs included |

`:provider` is `stripe` or `hubspot`. `:gate` is a `GateId`. `:faultId` is a `FaultId` from `src/core/types.ts`.

The UI polls: `GET /api/lab` every 0.5 s on the Break it page, `GET /api/connections` and `GET /api/incidents`
every 2 s on their pages. The other pages load once (the first page: `GET /api/lab`) and again after each action, a refused one included, and ask
`GET /api/score/runs` every 10 s, which costs the database nothing, to know whether the demo is still there. A page that
cannot load tries every 2 s. No page has more than two of these waiting for an answer. A page whose tab is not looked at
(`document.hidden`) asks for nothing, and loads at once when it is looked at again; a run of checks that was pressed goes on.
Each check of such a run is a call of its own, and the page shows its answer before it makes the next one.

## Shapes

```ts
interface Connection {
  provider: 'stripe' | 'hubspot';
  status: 'active' | 'paused_auth' | 'paused_outage' | 'disconnected';
  account: string;              // name shown on the card
  lastEvent: string | null;     // e.g. "customer.updated received"
  lastEventAt: string | null;
  label: string;                // how it is doing, "Connected" when nothing is wrong; SPEC.md, "How a connection reads"
  tone: 'ok' | 'wait' | 'bad';
  note: string | null;          // what is wrong and what to do, when that is more than its incidents say
  incidents: { id: string; cause: Cause }[]; // the open ones about it, oldest first
  reconnectedAt: string | null; // when the visitor last reconnected it
  stillDown: boolean;           // whether it still gave no answer at that moment; it is asked once, and a refusal is an answer
}

type GateId = 'credentials' | 'permissions' | 'required_fields' | 'mapping'
            | 'dry_run' | 'test_run' | 'sign_off' | 'live';

interface Gate {
  id: GateId;
  status: 'passed' | 'failed' | 'waiting';
  evidence: string;             // one or two plain sentences
  details: string[];            // one line per record or field behind it; may be empty
  checkedAt: string | null;
}

interface LabState {
  stripe: {
    // sharedContactId: the contact of another customer with the same email, when this one has none of its own
    // note: a full sentence when that contact carries another name: whose details stand, and which name was not copied
    customers: { id: string; name: string; email: string; sync: 'in_sync' | 'pending'; sharedContactId: string | null; note: string | null }[];
    payments: { id: string; customerId: string; amount: number; currency: string; sync: 'in_sync' | 'pending' }[];
  };
  hubspot: {
    contacts: { id: string; stripeCustomerId: string; name: string; email: string }[];
    deals: { id: string; stripePaymentId: string; amount: number; contactId: string | null }[];
  };
  activeFaults: FaultId[];
  live: boolean;                // false until go-live passes: changes are stored and wait
  changed: string[];            // ids of the customers and payments the visitor added, edited or took, the last one first
  // newest first by `at`, at most 50. incidentId: the incident the line is about, when it is about one
  feed: { id: number; at: string; kind: 'action' | 'fault' | 'effect' | 'recovery'; text: string; incidentId: string | null }[];
}

interface Incident {
  id: string;
  cause: Cause;                 // src/core/types.ts
  side: Side;                   // src/core/types.ts
  provider: 'stripe' | 'hubspot' | null;
  state: 'open' | 'recovering' | 'resolved';
  detectedAt: string;
  resolvedAt: string | null;
  summary: string;
  fix: string;                  // the UI makes the words "Connections page" in it a link
  // the fault that keeps it open until it is switched off: schema_drift, provider_down or rate_limit, while that one is on
  demoFault: FaultId | null;
  affected: string[];           // Stripe ids of the records it touched
  // by Stripe id: "49.00 EUR from Ada Example", "49.00 EUR, no customer", or a customer's name. An id with nothing stored is left out
  about: Record<string, string>;
  // what was done, oldest first. `at`: when a replay was pressed, null for the others. The text of a replay says how it ended
  // once that is known: "Replayed: 1 record queued again. The record got through."
  actions: { text: string; at: string | null }[];
}

interface NightlyRun {
  id: string;
  startedAt: string;
  seed: number;
  status: 'passed' | 'failed';  // passed: nothing lost, nothing duplicated, every cause identified
  faultsInjected: number;
  recordsLost: number;
  recordsDuplicated: number;
  causesCorrect: number;
  causesTotal: number;
  note: string | null;          // why it failed, when it did
}
```

## What the UI relies on

- `sync` on a Stripe-side row is the server's own verdict: `in_sync` only when the HubSpot copy matches the
  current Stripe record. The UI pairs rows by `stripeCustomerId` and `stripePaymentId` and does not compare fields.
- `out_of_order` and `worker_crash` end by themselves: they leave `activeFaults` once they have hit a record. The other
  eight, `rate_limit` and `provider_down` included, stay on until they are switched off, or for `bad_signature` and
  `auth_expired` until the provider is reconnected.
- `schema_drift` is set off by a payment, `out_of_order` by a customer added or edited, the others by any change. The name
  and text of each fault are `FAULTS` in `src/core/types.ts`.
- A customer added through `POST /api/lab/customers` is created and then updated at once (a tag HubSpot does not get),
  as a sign-up that saves in two steps: `out_of_order` needs two events about one record. A customer edited through
  `PATCH /api/lab/customers/:id` is tagged too, a second later, because Stripe's event times are whole seconds. A payment taken through
  `POST /api/lab/payments` gets the description `Order <number>`, which is the deal's name.
- The records in `changed` are shown on top of the table, in that order, and the others below in the order they come in. The
  list changes only with `POST /api/lab/customers`, `PATCH /api/lab/customers/:id` and `POST /api/lab/payments`, so nothing
  that arrives by itself moves a row.
- `feed` names a customer as "Ada Example (cus_1)" and a payment as "49.00 EUR (pi_1) from Ada Example (cus_1)", when it was
  added, edited or taken and when it arrived. When a customer arrives, the name is that of its contact in HubSpot.
- While `live` is false, a `pending` row whose id is in `changed` says that it is stored and goes to HubSpot once live. The
  company's older records say nothing: they were there before it connected, so no change of theirs waits.
- The first page takes "go live" from `live` and "take a payment" from a payment's id in `changed`. That a fault was switched
  on and that an incident was read is known to the browser alone (`slipway_steps` in `localStorage`), for the demo whose mark
  stands beside it.
- `feed` entries are full sentences. The UI adds nothing to them but the time and the kind, and makes an entry with an
  `incidentId` a link to that incident.
- Besides what the visitor did, `feed` says once: that Slipway noticed an incident and that it was resolved; how each replay
  ended; that events came twice or out of order, for every time that fault is switched on (these raise no incident); and that a customer
  added or edited, or a payment, has reached HubSpot. Two changes to one record that arrive together get one line.
- The line for a fault that is switched on ends with its `slow` text from `FAULTS`, for the three that take half a minute or
  a minute to be noticed.
- Sign-off is refused without a name.

## Demo mode

Every call except `POST /api/sandbox` answers `401` without a valid sandbox cookie. `realApi` handles that
itself: on a `401` it calls `POST /api/sandbox` once, for all tabs together. On a first visit or after a reload it then sends
the refused call again. A page that had shown a sandbox does not: what was pressed was meant for the old one. It says that the
demo has ended and a new one has started, and loads anew. The tabs share one cookie, so each new sandbox gets a mark in
`localStorage` (`slipway_demo`), by which another tab knows that its sandbox was replaced.
A sandbox expires an hour after it was made, and its customer is deleted then; a call that is being served at that
moment gets the same `401` "This sandbox has expired. Start a new one."

A build calls the endpoints above by default. Build or run with the flag `VITE_API=demo` to get the
in-memory demo in `web/src/api.ts` instead (clearly marked there). The demo invents customers, payments and
incidents so the pages can be tried without a server, and never invents score rows: its `GET /api/score/runs`
stand-in returns an empty list.
