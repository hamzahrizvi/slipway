# Changelog

Versions follow [semantic versioning](https://semver.org). Until 1.0.0 anything may change between minor versions. A new
minor version is made when a piece of the [roadmap](ROADMAP.md) is finished.

## Unreleased

- A replay closes every incident it settles, and an incident closes once its cause is over
- No test waits alone for the database any more, so a full test run fits into its 20 minutes
- The go-live preview names every record that the test run will write and what changes in it, and 'customer' means one thing only
- Groundwork for two-way sync: for a customer switched to two ways, one job brings Stripe and HubSpot in line
- Many old records do not slow Slipway's regular round down, and the import trial refuses a size it cannot play
- Groundwork for two-way sync: Slipway can check HubSpot's webhooks and ask HubSpot which contacts changed
- A value emptied in Stripe is emptied in HubSpot
- Editing many customers at once no longer doubles the calls to HubSpot, and what Slipway remembers of a removed field is right
- The simulators refuse what the real HubSpot and Stripe refuse, and the go-live checks stay within HubSpot's rate limit
- Two servers never spoil each other's work for the customer on real accounts, and its log says only what is true
- An import of 50,000 old records survives 20 interruptions, played by a command of its own
- The server's log says when a payment on the real accounts does not get through, and it is tried again by itself
- The checks on GitHub are green again, and wide letters no longer fail a browser test
- The incident for a removed field names the field
- The local database starts, stops and cleans up by itself, also after it was killed
- The first page says what Slipway is and leads a visitor to a first synced payment
- A change on main whose checks passed goes live on the demo by itself
- The browser tests give the same result on a busy computer as on a quiet one, and a failure shows its page
- One lasting customer can be connected to real Stripe and HubSpot test accounts
- The tests and the local demo run on Postgres 18 in UTF-8, so names in any script reach HubSpot
- The score compares every field of a deal, and a field put back in the simulated HubSpot has its old values
- Groundwork for the history import: old customers and payments are brought in, and a stop loses no work
- The browser tests run side by side, so a change is checked in much less time
- An incident leads to the place where it is put right
- The tests do not run out of time while making their databases
- Groundwork for two-way sync: a last name that Stripe never had is kept, and a value too long for Stripe waits for a person
- Two faults at the same time are both named
- Groundwork for two-way sync: one step decides everything about a contact, its name as one value
- Trouble at Stripe itself raises an incident, and nothing is lost meanwhile
- Groundwork for two-way sync: a contact's fields can be turned back into a Stripe customer's
- A settings file and a one-page guide to host the demo on Render and Neon
- A visitor is told when the demo has ended, is waking up or is away
- On Break it and Incidents, what you just changed stays in view, also on a phone
- An incident and the runbook say whose payments are waiting
- Groundwork for two-way sync: Slipway remembers what each side held at the last sync
- Every press gets an answer: a refusal stays readable on a slow connection, and Reconnect says what it did
- The demo fits a free server and leaves its database alone when nobody is looking
- Two customers who swap emails no longer loop, and a contact deleted in HubSpot is made again
- Groundwork for real accounts: calls over the network, changing a Stripe customer, listing old payments
- Made-up webhooks no longer fill the database, and a busy demo customer is deleted in seconds
- A contact is known as the customer's own even when HubSpot's answer was lost
- A refused change says why, and the message stays
- Every change on main is built into a container image that is started, visited and kept; a version tag makes the release
- The demo leaves its database alone when nobody is looking, and takes at most 30 visitors at once

## 0.1.0 - 2026-12-26

The first public version. Everything runs against simulated Stripe and HubSpot accounts.

### Sync
- Stripe customers become HubSpot contacts, and payments become deals linked to them. Refunds and deletions follow.
- Two Stripe customers with one email share one HubSpot contact.
- A change that fails five times is given up on, named in an incident, and can be replayed.
- A sweep finds events whose webhook never arrived.
- A worker that stops during an outage does not hold up its customer.

### Diagnosis
- Ten kinds of fault are recognised. An incident says the cause, whose side it is on, what to do and which records it
  touched.
- A wrong signing secret raises an incident; a stranger's message to the webhook address does not.

### Going live
- Eight gates, checked by code, with the evidence kept.
- Mapping document, test report and runbook, written from the database when they are opened.

### Demo
- Every visitor gets an invented company of their own, deleted after an hour.
- Ten faults to switch on, with a list of each cause and its effect.

### Checks
- A seeded score of faults, and random stories with up to two faults at once and workers stopped anywhere in a job.
- A test that customers cannot see each other, on every table.
- A walk through the whole demo in a real browser.

### Hosting
- Dockerfile, GitHub workflows, and Terraform for AWS. The Terraform is tested without an account and was never applied.
