-- Two-way sync. One way unless `two_way` is on, and nothing in the app switches it yet.
alter table tenants add column two_way boolean not null default false;
-- Who may change each contact field, by its HubSpot name: {"phone": "both"}. A field that is not named is Stripe's.
alter table tenants add column field_settings jsonb not null default '{}'
  check (jsonb_typeof(field_settings) = 'object'
    and not jsonb_path_exists(field_settings, '$.* ? (@ != "stripe" && @ != "hubspot" && @ != "both")'));
-- What decides when both sides changed a field that both may change.
alter table tenants add column clash_rule text not null default 'ask' check (clash_rule in ('stripe_wins', 'hubspot_wins', 'ask'));

-- What waits for a person: [{"field": ..., "stripe": ..., "hubspot": ...}], the value of each side. Null: nothing.
-- json as `remembered`, for the same texts that jsonb refuses.
alter table links add column waiting json;

-- With two ways on: each write under way, noted before the call, with what both sides hold once it went through. The next try
-- finds out whether it did. They hold a customer's values, and are gone once the link remembers them.
alter table sending add column to_hubspot json;
alter table sending add column to_stripe json;
