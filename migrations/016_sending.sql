-- The fields that a sync gave a value and of which HubSpot's answer is not noted yet: written before the call, gone once the
-- link remembers it. When the answer is lost or the worker stops, HubSpot may have the value although no link says so.
-- Without this a value that Stripe then loses would stay there for good. A customer on another one's contact keeps its row.
create table sending (
  tenant_id uuid not null references tenants (id) on delete cascade,
  stripe_type text not null,
  stripe_id text not null,
  fields text[] not null,
  primary key (tenant_id, stripe_type, stripe_id)
);
alter table sending enable row level security;
alter table sending force row level security;
create policy tenant_isolation on sending using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create policy system_all on sending using (current_setting('app.system', true) = 'on');
grant select, insert, update, delete on sending to slipway_app;
grant select on sending to slipway_lab;
