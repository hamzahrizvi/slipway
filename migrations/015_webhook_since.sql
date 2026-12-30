-- Since when Stripe has sent the lasting customer's webhooks: when its first signing secret came on file. Null: not yet. What
-- happened at Stripe before that was never sent, so it is no missed webhook.
alter table connections add column webhook_since timestamptz;
