-- Demo customers made before the server marked them: they get the expiry they were promised, one hour, so the
-- start that applies this deletes them. The server has given them two names, 'sandbox-1a2b3c4d' at first and then
-- 'Demo sandbox 1a2b3c4d (invented data, simulated accounts)'. Each is matched in full, so nobody else's is.
set local app.system = 'on'; -- the owner of a hosted database is held by row-level security too
update tenants set expires_at = created_at + interval '1 hour'
where expires_at is null
  and name ~ '^(sandbox-[0-9a-f]{8}|Demo sandbox [0-9a-f]{8} \(invented data, simulated accounts\))$';
