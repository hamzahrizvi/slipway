# Roadmap

Targets are targets, not results. What is finished is in the [changelog](CHANGELOG.md).

## Stage 1: the connection, the checklist, the demo (nearly finished)

Built: Stripe customers and payments into HubSpot, ten faults, diagnosis and incidents, the eight go-live gates, the
hand-over documents, replay, the score, the demo.

Still to do:

- One customer on real Stripe and HubSpot test accounts, beside the simulated ones.
- The demo online, on free plans: one Docker web service on Render, Postgres on Neon.
- Two faults at once are both named.

**Finished when** all ten faults pass on three nights in a row and the demo is online.

## Stage 2: two-way sync (in progress)

- Changes made in HubSpot go back to Stripe. Each field has an owner, and our own write coming back is told apart from a
  real change.
- When both sides change the same field, the customer's policy decides: Stripe wins, HubSpot wins, or ask a person.
- Import of old customers and payments that can be stopped at any point and carries on.
- Records merged or deleted on either side.
- HubSpot connected through OAuth, with stored tokens encrypted and renewed in time.

**Finished when** 10,000 random stories pass, and an import of 50,000 records survives 20 interruptions with no
duplicate.

## Stage 3: data pipeline and dashboard

- 30 to 50 invented companies running all the time against the simulators.
- A nightly export into Databricks, cleaned and tested with dbt.
- Connection health, failure causes, time to notice and time to recover, by customer and day.
- A control chart that flags a connection that is getting worse before it breaks.

**Finished when** the pipeline has run by itself for seven nights and every dbt test passes.

## Later

Single sign-on and user provisioning, a third and fourth connection that must pass the same faults, and a Helm chart.

## Left out on purpose

AI in the sync or the diagnosis, a long list of connectors, billing, and real customer data.
