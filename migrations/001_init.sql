-- Slipway schema. Applied by src/db/migrate.ts inside one transaction.
--
-- Roles (cluster-wide, created once):
--   slipway_app  the product. Row-level security applies. No access to schema lab.
--   slipway_lab  simulators, fault injection, scoring. Owns nothing, reads the product tables through the
--                same policies, and is the only non-superuser that can touch schema lab.
-- The passwords below are fixed DEV passwords. Anywhere real, change them straight after migrating:
--   alter role slipway_app password '...';  alter role slipway_lab password '...';
do $$
begin
  if not exists (select from pg_roles where rolname = 'slipway_app') then
    create role slipway_app login password 'slipway_app_dev';
  end if;
  if not exists (select from pg_roles where rolname = 'slipway_lab') then
    create role slipway_lab login password 'slipway_lab_dev';
  end if;
end $$;

create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz -- set on sandbox tenants only
);

create table connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  provider text not null check (provider in ('stripe', 'hubspot')),
  status text not null default 'active' check (status in ('active', 'paused_auth', 'paused_outage', 'disconnected')),
  not_before timestamptz, -- rate-limit pause: the tenant's jobs are held until then
  secrets_encrypted bytea, -- encrypted by the application, never plain text
  api_base_url text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, provider)
);

create table mappings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  flow text not null check (flow in ('customer_to_contact', 'payment_to_deal')),
  version int not null,
  doc jsonb not null, -- a MappingDoc
  active boolean not null default false,
  flow_paused boolean not null default false,
  created_at timestamptz not null default now(),
  unique (tenant_id, flow, version)
);

create table inbox_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  provider text not null check (provider in ('stripe', 'hubspot')),
  event_id text, -- null only when the delivery was rejected before an id could be trusted
  event_type text,
  event_created timestamptz, -- the provider's own timestamp, for spotting out-of-order arrivals
  disposition text not null check (disposition in ('accepted', 'duplicate', 'rejected', 'recovered')),
  reason text, -- why it was rejected
  duplicate_count int not null default 0, -- repeat deliveries of this event id, dropped at the door
  last_duplicate_at timestamptz,
  body text not null, -- raw body as received
  received_at timestamptz not null,
  unique (tenant_id, provider, event_id)
);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  kind text not null,
  object_key text not null,
  state text not null default 'ready' check (state in ('ready', 'running', 'done', 'dead')),
  run_at timestamptz not null,
  attempts int not null default 0, -- counted at claim, so a held job uses none
  bypass_hold boolean not null default false, -- true for the probe job that tests a paused connection
  locked_by text,
  locked_at timestamptz,
  last_error text,
  created_at timestamptz not null
);
create unique index jobs_one_ready_per_object on jobs (tenant_id, kind, object_key) where state = 'ready';
create index jobs_ready_by_run_at on jobs (run_at) where state = 'ready';
create index jobs_running_by_object on jobs (tenant_id, object_key) where state = 'running';

create table links (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants (id) on delete cascade,
  stripe_type text not null,
  stripe_id text not null,
  hubspot_type text not null,
  hubspot_id text not null,
  synced_hash text,
  synced_at timestamptz,
  unique (tenant_id, stripe_type, stripe_id)
);

create table attempts (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants (id) on delete cascade,
  job_id uuid references jobs (id) on delete set null,
  provider text not null check (provider in ('stripe', 'hubspot')),
  route text not null,
  status int,
  error_class text,
  code text,
  latency_ms int not null,
  at timestamptz not null
);
create index attempts_by_tenant_at on attempts (tenant_id, at);

create table incidents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id) on delete cascade,
  cause text not null,
  side text not null check (side in ('customer_config', 'provider', 'platform')),
  provider text check (provider in ('stripe', 'hubspot')),
  state text not null default 'open' check (state in ('open', 'recovering', 'resolved')),
  detected_at timestamptz not null,
  resolved_at timestamptz,
  summary text not null,
  fix text not null
);

create table gate_results (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants (id) on delete cascade,
  gate text not null,
  passed boolean not null,
  evidence jsonb not null default '{}',
  checked_at timestamptz not null
);

-- No foreign key on purpose: the record of who did what outlives the tenant.
create table audit_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  actor text not null,
  action text not null,
  detail jsonb not null default '{}',
  at timestamptz not null
);

create function audit_log_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only: % refused', tg_op;
end $$;
-- Per statement, so it fires even when row-level security hides every row.
create trigger audit_log_append_only before update or delete or truncate on audit_log
  for each statement execute function audit_log_append_only();

-- Row-level security: a tenant sees its own rows; the system context (the worker) sees all.
-- nullif: after a transaction that set app.tenant_id, the setting reads '' on that connection, not null.
do $$
declare t text;
begin
  foreach t in array array['tenants', 'connections', 'mappings', 'inbox_events', 'jobs', 'links',
                           'attempts', 'incidents', 'gate_results', 'audit_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (%I = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t, case when t = 'tenants' then 'id' else 'tenant_id' end);
    execute format('create policy system_all on %I using (current_setting(''app.system'', true) = ''on'')', t);
    execute format('grant select, insert, update, delete on %I to slipway_app', t);
    execute format('grant select on %I to slipway_lab', t);
  end loop;
end $$;
revoke update, delete on audit_log from slipway_app;

-- The lab: the answer key lives where the product cannot look.
create schema lab;
create table lab.fault_log (
  id bigint generated always as identity primary key,
  tenant_id uuid,
  fault_id text not null,
  cause text not null,
  side text not null,
  provider text,
  started_at timestamptz not null,
  ended_at timestamptz
);
revoke all on schema lab from public;
revoke all on all tables in schema lab from public;
grant usage on schema lab to slipway_lab;
grant select, insert, update, delete on all tables in schema lab to slipway_lab;
