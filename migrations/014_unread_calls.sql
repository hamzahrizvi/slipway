-- Each tick looks for the calls that diagnosis has not read. Without this it went through all that are on file, which for the
-- lasting customer is 30 days of them, every 30 seconds.
create index attempts_unread on attempts (tenant_id) where not diagnosed;
