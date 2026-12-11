-- Release 1.7 #82 (Danny, December 11, 2026): the free week counts play days. free_days play days
-- within free_window_days calendar days of the first open on a device. The game keeps the play days on the device.
-- Run on mojialand-staging first, then on mojialand-live only after Danny's typed OK. Safe to run twice.
-- Written with $$ in place of quote marks, because the Supabase editor turns pasted quotes curly.
insert into public.settings (key, value, help) values
  ($$free_window_days$$, $$60$$, $$Calendar days from the first open on a device to use the free play days. Release 1.7.$$)
on conflict (key) do nothing;
update public.settings set help = $$Free play days per device: a day counts the first time a game opens that day. Then the daily minutes.$$
 where key = $$free_days$$;

-- Check: two rows, free_days 7 and free_window_days 60, with the new help lines.
select key, value, help from public.settings where key in ($$free_days$$, $$free_window_days$$) order by key;
