-- Demo customers made before the server marked them: they get the expiry they were promised, one hour, so the
-- start that applies this deletes them. The name is the one the server gave them, in full, and nobody else's.
set local app.system = 'on'; -- the owner of a hosted database is held by row-level security too
update tenants set expires_at = created_at + interval '1 hour'
where expires_at is null and name ~ '^Demo sandbox [0-9a-f]{8} \(invented data, simulated accounts\)$';
