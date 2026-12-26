-- Marks a dead job that diagnosis has read, so each give-up raises its incident once.
alter table jobs add column diagnosed boolean not null default false;
