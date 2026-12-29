-- Which fields HubSpot said it does not have: the names alone in a call, and as 'contacts.phone' in its incident, where
-- 'contacts.' is a contact field that HubSpot did not name.
alter table attempts add column missing_fields text[] not null default '{}';
alter table incidents add column missing_fields text[] not null default '{}';
