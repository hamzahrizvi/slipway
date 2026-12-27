-- What each side held at the last sync: {"stripe": {field: value}, "hubspot": {field: value}}, one entry per mapped field,
-- '' for an empty one. Null: nothing is remembered (not synced since this column came, or no contact of its own).
-- json and not jsonb: jsonb refuses text that Stripe can send, a zero character or half an emoji.
alter table links add column remembered json;
