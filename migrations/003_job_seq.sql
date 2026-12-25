-- Claim order among jobs with the same run_at follows insertion order. Before this the random id decided,
-- so a seeded run (where many jobs share one simulated instant) did not repeat.
alter table jobs add column seq bigint generated always as identity;
