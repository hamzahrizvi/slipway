-- What an incident touched (Stripe ids) and what was done about it, oldest first. Replay queues `affected` again.
alter table incidents add column affected text[] not null default '{}';
alter table incidents add column actions text[] not null default '{}';
