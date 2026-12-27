# Security

## Reporting a problem

Please report it privately with **Report a vulnerability** under this repository's Security tab, not in a public issue.

## What is protected, and how

| Risk | What is done |
|---|---|
| One customer reads another's data | Every product table has a customer id and a Postgres row-level security policy. The product signs in as a role that cannot bypass it. `tests/db` checks every table. |
| Forged webhooks | The signature and its age are checked before anything is processed. A request that fails is never acted on. Only the event id it names, the time and the reason are kept, for a day, for diagnosis. |
| Database passwords | The two in `migrations/001_init.sql` are for developer machines. With `APP_DB_PASSWORD` set, every start replaces the first and removes the second. |
| Too much traffic | Changes are limited per visitor address, and the number of demo customers at once is capped. |

## Not done yet

- The demo has no user accounts: a signed cookie ties a visitor to their own invented company.
- No real provider keys have been used. Stored tokens must be encrypted before they are.

Never put real keys or customer data in an issue.
