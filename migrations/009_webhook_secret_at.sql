-- When the webhook signing secret on file was entered. A webhook rejected before that says nothing about this secret.
alter table connections add column webhook_secret_at timestamptz not null default now();
