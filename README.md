# Slipway

[![ci](https://github.com/hamzahrizvi/slipway/actions/workflows/ci.yml/badge.svg)](https://github.com/hamzahrizvi/slipway/actions/workflows/ci.yml)
[![nightly score](https://github.com/hamzahrizvi/slipway/actions/workflows/nightly.yml/badge.svg)](https://github.com/hamzahrizvi/slipway/actions/workflows/nightly.yml)

Slipway takes a company from "we signed up" to "our systems are connected and live", then keeps the connection
healthy. The first connection is Stripe payments into HubSpot CRM.

It is the work of an implementation engineer turned into software: a go-live checklist checked by code, a sync that does
not lose or duplicate records, and incidents that say what went wrong, whose side it is on and how to put it right.

![An incident: HubSpot refused a call because the login expired, whose side it is on, what to do, and which record waits](docs/img/03-incident.png)

> **Status: 0.1.0, in active development.** Everything runs against simulated Stripe and HubSpot accounts. It has not
> been connected to a real Stripe or HubSpot account yet, and there is no hosted demo yet. Every company, person and
> payment in it is invented. See the [roadmap](ROADMAP.md) and the [changelog](CHANGELOG.md).

## See it working

| | |
|---|---|
| ![The go-live checklist with its first gates passed](docs/img/01-go-live.png) | **Go live in eight checked steps.** Credentials, permissions, required fields, mapping, dry run, test run, sign-off, live. Code checks each one and keeps the evidence. The mapping document, test report and runbook are written from the same records. |
| ![The HubSpot connection paused because the login was refused](docs/img/02-connection-paused.png) | **Break it on purpose.** Expire the HubSpot login. The connection pauses, changes are held instead of failing, and the incident above is raised. |
| ![Every record in sync again after the login was renewed](docs/img/04-recovered.png) | **Watch it recover.** Reconnect, and what was held goes through, once. The activity list shows each cause and its effect. |

## Try it on your computer

You need [Node 24](https://nodejs.org). The demo starts its own Postgres, so there is nothing else to install and no
account or key to enter.

```
git clone https://github.com/hamzahrizvi/slipway
cd slipway
npm ci
npm run build:web
npm start
```

Open http://localhost:8080. The first start takes longest, because it creates the database.

To update later: `npm run db:stop` first, as Windows lets nobody replace the files of a server that runs. Then
`git pull`, and the last three lines again.

Then: **Go-live**, run the remaining checks, sign off and go live. **Break it**, switch on a fault and add a customer.
**Incidents**, read what happened.

## How it works

```
 Stripe ──webhook──► receiver ──► inbox ──► job queue ──► worker ──► HubSpot
    ▲                (signature)  (no       (Postgres)      │
    │                             repeats)                  │ every call is recorded
    └──────── reads the latest version of the record ◄──────┤
                                                            ▼
              sweep: finds events that never arrived    diagnosis ──► incidents ──► replay
```

- **Events are hints, not data.** A worker reads the record from Stripe as it is now, so late, repeated or out-of-order
  events cannot leave a wrong value behind.
- **Writes can be repeated safely.** HubSpot records are keyed on the Stripe id. A retry after a lost answer updates the
  record that was already saved.
- **Postgres is the queue.** `FOR UPDATE SKIP LOCKED`, one job at a time per record, leases for workers that die.
  No Redis or Kafka, and no ORM.
- **Customers cannot see each other.** Every row belongs to a customer and Postgres row-level security enforces it. A
  test covers every table.
- **Diagnosis is coded rules, not AI.** The same evidence always gives the same answer, and each rule can be read in
  [`src/diagnosis/diagnose.ts`](src/diagnosis/diagnose.ts).

The full technical contract, with the tables and every rule, is in [SPEC.md](SPEC.md).

## Ten ways it can break

Each can be switched on in the demo, and each is played again and again by the score.

| Fault | What Slipway does |
|---|---|
| The same webhook arrives several times | Keeps one record |
| Events arrive out of order | Ends with the latest values |
| A webhook never arrives | The sweep finds the event in Stripe's own log |
| The signing secret was changed | Rejects the events, says so, and brings them in once the new secret is entered |
| The HubSpot login expired | Pauses, holds the changes, asks for a reconnect |
| HubSpot's rate limit is hit | Slows down as told, then catches up |
| HubSpot is down | Stops calling, tries one job at a time until it is back |
| A write succeeds but the answer is lost | The retry finds the saved record |
| A mapped field was removed in HubSpot | Pauses only that flow and says why |
| A worker dies halfway through a job | Another takes the job over when the lease ends |

## How well it works

A seeded test plays random faults and then checks every record on both sides. The part that injects a fault knows the
answer. The diagnosis does not, and is marked on whether it names the right cause and side.

| Run | Result |
|---|---|
| 500 faults, one at a time ([26 December 2026](score/history/2026-12-26T23-01-32-576Z-882279200.json), seed 882279200) | 0 records lost, 0 duplicated, 500 of 500 causes named correctly |
| 1,000 random stories, up to two faults at once and workers stopped (26 December 2026, seed 77012026) | 1,000 ended with both sides matching |

An earlier set of 1,000 stories the same day (seed 20261226) failed 4 times: a worker that stopped while HubSpot was down
could hold up a customer for ever. That was fixed before 0.1.0, and those four stories now pass. Every recorded fault run
is in [`score/history`](score/history).

**What these numbers do not say.** They come from simulated providers, written for this project from the public API
documentation. Real accounts will hold surprises. The fault runs play one fault at a time. The runs
above emptied no value in Stripe; they do since then. Changes made in HubSpot are not covered yet.

Run it yourself:

```
npm run score -- --faults 100 --seed 7      # the same seed plays the same run
npm run score -- --stories 100 --seed 7     # random work, up to two faults at once, workers stopped at random
```

## Tests

```
npm run check                  # types and all tests
npx vitest run --root web      # tests of the web app
```

The tests include one that walks the whole demo in a real browser (Edge on Windows, Chrome elsewhere).

## From commit to release

1. **Every commit on `main`** goes through all the tests, the web build and the hosting checks on GitHub.
2. **Only if they pass** the container image is built, started against an empty database and visited. It is then kept as
   `ghcr.io/hamzahrizvi/slipway:main`.
3. **A version tag** goes the same way, and becomes a release with its part of the [changelog](CHANGELOG.md) as text.
4. **Every night** 500 faults are played.

There is no hosted demo yet, so nothing is deployed.

## What is where

| Path | What it holds |
|---|---|
| `src/sync`, `src/queue`, `src/mapping`, `src/providers` | The product: receiver, workers, sweep, queue, field mapping, API clients |
| `src/diagnosis`, `src/golive` | The incident rules, the eight gates and the hand-over documents |
| `src/api`, `web` | The HTTP API (Fastify) and the web app (React) |
| `src/sim`, `src/faults`, `src/lab`, `src/score` | The lab: simulated providers, fault injection, scoring. Product code may not import it |
| `migrations` | Hand-written SQL |
| `infra` | Terraform for AWS: written and tested without an account, never applied |
| `docs` | [API contract](docs/api-contract.md), notes on each provider, early code reviews |

## How it is built

The code is written by Claude agents working from the [roadmap](ROADMAP.md) and directed by me. One builds a change,
the checks run, a second reads the code, and a third tries to break the running app. Only what passes all three is merged.
`S-012` in a commit message is the number of the work order.

Development happens on my computer and is copied here after each merge, so issues are welcome but pull requests cannot be
merged on GitHub.

## Licence

[MIT](LICENSE). Slipway is an independent project and is not connected to Stripe or HubSpot.
