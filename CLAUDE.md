# Slipway: working rules

Slipway connects a company's Stripe to its HubSpot, takes it through a go-live checklist, and recovers from
faults without losing or duplicating a record. `ROADMAP.md` is the plan, `SPEC.md` the technical contract.

## Code rules

- **Node 24 runs the TypeScript directly** (type stripping). No build step for the server, `tsc` only checks.
  So: erasable syntax only (no `enum`, no `namespace`, no constructor parameter properties), relative imports
  end in `.ts`, type-only imports use `import type`.
- **Shared contracts live in `src/core/types.ts`.** Change them deliberately, never in passing.
- **Providers are reached only through a `Transport`** (`src/core/types.ts`), never `fetch` directly. Time
  comes from a `Clock`, never `Date.now()` in product code. This is what makes seeded runs repeatable.
- **Product code never imports lab code.** `src/sim` and `src/faults` are the lab (simulators, fault
  injection, the answer key). `src/queue`, `src/providers`, `src/sync`, `src/diagnosis`, `src/golive`,
  `src/api` are the product and must not import from the lab or read the `lab` database schema.
- **SQL is written by hand** with the `postgres` driver. No ORM. Postgres is the queue; no Redis or Kafka.
- **Smallest code that meets the spec.** No abstraction with one user, no config for a value that never
  changes, no scaffolding for later. Mark a deliberate shortcut with a `ponytail:` comment naming its ceiling.
- **No AI in the sync or diagnosis path.** Diagnosis is coded rules.
- **Every invented name stays invented.** No real company, person or employer data anywhere.
- Add a dependency only when a few lines of code cannot do the job.

## Tests

- `npm test` runs everything; `npx vitest run tests/<area>` runs one area.
- Logic leaves a test that fails if the logic breaks. A failing seed or bug becomes a named test.

## Git

- Commit finished, checked work. Never push, tag or publish: that happens outside this folder, after the merge.
