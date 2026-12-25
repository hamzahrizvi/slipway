-- When this customer's go-live checklist passed. Null: webhooks are stored and jobs queued, but no job runs.
alter table tenants add column live_at timestamptz;
