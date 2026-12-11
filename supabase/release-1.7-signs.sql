-- Release 1.7 #78 (December 2026): counter signs in the admin. A campaign gains a kind (campaign or sign)
-- and, for signs, a business place name, city, state, status and the date placed.
-- Data rule: place names of businesses only. No people's names, phone numbers or email.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.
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

-- The 20 counter signs from December 1: spot01 to spot20 become signs, not placed yet.
update public.campaigns set kind = $$sign$$, sign_status = coalesce(sign_status, $$not_placed$$)
 where label in (select $$spot$$ || lpad(g::text, 2, $$0$$) from generate_series(1, 20) g);

-- Check: 20 rows on live (spot01 to spot20), kind sign, status not_placed.
select label, kind, sign_status from public.campaigns where kind = $$sign$$ order by label;
