-- Two Stripe customers with one email share one HubSpot contact, because HubSpot allows one contact per email.
alter table links add column shared boolean not null default false; -- a customer using the contact of another one
alter table links add column email_held_by text; -- a customer with its own contact, whose new email is on this other one
alter table links add column contact_id text; -- a payment: the contact its deal is attached to
create index links_by_hubspot_id on links (tenant_id, hubspot_id);
