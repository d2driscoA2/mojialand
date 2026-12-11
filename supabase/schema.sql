-- Mojialand payments database. Staging and live use the same schema.
-- Only Netlify Functions reach these tables, using the service key.
-- Every table has Row Level Security on and no public policies,
-- so the public (anon) key and signed-in users see nothing.

-- Passes: paid passes, gift codes, and support codes.
-- Codes are never stored. Only a SHA-256 hash (with a secret pepper)
-- plus the last 4 characters for the admin screen.
create table if not exists public.passes (
  id                uuid primary key default gen_random_uuid(),
  code_hash         text not null unique,
  code_last4        text not null,
  prefix            text not null check (prefix in ('MOJI','GIFT')),
  kind              text not null check (kind in ('48h','30d','7d','holder','forever')),
  source            text not null check (source in ('stripe','gift','support','free')),
  email             text,
  stripe_session_id text unique,
  amount_cents      integer not null default 0,
  created_at        timestamptz not null default now(),
  starts_at         timestamptz,          -- gift codes start on first use
  ends_at           timestamptz,          -- null for forever
  device_limit      integer not null default 5,
  status            text not null default 'active'
                    check (status in ('active','ended','unused','refunded','disputed')),
  uses_left         integer,              -- gift codes that work more than once
  use_by            timestamptz,          -- gift code expiry
  note              text
);
create index if not exists passes_email_idx   on public.passes (lower(email));
create index if not exists passes_ends_at_idx on public.passes (ends_at);

-- Devices: counts devices per pass. Stores only a hash of a random
-- device value the game makes. Nothing about the child.
create table if not exists public.devices (
  id             uuid primary key default gen_random_uuid(),
  pass_id        uuid not null references public.passes(id) on delete cascade,
  device_id_hash text not null,
  added_at       timestamptz not null default now(),
  unique (pass_id, device_id_hash)
);

-- Stripe events already handled. Stops a retried webhook from
-- creating a second pass.
create table if not exists public.stripe_events (
  event_id     text primary key,
  session_id   text,
  processed_at timestamptz not null default now()
);

-- Contact form messages. Deleted after 90 days.
create table if not exists public.support_messages (
  id         uuid primary key default gen_random_uuid(),
  email      text not null,
  topic      text not null,
  message    text,
  created_at timestamptz not null default now(),
  status     text not null default 'open' check (status in ('open','done'))
);

-- Rate limits for create-checkout, redeem-code, and contact.
-- The key holds a hash of the network address, never the address itself.
create table if not exists public.rate_limits (
  key          text not null,
  window_start timestamptz not null,
  hits         integer not null default 1,
  primary key (key, window_start)
);

-- Settings the admin page edits. The game reads them through a function.
create table if not exists public.settings (
  key        text primary key,
  value      jsonb not null,
  help       text,
  updated_at timestamptz not null default now()
);

insert into public.settings (key, value, help) values
  ('first_visit_minutes',     '15',      'Free play on the first visit to a device.'),
  ('daily_minutes',           '3',       'Free play each day after the first visit.'),
  ('daily_reset',             '"04:00"', 'Local time free play comes back each day.'),
  ('devices_per_code',        '5',       'Devices one code works on.'),
  ('warning_minutes',         '10',      'Yellow timer chip this many minutes before a 48-hour pass ends.'),
  ('credit_days',             '7',       'Days after a 48-hour pass ends that its $1.50 still counts toward Forever.'),
  ('delete_ended_after_days', '30',      'Days after a 48-hour pass ends before its record and email are deleted.')
on conflict (key) do nothing;

-- Lock every table. RLS on, no policies: only the service key gets in.
alter table public.passes           enable row level security;
alter table public.devices          enable row level security;
alter table public.stripe_events    enable row level security;
alter table public.support_messages enable row level security;
alter table public.rate_limits      enable row level security;
alter table public.settings         enable row level security;

revoke all on public.passes, public.devices, public.stripe_events,
  public.support_messages, public.rate_limits, public.settings
  from anon, authenticated;

-- Nightly cleanup at 08:00 UTC (4:00 AM Michigan time).
create or replace function public.nightly_cleanup() returns void
language plpgsql security definer set search_path = public as $$
declare
  keep_days integer := coalesce((select (value)::text::integer from settings
                                 where key = 'delete_ended_after_days'), 30);
begin
  update passes set status = 'ended'
   where status = 'active' and ends_at is not null and ends_at < now();

  delete from passes
   where kind = '48h'
     and status in ('ended','refunded')
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where source in ('gift','support') and status = 'unused'
     and use_by is not null and use_by < now() - make_interval(days => keep_days);

  delete from support_messages where created_at < now() - interval '90 days';
  delete from stripe_events    where processed_at < now() - interval '90 days';
  delete from rate_limits      where window_start < now() - interval '1 day';
end;
$$;

revoke all on function public.nightly_cleanup() from public, anon, authenticated;

create extension if not exists pg_cron;

select cron.unschedule('mojialand-nightly-cleanup')
 where exists (select 1 from cron.job where jobname = 'mojialand-nightly-cleanup');

select cron.schedule('mojialand-nightly-cleanup', '0 8 * * *',
                     $$select public.nightly_cleanup()$$);

-- Payments step 2 (checkout). Safe to run more than once.
-- emailed_at: when the code email went out, so a retried webhook never sends twice.
alter table public.passes add column if not exists emailed_at timestamptz;

-- Rate limiter used by the functions. Counts hits per hashed key per window.
create or replace function public.rate_hit(p_key text, p_window_seconds int, p_limit int) returns boolean language plpgsql security definer set search_path=public as $$ declare w timestamptz := to_timestamp(floor(extract(epoch from now())/p_window_seconds)*p_window_seconds); n int; begin insert into rate_limits(key,window_start,hits) values(p_key,w,1) on conflict (key,window_start) do update set hits=rate_limits.hits+1 returning hits into n; return n<=p_limit; end $$;
revoke all on function public.rate_hit(text,int,int) from public, anon, authenticated; grant execute on function public.rate_hit(text,int,int) to service_role;

-- The functions use the service key (service_role). "Auto expose new tables"
-- is off in this project, so service_role needs explicit table rights.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.passes, public.devices, public.stripe_events,
  public.support_messages, public.rate_limits, public.settings to service_role;

-- Admin sign-in (email code). Codes and session tokens are stored only as hashes.
create table if not exists public.admin_codes (
  id         uuid primary key default gen_random_uuid(),
  code_hash  text not null,
  expires_at timestamptz not null,
  tries      integer not null default 0,
  used       boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists public.admin_sessions (
  token_hash text primary key,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.admin_codes    enable row level security;
alter table public.admin_sessions enable row level security;
revoke all on public.admin_codes, public.admin_sessions from anon, authenticated;
grant select, insert, update, delete on public.admin_codes, public.admin_sessions to service_role;

-- Nightly cleanup also drops old sign-in rows.
create or replace function public.nightly_cleanup() returns void
language plpgsql security definer set search_path = public as $$
declare
  keep_days integer := coalesce((select (value)::text::integer from settings
                                 where key = 'delete_ended_after_days'), 30);
begin
  update passes set status = 'ended'
   where status = 'active' and ends_at is not null and ends_at < now();

  delete from passes
   where kind = '48h'
     and status in ('ended','refunded')
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where source in ('gift','support') and status = 'unused'
     and use_by is not null and use_by < now() - make_interval(days => keep_days);

  delete from support_messages where created_at < now() - interval '90 days';
  delete from stripe_events    where processed_at < now() - interval '90 days';
  delete from rate_limits      where window_start < now() - interval '1 day';
  delete from admin_codes      where expires_at < now() - interval '1 day';
  delete from admin_sessions   where expires_at < now();
  delete from handoffs         where expires_at < now();
end;
$$;

-- Home Screen handoff. When a pass is on in Safari, the game parks a signed
-- pass token here under a scrambled key made from the network address and
-- browser type. The Home Screen app (separate storage on iPhone) claims it
-- within 30 minutes. Rows die on claim or by the nightly cleanup.
create table if not exists public.handoffs (
  key_hash   text primary key,
  token      text not null,
  code       text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.handoffs enable row level security;
revoke all on public.handoffs from anon, authenticated;
grant select, insert, update, delete on public.handoffs to service_role;

-- ============================================================================
-- Analytics (September 29, 2026). Counts only. No person, device, session,
-- IP address, ZIP code or coordinates is ever stored. Every row is a total
-- for one hour (or one 5-minute slot) in one city for one game.
-- ============================================================================

-- Plays per hour. opens = games opened. b0..b3 = games closed after
-- under 2, 2 to 5, 5 to 15, and 15 plus minutes (ranges, never exact times).
create table if not exists public.plays_hourly (
  hour_start timestamptz not null,
  country    text not null default '',
  state      text not null default '',
  city       text not null default '',
  game       text not null check (game in ('pattern','bounce','match','parade','draw','share','feelings')),
  mode       text not null check (mode in ('app','web')),
  opens      integer not null default 0,
  b0         integer not null default 0,
  b1         integer not null default 0,
  b2         integer not null default 0,
  b3         integer not null default 0,
  primary key (hour_start, country, state, city, game, mode)
);

-- Games open per 5-minute slot, for the live view. Kept 2 hours.
create table if not exists public.plays_live (
  slot_start timestamptz not null,
  country    text not null default '',
  state      text not null default '',
  city       text not null default '',
  game       text not null check (game in ('pattern','bounce','match','parade','draw','share','feelings')),
  n          integer not null default 0,
  primary key (slot_start, country, state, city, game)
);

-- Campaigns the admin makes. The label goes in the QR link: /?c=label
create table if not exists public.campaigns (
  label      text primary key check (label ~ '^[a-z0-9][a-z0-9-]{1,23}$'),
  name       text not null,
  note       text,
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
-- Release 1.7 #78: counter signs. Business place names only, never people. Full steps: release-1.7-signs.sql.
alter table public.campaigns add column if not exists kind text not null default $$campaign$$;
alter table public.campaigns add column if not exists place text;
alter table public.campaigns add column if not exists city text;
alter table public.campaigns add column if not exists state text;
alter table public.campaigns add column if not exists sign_status text;
alter table public.campaigns add column if not exists placed_at date;
alter table public.campaigns drop constraint if exists campaigns_kind_check;
alter table public.campaigns add constraint campaigns_kind_check check (kind in ($$campaign$$, $$sign$$));
alter table public.campaigns drop constraint if exists campaigns_sign_check;
alter table public.campaigns add constraint campaigns_sign_check check (
  (kind = $$campaign$$ and sign_status is null)
  or (kind = $$sign$$ and sign_status in ($$not_placed$$, $$placed$$, $$removed$$)));
alter table public.campaigns drop constraint if exists campaigns_place_check;
alter table public.campaigns add constraint campaigns_place_check check (
  coalesce(char_length(place), 0) <= 80 and coalesce(char_length(city), 0) <= 60
  and (state is null or (char_length(state) = 2 and state !~ $$[^A-Z]$$)));

-- Campaign results per hour. event: open (first QR open on a device),
-- play (first game after that), gift (gift code used), pass48, forever.
-- days_sum adds up days from QR open to purchase, for the average.
create table if not exists public.campaign_hourly (
  hour_start timestamptz not null,
  label      text not null references public.campaigns(label) on delete cascade,
  country    text not null default '',
  state      text not null default '',
  city       text not null default '',
  event      text not null check (event in ('open','play','gift','pass48','forever')),
  n          integer not null default 0,
  days_sum   numeric not null default 0,
  primary key (hour_start, label, country, state, city, event)
);

alter table public.plays_hourly    enable row level security;
alter table public.plays_live      enable row level security;
alter table public.campaigns       enable row level security;
alter table public.campaign_hourly enable row level security;
revoke all on public.plays_hourly, public.plays_live, public.campaigns, public.campaign_hourly from anon, authenticated;
grant select, insert, update, delete on public.plays_hourly, public.plays_live, public.campaigns, public.campaign_hourly to service_role;

-- One call per ping. p_open adds a game open (hour and live slot),
-- p_live adds a still-playing mark (live slot only), p_bucket 0..3 adds a close.
create or replace function public.analytics_add(
  p_country text, p_state text, p_city text, p_game text, p_mode text,
  p_open int, p_live int, p_bucket int
) returns void language plpgsql security definer set search_path = public as $$
declare
  h timestamptz := date_trunc('hour', now());
  s timestamptz := to_timestamp(floor(extract(epoch from now()) / 300) * 300);
begin
  if p_open > 0 or p_bucket between 0 and 3 then
    insert into plays_hourly as t (hour_start, country, state, city, game, mode, opens, b0, b1, b2, b3)
    values (h, p_country, p_state, p_city, p_game, p_mode, greatest(p_open,0),
            (p_bucket = 0)::int, (p_bucket = 1)::int, (p_bucket = 2)::int, (p_bucket = 3)::int)
    on conflict (hour_start, country, state, city, game, mode) do update set
      opens = t.opens + excluded.opens, b0 = t.b0 + excluded.b0, b1 = t.b1 + excluded.b1,
      b2 = t.b2 + excluded.b2, b3 = t.b3 + excluded.b3;
  end if;
  if p_open > 0 or p_live > 0 then
    insert into plays_live as t (slot_start, country, state, city, game, n)
    values (s, p_country, p_state, p_city, p_game, 1)
    on conflict (slot_start, country, state, city, game) do update set n = t.n + 1;
  end if;
end $$;

-- Counts one campaign event. Unknown or paused labels count nothing.
create or replace function public.campaign_add(
  p_label text, p_country text, p_state text, p_city text, p_event text, p_days numeric
) returns boolean language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from campaigns where label = p_label and active) then return false; end if;
  insert into campaign_hourly as t (hour_start, label, country, state, city, event, n, days_sum)
  values (date_trunc('hour', now()), p_label, p_country, p_state, p_city, p_event, 1, coalesce(p_days, 0))
  on conflict (hour_start, label, country, state, city, event) do update set
    n = t.n + 1, days_sum = t.days_sum + excluded.days_sum;
  return true;
end $$;

-- History for the admin, grouped by local day and by local hour of day.
-- Returns one JSON value so the 1,000-row API limit never cuts it short.
create or replace function public.analytics_history(p_from timestamptz, p_tz text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'days', coalesce((select jsonb_agg(x) from (
      select to_char(hour_start at time zone p_tz, 'YYYY-MM-DD') as d, country as co, state as st, city as ci, game as g, mode as m,
             sum(opens)::int as o, sum(b0)::int as b0, sum(b1)::int as b1, sum(b2)::int as b2, sum(b3)::int as b3
        from plays_hourly where hour_start >= p_from
       group by 1, 2, 3, 4, 5, 6) x), '[]'::jsonb),
    'hours', coalesce((select jsonb_agg(y) from (
      select extract(hour from hour_start at time zone p_tz)::int as h, country as co, state as st, city as ci, game as g,
             sum(opens)::int as o
        from plays_hourly where hour_start >= p_from
       group by 1, 2, 3, 4, 5) y), '[]'::jsonb)
  );
$$;

-- Campaign results for the admin, by local day and by place.
create or replace function public.campaign_stats(p_tz text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'campaigns', coalesce((select jsonb_agg(c order by c.created_at desc) from campaigns c), '[]'::jsonb),
    'days', coalesce((select jsonb_agg(x) from (
      select label as l, to_char(hour_start at time zone p_tz, 'YYYY-MM-DD') as d, event as e,
             sum(n)::int as n, sum(days_sum)::numeric as ds
        from campaign_hourly group by 1, 2, 3) x), '[]'::jsonb),
    'places', coalesce((select jsonb_agg(y) from (
      select label as l, country as co, state as st, city as ci, sum(n)::int as n
        from campaign_hourly where event = 'open' group by 1, 2, 3, 4) y), '[]'::jsonb)
  );
$$;

revoke all on function public.analytics_add(text,text,text,text,text,int,int,int) from public, anon, authenticated;
revoke all on function public.campaign_add(text,text,text,text,text,numeric) from public, anon, authenticated;
revoke all on function public.analytics_history(timestamptz,text) from public, anon, authenticated;
revoke all on function public.campaign_stats(text) from public, anon, authenticated;
grant execute on function public.analytics_add(text,text,text,text,text,int,int,int) to service_role;
grant execute on function public.campaign_add(text,text,text,text,text,numeric) to service_role;
grant execute on function public.analytics_history(timestamptz,text) to service_role;
grant execute on function public.campaign_stats(text) to service_role;

-- Live slots older than 2 hours go every 15 minutes. Hourly totals older
-- than 400 days go in the nightly cleanup below.
create or replace function public.analytics_cleanup() returns void
language sql security definer set search_path = public as $$
  delete from plays_live where slot_start < now() - interval '2 hours';
$$;
revoke all on function public.analytics_cleanup() from public, anon, authenticated;

select cron.unschedule('mojialand-analytics-cleanup')
 where exists (select 1 from cron.job where jobname = 'mojialand-analytics-cleanup');
select cron.schedule('mojialand-analytics-cleanup', '*/15 * * * *',
                     $$select public.analytics_cleanup()$$);

-- Nightly cleanup, now also dropping hourly play totals older than 400 days.
create or replace function public.nightly_cleanup() returns void
language plpgsql security definer set search_path = public as $$
declare
  keep_days integer := coalesce((select (value)::text::integer from settings
                                 where key = 'delete_ended_after_days'), 30);
begin
  update passes set status = 'ended'
   where status = 'active' and ends_at is not null and ends_at < now();

  delete from passes
   where kind = '48h'
     and status in ('ended','refunded')
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where source in ('gift','support') and status = 'unused'
     and use_by is not null and use_by < now() - make_interval(days => keep_days);

  delete from support_messages where created_at < now() - interval '90 days';
  delete from stripe_events    where processed_at < now() - interval '90 days';
  delete from rate_limits      where window_start < now() - interval '1 day';
  delete from admin_codes      where expires_at < now() - interval '1 day';
  delete from admin_sessions   where expires_at < now();
  delete from handoffs         where expires_at < now();
  delete from plays_live       where slot_start < now() - interval '2 hours';
  delete from plays_hourly     where hour_start < now() - interval '400 days';
end;
$$;

-- Release 1.1 #3 (September 30, 2026): batch label on passes. FRIEND marks a
-- friend pass (one per parent pass, made from the parent pass ID, never stored).
-- Counts codes, never people.
alter table public.passes add column if not exists batch text;
create index if not exists passes_batch_idx on public.passes (batch);

-- push_subs: the admin phones that asked for alerts (a push service address and its keys, no names).
-- alert_counts: daily totals for the evening summary (a day, a kind, a batch label, a number).
create table if not exists public.push_subs (
  endpoint   text primary key,
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.alert_counts (
  day   date not null,
  kind  text not null,
  label text not null default '',
  n     integer not null default 0,
  primary key (day, kind, label)
);
alter table public.push_subs    enable row level security;
alter table public.alert_counts enable row level security;
revoke all on public.push_subs, public.alert_counts from public, anon, authenticated; -- Release 1.1.1 #44 L7
grant select, insert, update, delete on public.push_subs, public.alert_counts to service_role;

create or replace function public.alert_add(p_day date, p_kind text, p_label text) returns integer
language plpgsql security definer set search_path=public as $$
declare v integer;
begin
  insert into alert_counts(day, kind, label, n) values (p_day, left(p_kind, 16), left(coalesce(p_label, ''), 24), 1)
  on conflict (day, kind, label) do update set n = alert_counts.n + 1 returning n into v;
  return v;
end $$;
revoke all on function public.alert_add(date, text, text) from public, anon, authenticated;
grant execute on function public.alert_add(date, text, text) to service_role;

insert into public.settings (key, value, help) values ('alerts_mode', '"each"', 'Phone alerts: each, daily, or off.')
on conflict (key) do nothing;

-- Daily totals older than 400 days go, same as play totals.
select cron.schedule('alert-counts-cleanup', '10 8 * * *', $$delete from public.alert_counts where day < current_date - 400$$);

-- Release 1.1.1 #38 (audit H2, October 2026): admin sign-in hardening.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's OK.
-- Safe to run twice.
--
-- admin_code_check counts each try in one step before the compare, so parallel
-- guesses never pass 5 tries on one code. After 20 failed tries in one hour
-- from all networks, sign-in locks for 1 hour (row key 'admin-lock' in
-- rate_limits) and every open code is cancelled. admin_code_new cancels every
-- older code, so only one code is open at a time.

create or replace function public.admin_locked() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from rate_limits
                  where key = 'admin-lock' and window_start > now() - interval '1 hour');
$$;

create or replace function public.admin_code_new(p_id uuid, p_hash text, p_expires timestamptz) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtext('mojia_admin_code'));
  if public.admin_locked() then return false; end if;
  update admin_codes set used = true where used = false;
  insert into admin_codes (id, code_hash, expires_at) values (p_id, p_hash, p_expires);
  return true;
end $$;

create or replace function public.admin_code_check(p_id uuid, p_hash text) returns text
language plpgsql security definer set search_path = public as $$
declare h text; n int;
begin
  if public.admin_locked() then return 'locked'; end if;
  update admin_codes set tries = tries + 1
   where id = p_id and used = false and tries < 5 and expires_at > now()
   returning code_hash into h;
  if h is not null and h = p_hash then
    update admin_codes set used = true where id = p_id and used = false;
    if found then return 'ok'; end if;
  end if;
  insert into rate_limits (key, window_start, hits) values ('admin-fail', date_trunc('hour', now()), 1)
    on conflict (key, window_start) do update set hits = rate_limits.hits + 1
    returning hits into n;
  if n > 20 then
    insert into rate_limits (key, window_start, hits) values ('admin-lock', now(), 1)
      on conflict (key, window_start) do nothing;
    update admin_codes set used = true where used = false;
    if n = 21 then return 'lockednow'; end if;
    return 'locked';
  end if;
  return 'bad';
end $$;

revoke all on function public.admin_locked() from public, anon, authenticated;
revoke all on function public.admin_code_new(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.admin_code_check(uuid, text) from public, anon, authenticated;
grant execute on function public.admin_locked() to service_role;
grant execute on function public.admin_code_new(uuid, text, timestamptz) to service_role;
grant execute on function public.admin_code_check(uuid, text) to service_role;

-- Release 1.1.1 #40 (audit M2, October 2026): device count in one step.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's OK.
-- Safe to run twice. A per-pass lock makes the check and the insert one step,
-- so parallel requests never put a pass on more devices than its limit.
create or replace function public.device_add(p_pass uuid, p_hash text, p_limit int) returns text
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtext('mojia_dev:' || p_pass::text));
  if exists (select 1 from devices where pass_id = p_pass and device_id_hash = p_hash) then return 'ok'; end if;
  select count(*) into n from devices where pass_id = p_pass;
  if n >= p_limit then return 'limit'; end if;
  insert into devices (pass_id, device_id_hash) values (p_pass, p_hash) on conflict do nothing;
  return 'ok';
end $$;
revoke all on function public.device_add(uuid, text, int) from public, anon, authenticated;
grant execute on function public.device_add(uuid, text, int) to service_role;

-- Release 1.1.1 #41 (audit M3, October 2026): permanent record of granted checkouts.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's OK.
-- Safe to run twice. Checkout ID and time only: no email, no code. Nightly
-- cleanup never deletes these rows, so an old checkout never grants again.
create table if not exists public.granted_checkouts (
  session_id text primary key,
  granted_at timestamptz not null default now()
);
alter table public.granted_checkouts enable row level security;
revoke all on public.granted_checkouts from public, anon, authenticated;
grant select, insert on public.granted_checkouts to service_role;
-- Every checkout granted so far: first passes, then add and upgrade checkouts.
insert into public.granted_checkouts (session_id, granted_at)
  select stripe_session_id, created_at from public.passes where stripe_session_id is not null
  on conflict do nothing;
insert into public.granted_checkouts (session_id, granted_at)
  select session_id, processed_at from public.stripe_events
   where event_id like 'grant:%' and session_id is not null
  on conflict do nothing;

-- Release 1.1.1 #39 (audit M1, October 2026): the server handoff is gone.
-- The Home Screen app gets the pass through the page address, or the parent
-- types the code from the email under Have a code?. Nothing parks a pass on
-- the server any more. Old handoffs rows held plain codes; they are deleted.
-- The handoffs table stays empty until a later release drops it.
delete from public.handoffs;

-- Release 1.4 #32 and #58 (October 2026): new pricing, gifts and the gift holder record.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK.
-- Safe to run twice. No row is deleted and no existing pass changes.
--
-- Pass kinds:
--   48h      old 48-hour pass (running passes and printed cards from before 1.4 keep working)
--   30d      30-day pass, $4.99, never renews by itself
--   7d       gift of 7 free days (from a family's 3 gifts, or a printed card made from 1.4 on)
--   holder   gift holder: a free-week family that tapped Give a friend. No email, no name.
--            Made only on that tap. Its end time is the free week end plus reward days.
--   forever  Forever
-- Columns for gifts (counts, never people):
--   giver_id     the pass that gave this gift, so the giver gets 7 reward days on first use
--   reward_days  reward days earned by this pass as a giver (0 to 21)
--   gen          0 for a family who started alone, giver gen + 1 for a gift
--   from_gift    a paid pass bought on a device that started from a gift (yes or no only)

alter table public.passes drop constraint if exists passes_kind_check;
alter table public.passes add constraint passes_kind_check check (kind in ('48h','30d','7d','holder','forever'));
alter table public.passes drop constraint if exists passes_source_check;
alter table public.passes add constraint passes_source_check check (source in ('stripe','gift','support','free'));

alter table public.passes add column if not exists giver_id uuid references public.passes(id) on delete set null;
alter table public.passes add column if not exists reward_days smallint not null default 0;
alter table public.passes add column if not exists gen smallint not null default 0;
alter table public.passes add column if not exists from_gift boolean not null default false;
create index if not exists passes_giver_idx on public.passes (giver_id);

-- Free week in place of 15 first-visit minutes (the game reads free_days; first_visit_minutes stays for old builds).
insert into public.settings (key, value, help) values
  ('free_days', '7', 'Free days of unlimited play from the first open on a device. Then the daily minutes.')
on conflict (key) do nothing;
-- Release 1.7 #82: free_days counts play days, within free_window_days of the first open. Steps: release-1.7-play-days.sql.
insert into public.settings (key, value, help) values
  ($$free_window_days$$, $$60$$, $$Calendar days from the first open on a device to use the free play days. Release 1.7.$$)
on conflict (key) do nothing;
update public.settings set help = $$Free play days per device: a day counts the first time a game opens that day. Then the daily minutes.$$
 where key = $$free_days$$;
update public.settings set help = 'Days after a 30-day or 48-hour pass ends that its price still counts toward Forever.' where key = 'credit_days';
update public.settings set help = 'Days after a timed pass ends before its record and email are deleted.' where key = 'delete_ended_after_days';
update public.settings set help = 'Yellow timer chip this many minutes before a timed pass ends.' where key = 'warning_minutes';

-- Nightly cleanup: every timed kind (not only 48h) is deleted 30 days after it ends.
create or replace function public.nightly_cleanup() returns void
language plpgsql security definer set search_path = public as $$
declare
  keep_days integer := coalesce((select (value)::text::integer from settings
                                 where key = 'delete_ended_after_days'), 30);
begin
  update passes set status = 'ended'
   where status = 'active' and ends_at is not null and ends_at < now();

  delete from passes
   where kind <> 'forever'
     and status in ('ended','refunded')
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where source in ('gift','support') and status = 'unused'
     and use_by is not null and use_by < now() - make_interval(days => keep_days);

  delete from support_messages where created_at < now() - interval '90 days';
  delete from stripe_events    where processed_at < now() - interval '90 days';
  delete from rate_limits      where window_start < now() - interval '1 day';
  delete from admin_codes      where expires_at < now() - interval '1 day';
  delete from admin_sessions   where expires_at < now();
  delete from handoffs         where expires_at < now();
  delete from plays_live       where slot_start < now() - interval '2 hours';
  delete from plays_hourly     where hour_start < now() - interval '400 days';
end;
$$;
revoke all on function public.nightly_cleanup() from public, anon, authenticated;

-- Giver reward in one locked step: 7 days, at most 21 in total, never on a refunded or disputed pass.
-- Returns the new reward_days, or -1 when nothing changed.
create or replace function public.gift_reward(p_giver uuid, p_days int, p_cap int) returns int
language plpgsql security definer set search_path = public as $$
declare r passes%rowtype; base timestamptz;
begin
  select * into r from passes where id = p_giver for update;
  if not found or r.status in ('refunded','disputed') or r.kind = 'forever' or r.reward_days >= p_cap then return -1; end if;
  base := greatest(now(), coalesce(r.ends_at, now()));
  update passes set ends_at = base + make_interval(days => p_days),
                    reward_days = least(p_cap, r.reward_days + p_days),
                    status = 'active'
   where id = p_giver;
  return least(p_cap, r.reward_days + p_days);
end $$;
revoke all on function public.gift_reward(uuid, int, int) from public, anon, authenticated;
grant execute on function public.gift_reward(uuid, int, int) to service_role;

-- Release 1.4 (Danny, October 12, choice A): admin Refund returns every payment on a pass.
-- Add and upgrade checkouts now record which pass they paid for and how much, so the
-- admin can refund all of them and show the total paid. The link to the pass goes away
-- when nightly cleanup deletes the pass (on delete set null). No email, no code.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.

alter table public.granted_checkouts add column if not exists pass_id uuid references public.passes(id) on delete set null;
alter table public.granted_checkouts add column if not exists amount_cents integer;
create index if not exists granted_checkouts_pass_idx on public.granted_checkouts (pass_id);

-- Release 1.5 #66 (October 2026): counts of visits from blocked countries and regions.
-- Each row: one hour, one country, one region (Ukraine regions only, else empty), one kind, a number.
-- kind: page (an open of the blocked page) or the name of the server function that refused the call.
-- No IP address, city, device or person is stored.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.

create table if not exists public.blocked_hourly (
  hour_start timestamptz not null,
  country    text not null check (country ~ $$^[A-Z]{2}$$),
  region     text not null default $$$$,
  kind       text not null check (kind in ($$page$$, $$create-checkout$$, $$confirm-session$$, $$pass-check$$,
                                           $$redeem-code$$, $$gifts$$, $$friend-code$$, $$ping$$, $$contact$$, $$settings$$)),
  n          integer not null default 0,
  primary key (hour_start, country, region, kind)
);
alter table public.blocked_hourly enable row level security;
revoke all on public.blocked_hourly from anon, authenticated;
grant select, insert, update, delete on public.blocked_hourly to service_role;

-- Adds one count.
create or replace function public.blocked_add(p_country text, p_region text, p_kind text) returns void
language plpgsql security definer set search_path = public as $f$
begin
  insert into blocked_hourly as t (hour_start, country, region, kind, n)
  values (date_trunc($$hour$$, now()), upper(left(p_country, 2)), coalesce(left(p_region, 6), $$$$), p_kind, 1)
  on conflict (hour_start, country, region, kind) do update set n = t.n + 1;
end $f$;
revoke all on function public.blocked_add(text, text, text) from public, anon, authenticated;
grant execute on function public.blocked_add(text, text, text) to service_role;

-- Totals since p_from, one row per country, region and kind.
create or replace function public.blocked_stats(p_from timestamptz) returns jsonb
language sql stable security definer set search_path = public as $f$
  select coalesce(jsonb_agg(jsonb_build_object($$c$$, country, $$r$$, region, $$k$$, kind, $$n$$, total) order by total desc), $$[]$$::jsonb)
    from (select country, region, kind, sum(n)::int as total
            from blocked_hourly where hour_start >= p_from
           group by country, region, kind) x
$f$;
revoke all on function public.blocked_stats(timestamptz) from public, anon, authenticated;
grant execute on function public.blocked_stats(timestamptz) to service_role;


-- Release 1.5 #67 (October 2026): fast batch and gift counts, and the cleanup gap for ended Forever gift codes.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.

-- One row per batch label (FRIEND excluded): codes, used, open, ended before use, first made, days to first use.
create or replace function public.batch_stats() returns jsonb
language sql stable security definer set search_path = public as $f$
  select coalesce(jsonb_agg(jsonb_build_object(
           $$b$$, batch, $$codes$$, codes, $$used$$, used, $$open$$, open, $$voided$$, voided,
           $$made$$, made, $$ds$$, ds, $$dn$$, used)), $$[]$$::jsonb)
    from (select batch,
                 count(*)::int as codes,
                 (count(*) filter (where status <> $$unused$$ and starts_at is not null))::int as used,
                 (count(*) filter (where status = $$unused$$))::int as open,
                 (count(*) filter (where status <> $$unused$$ and starts_at is null))::int as voided,
                 min(created_at) as made,
                 coalesce(sum(greatest(0, extract(epoch from (starts_at - created_at)) / 86400))
                          filter (where status <> $$unused$$ and starts_at is not null), 0)::float as ds
            from passes
           where batch is not null and batch <> $$FRIEND$$
           group by batch) x
$f$;
revoke all on function public.batch_stats() from public, anon, authenticated;
grant execute on function public.batch_stats() to service_role;

-- Gifts tab totals in one step: gifts made, on, open, expired; rounds; givers; holders; passes bought after a gift;
-- and the top 100 givers with their gift counts. Never device values, places or who gifted whom.
create or replace function public.gifts_summary() returns jsonb
language sql stable security definer set search_path = public as $f$
  with g as (
    select giver_id, gen, status, starts_at, use_by,
           (status <> $$unused$$ and starts_at is not null) as is_on,
           (status = $$unused$$ and use_by is not null and use_by < now()) as is_expired
      from passes where batch = $$FRIEND$$ and kind = $$7d$$
  ), gv as (
    select giver_id, count(*)::int as made, (count(*) filter (where is_on))::int as on_n,
           (count(*) filter (where status = $$unused$$ and not is_expired))::int as left_n
      from g where giver_id is not null group by giver_id
  )
  select jsonb_build_object(
    $$totals$$, (select jsonb_build_object($$made$$, count(*), $$on$$, count(*) filter (where is_on),
                   $$open$$, count(*) filter (where status = $$unused$$ and not is_expired),
                   $$expired$$, count(*) filter (where is_expired)) from g),
    $$rounds$$, (select coalesce(jsonb_agg(jsonb_build_object($$round$$, r, $$made$$, made, $$on$$, on_n) order by r), $$[]$$::jsonb)
                   from (select greatest(1, coalesce(gen, 1)) as r, count(*)::int as made, (count(*) filter (where is_on))::int as on_n
                           from g group by 1) rr),
    $$givers$$, (select count(*) from gv),
    $$reward_days$$, (select coalesce(sum(p.reward_days), 0) from gv join passes p on p.id = gv.giver_id),
    $$holders$$, (select count(*) from passes where kind = $$holder$$),
    $$bought$$, (select jsonb_build_object($$passes$$, count(*), $$forever$$, count(*) filter (where kind = $$forever$$),
                   $$cents$$, coalesce(sum(amount_cents), 0)) from passes where from_gift and source = $$stripe$$),
    $$top$$, (select coalesce(jsonb_agg(t), $$[]$$::jsonb) from (
               select p.prefix, p.code_last4, p.kind, p.source, p.status, p.gen, p.reward_days, p.created_at,
                      gv.on_n as "on", gv.left_n as "left"
                 from gv join passes p on p.id = gv.giver_id
                order by gv.on_n desc, p.created_at desc limit 100) t)
  )
$f$;
revoke all on function public.gifts_summary() from public, anon, authenticated;
grant execute on function public.gifts_summary() to service_role;

-- Nightly cleanup, Release 1.5 changes: ended or refunded Forever gift and support codes now leave 30 days
-- after they end, like every other kind (paid Forever passes stay forever); blocked visit counts keep 400 days.
create or replace function public.nightly_cleanup() returns void
language plpgsql security definer set search_path = public as $f$
declare
  keep_days integer := coalesce((select (value)::text::integer from settings
                                 where key = $$delete_ended_after_days$$), 30);
begin
  update passes set status = $$ended$$
   where status = $$active$$ and ends_at is not null and ends_at < now();

  delete from passes
   where kind <> $$forever$$
     and status in ($$ended$$, $$refunded$$)
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where kind = $$forever$$ and source in ($$gift$$, $$support$$)
     and status in ($$ended$$, $$refunded$$)
     and coalesce(ends_at, created_at) < now() - make_interval(days => keep_days);

  delete from passes
   where source in ($$gift$$, $$support$$) and status = $$unused$$
     and use_by is not null and use_by < now() - make_interval(days => keep_days);

  delete from support_messages where created_at < now() - make_interval(days => 90);
  delete from stripe_events    where processed_at < now() - make_interval(days => 90);
  delete from rate_limits      where window_start < now() - make_interval(days => 1);
  delete from admin_codes      where expires_at < now() - make_interval(days => 1);
  delete from admin_sessions   where expires_at < now();
  delete from handoffs         where expires_at < now();
  delete from plays_live       where slot_start < now() - make_interval(hours => 2);
  delete from plays_hourly     where hour_start < now() - make_interval(days => 400);
  delete from blocked_hourly   where hour_start < now() - make_interval(days => 400);
end;
$f$;
revoke all on function public.nightly_cleanup() from public, anon, authenticated;


-- Release 1.5 #64 (October 2026): website visits for admin Analytics. Counts only, like plays.
-- Each row: one hour, a country, state and city, an event (visit, play, pass), a source (visits only), a number.
-- No IP address, device, cookie, full address or person is stored. Sources are site names from a fixed list.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Run after release-1.5-blocked.sql and before release-1.5-codes.sql (its nightly cleanup removes old rows here).
-- Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.

create table if not exists public.site_hourly (
  hour_start timestamptz not null,
  country    text not null default $$$$,
  state      text not null default $$$$,
  city       text not null default $$$$,
  event      text not null check (event in ($$visit$$, $$play$$, $$pass$$)),
  source     text not null default $$$$ check (source in ($$$$, $$typed$$, $$qr$$, $$google$$, $$bing$$, $$duckduckgo$$, $$yahoo$$,
                 $$facebook$$, $$instagram$$, $$tiktok$$, $$youtube$$, $$x$$, $$linkedin$$, $$pinterest$$, $$reddit$$, $$other$$)),
  n          integer not null default 0,
  primary key (hour_start, country, state, city, event, source)
);
alter table public.site_hourly enable row level security;
revoke all on public.site_hourly from anon, authenticated;
grant select, insert, update, delete on public.site_hourly to service_role;

create or replace function public.site_add(p_country text, p_state text, p_city text, p_event text, p_source text) returns void
language plpgsql security definer set search_path = public as $f$
begin
  insert into site_hourly as t (hour_start, country, state, city, event, source, n)
  values (date_trunc($$hour$$, now()), coalesce(p_country, $$$$), coalesce(p_state, $$$$), coalesce(p_city, $$$$), p_event, coalesce(p_source, $$$$), 1)
  on conflict (hour_start, country, state, city, event, source) do update set n = t.n + 1;
end $f$;
revoke all on function public.site_add(text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.site_add(text, text, text, text, text) to service_role;

-- Totals since p_from by local day, plus passes bought in the same time.
create or replace function public.site_stats(p_from timestamptz, p_tz text) returns jsonb
language sql stable security definer set search_path = public as $f$
  select jsonb_build_object(
    $$days$$, coalesce((select jsonb_agg(x) from (
      select to_char(hour_start at time zone p_tz, $$YYYY-MM-DD$$) as d, country as co, state as st, city as ci,
             event as s, source as r, sum(n)::int as n
        from site_hourly where hour_start >= p_from
       group by 1, 2, 3, 4, 5, 6) x), $$[]$$::jsonb),
    $$bought$$, (select count(*) from passes where source = $$stripe$$ and created_at >= p_from)
  )
$f$;
revoke all on function public.site_stats(timestamptz, text) from public, anon, authenticated;
grant execute on function public.site_stats(timestamptz, text) to service_role;


-- Release 1.5 (October 2026): 90-day gift and support codes (Danny, October 16). Never sold.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Run order: after release-1.5-codes.sql. Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.
alter table public.passes drop constraint if exists passes_kind_check;
alter table public.passes add constraint passes_kind_check
  check (kind in ($$48h$$, $$30d$$, $$7d$$, $$90d$$, $$holder$$, $$forever$$));

-- Check: one row, passes_kind_check, naming 90d.
select conname, pg_get_constraintdef(oid) as rule from pg_constraint where conname = $$passes_kind_check$$;
