-- The tick runs every few seconds for each customer. Without these it went through all the calls, jobs and links that the customer
-- has on file, so one that brought in 50,000 old records paid for them each time.
-- The newest call to a provider. With `id`, by which calls of one moment are told apart: without it Postgres may take the index
-- of all the customer's calls by time instead, and go through those to the other provider.
create index attempts_newest on attempts (tenant_id, provider, at, id);
create index jobs_not_done on jobs (tenant_id) where state <> 'done'; -- what waits, runs or was given up on
create index jobs_by_object on jobs (tenant_id, object_key, seq); -- how the last job for a record ended

-- When HubSpot stored a link's last write, by its own clock: `at`, which is in front in `remembered`. By ours (`synced_at`) when
-- HubSpot gave none, or from before it was kept. Immutable, so that an index can hold it: the text always names its zone (toISOString).
create function last_write(remembered json, synced_at timestamptz) returns timestamptz language sql immutable parallel safe
  as $$ select coalesce(substring(remembered::text from '^[{]"at":"([^"]+)"')::timestamptz, synced_at) $$;
create index links_by_last_write on links (tenant_id, stripe_type, last_write(remembered, synced_at)) where remembered is not null;
create index links_to_read on links (tenant_id, stripe_type) where remembered::text like '%"removed":%'; -- those with a field to read again
