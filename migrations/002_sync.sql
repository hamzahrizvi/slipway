-- What the sync engine needs beyond 001: the sweep's checkpoint, the object an inbox event is about,
-- and marks for evidence that diagnosis has already read (so a tick counts each piece once).
alter table connections add column sweep_checkpoint bigint; -- unix seconds of the newest event the sweep has listed
alter table inbox_events add column object_key text;
alter table inbox_events add column out_of_order boolean not null default false;
alter table inbox_events add column diagnosed boolean not null default false;
alter table inbox_events add column diagnosed_duplicates int not null default 0;
alter table attempts add column diagnosed boolean not null default false;
