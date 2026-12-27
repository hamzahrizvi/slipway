-- The import of what was in Stripe before a customer connected: one per customer. `phase` and `page` are its place: the
-- Stripe ids of the last page it queued, newest first. They count as done once they are in HubSpot and the next page is due.
create table imports (
  tenant_id uuid primary key references tenants (id) on delete cascade,
  state text not null check (state in ('running', 'stopped', 'finished')),
  phase text not null default 'customers' check (phase in ('customers', 'payments')),
  page text[] not null default '{}',
  customers_done int not null default 0,
  payments_done int not null default 0
);
alter table imports enable row level security;
alter table imports force row level security;
create policy tenant_isolation on imports using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy system_all on imports using (current_setting('app.system', true) = 'on');
grant select, insert, update, delete on imports to slipway_app;
grant select on imports to slipway_lab;

-- After every customer the engine looks for those that wait for its email. Without this it read all links each time, so an
-- import took longer for each record the more it had brought in.
create index links_by_email_holder on links (tenant_id, email_held_by) where email_held_by is not null;
