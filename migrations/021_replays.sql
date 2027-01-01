-- The replays of an incident, oldest first: [{"at": ..., "action": its place in `actions`, "records": [...], "ended": {"at", "ok", "how"}}].
-- `ended` is missing until it is known how the replay ended; `how` is a sentence.
alter table incidents add column replays jsonb not null default '[]';
