// Builds what the admin Analytics tab shows. Small places are folded into
// their county or state here, on the server, so the admin page never receives
// a city or county count below the small-number rule.
import { rest } from './db.mjs';
import { GAMES, LABEL_RE } from './analytics.mjs';
import UC from './uscounty.json' with { type: 'json' };

export const TZ = 'America/Detroit';
export const LIVE_MIN = 3; // a city shows with 3 or more games open
export const DAY_MIN = 5; // a city shows on days with 5 or more plays
export const CAMP_MIN = 5; // a campaign city shows with 5 or more opens
const BUCKET_MIN = [1, 3.5, 10, 20]; // middle of each play-length range
const SLOT = 5 * 60e3;
const gi = (g) => GAMES.indexOf(g);
const zeros = () => GAMES.map(() => 0);

// ---------- dates in the admin's time zone
function parts(t, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const o = {};
  for (const p of f.formatToParts(new Date(t))) o[p.type] = p.value;
  return o;
}
export function localDate(t, tz = TZ) {
  const o = parts(t, tz);
  return o.year + '-' + o.month + '-' + o.day;
}
function offsetMs(t, tz) {
  const o = parts(t, tz);
  return Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second) - Math.floor(t / 1000) * 1000;
}
// UTC time of local midnight, `back` days before the day of `t`.
export function localMidnight(t, back = 0, tz = TZ) {
  const o = parts(t, tz);
  const guess = Date.UTC(+o.year, +o.month - 1, +o.day - back);
  return guess - offsetMs(guess, tz);
}
export function lastDays(n, now, tz = TZ) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(localDate(localMidnight(now, i, tz) + 12 * 3600e3, tz));
  return out;
}

// ---------- places: city, county, state. The small-number rule works at
// every level: a small city folds into its county, a small county into its state.
export function countyOf(st, ci) {
  return (ci && UC.cities[st + '|' + ci]) || '';
}
export const countyName = (id) => UC.names[id] || '';
const isUS = (r) => r.co === 'US' && !!r.st;
const top = (by) => by.indexOf(Math.max(...by));
const addBy = (a, b) => { for (let i = 0; i < a.length; i++) a[i] += b[i] || 0; };

// entries: [{st, ci, n, by}] for US places only. Returns shown cities,
// shown counties (what is left in them after shown cities) and state rolls.
export function foldPlaces(entries, min) {
  const cities = new Map();
  const rolls = {};
  const rollBy = {};
  for (const e of entries) {
    if (!e.ci) { rolls[e.st] = (rolls[e.st] || 0) + e.n; addBy((rollBy[e.st] = rollBy[e.st] || zeros()), e.by || []); continue; }
    const k = e.st + '|' + e.ci;
    if (!cities.has(k)) cities.set(k, { city: e.ci, state: e.st, county: countyOf(e.st, e.ci), total: 0, byGame: zeros(), minutes: 0 });
    const c = cities.get(k);
    c.total += e.n;
    addBy(c.byGame, e.by || []);
    c.minutes += e.min || 0;
  }
  const shown = [];
  const left = new Map();
  for (const c of cities.values()) {
    if (c.total >= min) { shown.push(c); continue; }
    if (!c.county) { rolls[c.state] = (rolls[c.state] || 0) + c.total; addBy((rollBy[c.state] = rollBy[c.state] || zeros()), c.byGame); continue; }
    if (!left.has(c.county)) left.set(c.county, { id: c.county, name: countyName(c.county), state: c.state, total: 0, byGame: zeros(), minutes: 0 });
    const k = left.get(c.county);
    k.total += c.total;
    addBy(k.byGame, c.byGame);
    k.minutes += c.minutes;
  }
  const counties = [];
  for (const k of left.values()) {
    if (k.total >= min) counties.push(k);
    else { rolls[k.state] = (rolls[k.state] || 0) + k.total; addBy((rollBy[k.state] = rollBy[k.state] || zeros()), k.byGame); }
  }
  shown.sort((a, b) => b.total - a.total);
  counties.sort((a, b) => b.total - a.total);
  return { cities: shown, counties, rolls, rollBy };
}
// Adds one fold result into a running total (used across days).
function mergeFold(acc, f) {
  for (const c of f.cities) {
    const k = c.state + '|' + c.city;
    if (!acc.cities.has(k)) acc.cities.set(k, { ...c, byGame: zeros(), total: 0, minutes: 0 });
    const x = acc.cities.get(k);
    x.total += c.total; x.minutes += c.minutes; addBy(x.byGame, c.byGame);
  }
  for (const c of f.counties) {
    if (!acc.counties.has(c.id)) acc.counties.set(c.id, { ...c, byGame: zeros(), total: 0, minutes: 0 });
    const x = acc.counties.get(c.id);
    x.total += c.total; x.minutes += c.minutes; addBy(x.byGame, c.byGame);
  }
  for (const [st, v] of Object.entries(f.rolls)) acc.rolls[st] = (acc.rolls[st] || 0) + v;
  for (const [st, v] of Object.entries(f.rollBy)) addBy((acc.rollBy[st] = acc.rollBy[st] || zeros()), v);
}
// State totals (everything, shown or not) for the state level of the map.
function stateTotals(entries) {
  const out = {};
  for (const e of entries) {
    if (!out[e.st]) out[e.st] = { state: e.st, total: 0, byGame: zeros() };
    out[e.st].total += e.n;
    addBy(out[e.st].byGame, e.by || []);
  }
  return Object.values(out).sort((a, b) => b.total - a.total);
}

// ---------- live
export async function liveView(now = Date.now()) {
  const asOf = Math.floor(now / SLOT) * SLOT - SLOT; // the last full slot: 5 minutes behind
  const since = new Date(asOf - 5 * SLOT).toISOString();
  const { data } = await rest('GET', 'plays_live?slot_start=gte.' + encodeURIComponent(since) + '&select=slot_start,country,state,city,game,n&limit=5000');
  const rows = (Array.isArray(data) ? data : []).map((r) => ({ t: new Date(r.slot_start).getTime(), co: r.country, st: r.state, ci: r.city, g: r.game, n: Number(r.n) || 0 }));
  const bySlot = new Map();
  for (const r of rows) {
    if (r.t > asOf || gi(r.g) < 0) continue;
    if (!bySlot.has(r.t)) bySlot.set(r.t, []);
    bySlot.get(r.t).push(r);
  }
  const slotView = (list) => {
    const byGame = zeros();
    let total = 0;
    let other = 0;
    const entries = [];
    for (const r of list) {
      total += r.n;
      byGame[gi(r.g)] += r.n;
      if (!isUS(r)) { other += r.n; continue; }
      const by = zeros();
      by[gi(r.g)] = r.n;
      entries.push({ st: r.st, ci: r.ci, n: r.n, by });
    }
    const f = foldPlaces(entries, LIVE_MIN);
    return { total, byGame, other, ...f, states: stateTotals(entries) };
  };
  const cur = slotView(bySlot.get(asOf) || []);
  delete cur.rollBy;
  const feed = [];
  for (const t of [...bySlot.keys()].sort((a, b) => b - a)) {
    for (const c of slotView(bySlot.get(t)).cities) feed.push({ t: new Date(t).toISOString(), city: c.city, state: c.state, game: GAMES[top(c.byGame)], n: c.total });
  }
  cur.cities.forEach((c) => { c.countyName = countyName(c.county); delete c.minutes; });
  cur.counties.forEach((c) => { delete c.minutes; });
  return { asOf: new Date(asOf).toISOString(), games: GAMES, ...cur, feed: feed.slice(0, 8), rule: LIVE_MIN };
}

// ---------- history
export const RANGES = [1, 7, 30, 60, 90, 365];
const KEEP_DAYS = 400;
const minutesOf = (b) => b.reduce((a, v, i) => a + v * BUCKET_MIN[i], 0);

// Release 1.5 #56: rolling windows. h24 = the past 24 hours, h48 = the past 48 hours (hourly rows, no new SQL).
export const ROLLING = { h24: 24, h48: 48 };
const HOUR = 3600e3;
const hourStart = (t) => Math.floor(t / HOUR) * HOUR;
const history = async (from) => (await rest('POST', 'rpc/analytics_history', { body: { p_from: new Date(from).toISOString(), p_tz: TZ } })).data || {};
// Plays per hour of the day (local) per game, from one history answer.
function hourGames(src) {
  const out = Array.from({ length: 24 }, zeros);
  for (const r of Array.isArray(src.hours) ? src.hours : []) { const h = Number(r.h); if (h >= 0 && h < 24 && gi(r.g) >= 0) out[h][gi(r.g)] += Number(r.o) || 0; }
  return out;
}
// Plays and minutes in one history answer.
function totalsOf(src) {
  let plays = 0, minutes = 0;
  for (const r of Array.isArray(src.days) ? src.days : []) { if (gi(r.g) < 0) continue; plays += Number(r.o) || 0; minutes += minutesOf([r.b0, r.b1, r.b2, r.b3].map((v) => Number(v) || 0)); }
  return { plays, minutes };
}

export async function historyView(range, now = Date.now()) {
  const hrs = ROLLING[range] || 0;
  const n0 = RANGES.includes(Number(range)) ? Number(range) : 7;
  const end = hourStart(now);
  const from = hrs ? end - (hrs - 1) * HOUR : localMidnight(now, n0 - 1);
  const data = await history(from);
  // local days the window touches (a rolling window crosses midnight)
  let n = n0;
  if (hrs) { n = 1; while (localDate(localMidnight(now, n - 1)) > localDate(from)) n++; }
  const days = lastDays(n, now);
  const dayIx = new Map(days.map((d, i) => [d, i]));
  const src = data && typeof data === 'object' ? data : {};
  const dayRows = (Array.isArray(src.days) ? src.days : []).filter((r) => dayIx.has(r.d) && gi(r.g) >= 0);

  const perDay = days.map(() => zeros());
  const perDayMinutes = days.map(() => 0);
  const byGame = zeros();
  const closes = zeros();
  const minutesGame = zeros();
  const buckets = [0, 0, 0, 0];
  let plays = 0;
  let app = 0;
  let other = 0;
  const dayEntries = days.map(() => []);
  const allEntries = [];
  for (const r of dayRows) {
    const o = Number(r.o) || 0;
    const b = [r.b0, r.b1, r.b2, r.b3].map((v) => Number(v) || 0);
    const j = gi(r.g);
    const di = dayIx.get(r.d);
    perDay[di][j] += o;
    perDayMinutes[di] += minutesOf(b);
    byGame[j] += o;
    plays += o;
    if (r.m === 'app') app += o;
    b.forEach((v, i) => { buckets[i] += v; closes[j] += v; minutesGame[j] += v * BUCKET_MIN[i]; });
    if (!isUS(r)) { other += o; continue; }
    const by = zeros();
    by[j] = o;
    const e = { st: r.st, ci: r.ci || '', n: o, by, min: minutesOf(b) };
    dayEntries[di].push(e);
    allEntries.push(e);
  }
  // The rule applies day by day, then the days add up. A rolling window counts as one whole (Release 1.5 #56).
  const acc = { cities: new Map(), counties: new Map(), rolls: {}, rollBy: {} };
  if (hrs) mergeFold(acc, foldPlaces(allEntries, DAY_MIN));
  else for (const list of dayEntries) mergeFold(acc, foldPlaces(list, DAY_MIN));
  const cityList = [...acc.cities.values()].sort((a, b) => b.total - a.total);
  cityList.forEach((c) => { c.minutes = Math.round(c.minutes); c.countyName = countyName(c.county); });
  const countyList = [...acc.counties.values()].sort((a, b) => b.total - a.total);
  countyList.forEach((c) => { c.minutes = Math.round(c.minutes); });
  const shownCity = new Set(cityList.map((c) => c.state + '|' + c.city));
  const shownCounty = new Set(countyList.map((c) => c.id));

  // hours of the day (local): busiest hours, today's chart and the replay
  const hours = new Array(24).fill(0);
  const hoursGame = Array.from({ length: 24 }, zeros);
  const cityHours = {};
  const countyHours = {};
  const stateHours = {};
  for (const r of Array.isArray(src.hours) ? src.hours : []) {
    const h = Number(r.h);
    const o = Number(r.o) || 0;
    if (!(h >= 0 && h < 24) || gi(r.g) < 0) continue;
    hours[h] += o;
    hoursGame[h][gi(r.g)] += o;
    if (!isUS(r)) continue;
    const ck = r.st + '|' + (r.ci || '');
    const cty = countyOf(r.st, r.ci);
    if (r.ci && shownCity.has(ck)) (cityHours[ck] = cityHours[ck] || new Array(24).fill(0))[h] += o;
    else if (cty && shownCounty.has(cty)) (countyHours[cty] = countyHours[cty] || new Array(24).fill(0))[h] += o;
    else (stateHours[r.st] = stateHours[r.st] || new Array(24).fill(0))[h] += o;
  }

  // Release 1.5 #56: rolling windows. The hour chart runs from the window start to now, across midnight,
  // and the change figures compare with the window before. Each hour of the day appears once in 24 hours,
  // so the past 48 hours = (from 48 hours ago) minus (from 24 hours ago) for its first half.
  let slots = null, startHour = null;
  let prev = null;
  if (hrs) {
    const hgAll = hourGames(data);
    const hg24 = hrs === 24 ? hgAll : hourGames(await history(end - 23 * HOUR));
    slots = [];
    for (let i = 0; i < hrs; i++) {
      const t = from + i * HOUR;
      const h = Number(parts(t, TZ).hour);
      const g = hrs === 24 || i >= hrs - 24 ? hg24[h] : hgAll[h].map((v, j) => Math.max(0, v - hg24[h][j]));
      slots.push({ t: new Date(t).toISOString(), h, d: localDate(t), g });
    }
    startHour = slots[0].h;
    const both = totalsOf(await history(end - (2 * hrs - 1) * HOUR));
    const cur = totalsOf(data);
    prev = { plays: Math.max(0, both.plays - cur.plays), minutes: Math.max(0, Math.round(both.minutes - cur.minutes)) };
    // the replay steps through the window in order: hour arrays start at the window's first hour
    if (hrs === 24) for (const obj of [cityHours, countyHours, stateHours]) for (const k of Object.keys(obj)) obj[k] = obj[k].slice(startHour).concat(obj[k].slice(0, startHour));
  }
  // the period before, for the change figures (not for Today, and only inside the 400 days kept)
  if (!hrs && n > 1 && 2 * n <= KEEP_DAYS) {
    const pDays = lastDays(2 * n, now).slice(0, n);
    const pIx = new Map(pDays.map((d, i) => [d, i]));
    const { data: pd } = await rest('POST', 'rpc/analytics_history', { body: { p_from: new Date(localMidnight(now, 2 * n - 1)).toISOString(), p_tz: TZ } });
    const pRows = (pd && Array.isArray(pd.days) ? pd.days : []).filter((r) => pIx.has(r.d) && gi(r.g) >= 0);
    prev = { days: pDays, perDay: pDays.map(() => 0), perDayMinutes: pDays.map(() => 0), plays: 0, minutes: 0 };
    for (const r of pRows) {
      const o = Number(r.o) || 0;
      const m = minutesOf([r.b0, r.b1, r.b2, r.b3].map((v) => Number(v) || 0));
      prev.perDay[pIx.get(r.d)] += o;
      prev.perDayMinutes[pIx.get(r.d)] += m;
      prev.plays += o;
      prev.minutes += m;
    }
    prev.minutes = Math.round(prev.minutes);
    prev.perDayMinutes = prev.perDayMinutes.map(Math.round);
  }

  const blocked = await blockedView(from);
  const minutes = Math.round(minutesGame.reduce((a, b) => a + b, 0));
  const closed = buckets.reduce((a, b) => a + b, 0);
  const states = stateTotals(allEntries);
  return {
    range: hrs ? range : n, hours24: hrs || null, slots, startHour, tz: TZ, games: GAMES, days, perDay, perDayMinutes: perDayMinutes.map(Math.round), byGame,
    avgMinutes: minutesGame.map((m, i) => (closes[i] ? Math.round((m / closes[i]) * 10) / 10 : 0)),
    buckets, plays, minutes,
    minutesPerPlay: closed ? Math.round((minutes / closed) * 10) / 10 : 0,
    appShare: plays ? Math.round((app / plays) * 100) : 0,
    cities: cityList, counties: countyList, rolls: acc.rolls, rollBy: acc.rollBy, states, other,
    cityCount: cityList.length, stateCount: states.length,
    hours, hoursGame, cityHours, countyHours, stateHours, rule: DAY_MIN, prev, blocked,
    todayHour: Number(parts(now, TZ).hour),
  };
}

// Release 1.5 #64: website visits. Same rules as plays: counts only, a city shows on days with 5 or more visits.
export const SITE_RANGES = [7, 30, 90];
export async function websiteView(range, now = Date.now()) {
  const n = SITE_RANGES.includes(Number(range)) ? Number(range) : 7;
  const from = localMidnight(now, n - 1);
  const ask = async (f) => {
    try { const { data } = await rest('POST', 'rpc/site_stats', { body: { p_from: new Date(f).toISOString(), p_tz: TZ } }); return data && typeof data === 'object' ? data : null; } catch { return null; }
  };
  const data = await ask(from);
  if (!data) return { range: n, ready: false };
  const days = lastDays(n, now);
  const dayIx = new Map(days.map((d, i) => [d, i]));
  const perDay = days.map(() => 0);
  const funnel = { visit: 0, play: 0, pass: 0, bought: Number(data.bought) || 0 };
  const sources = {};
  const dayEntries = days.map(() => []);
  const allEntries = [];
  let other = 0;
  for (const r of Array.isArray(data.days) ? data.days : []) {
    if (!dayIx.has(r.d) || !(r.s in funnel)) continue;
    const v = Number(r.n) || 0;
    funnel[r.s] += v;
    if (r.s !== 'visit') continue;
    perDay[dayIx.get(r.d)] += v;
    sources[r.r || 'other'] = (sources[r.r || 'other'] || 0) + v;
    if (!isUS(r)) { other += v; continue; }
    const e = { st: r.st, ci: r.ci || '', n: v, by: [], min: 0 };
    dayEntries[dayIx.get(r.d)].push(e);
    allEntries.push(e);
  }
  const acc = { cities: new Map(), counties: new Map(), rolls: {}, rollBy: {} };
  for (const list of dayEntries) mergeFold(acc, foldPlaces(list, DAY_MIN));
  const cities = [...acc.cities.values()].sort((a, b) => b.total - a.total).map((c) => ({ city: c.city, state: c.state, total: c.total }));
  const counties = [...acc.counties.values()].sort((a, b) => b.total - a.total).map((k) => ({ id: k.id, name: k.name, state: k.state, total: k.total }));
  let prev = null;
  if (2 * n <= KEEP_DAYS) {
    const both = await ask(localMidnight(now, 2 * n - 1));
    if (both) {
      let all = 0;
      for (const r of Array.isArray(both.days) ? both.days : []) if (r.s === 'visit') all += Number(r.n) || 0;
      prev = { visits: Math.max(0, all - funnel.visit) };
    }
  }
  return {
    range: n, ready: true, days, perDay, visits: funnel.visit, funnel, prev, other,
    sources: Object.entries(sources).map(([k, v]) => ({ source: k, n: v })).sort((a, b) => b.n - a.n),
    cities, counties, states: stateTotals(allEntries).map((x) => ({ state: x.state, total: x.total })), rule: DAY_MIN,
  };
}

// Release 1.5 #66: visits from blocked countries and regions since a time.
// One row per country and region: page opens, server calls refused. Null when the count is not set up yet.
export async function blockedView(from) {
  try {
    const { data } = await rest('POST', 'rpc/blocked_stats', { body: { p_from: new Date(from).toISOString() } });
    const by = new Map();
    for (const r of Array.isArray(data) ? data : []) {
      if (!/^[A-Z]{2}$/.test(String(r.c))) continue;
      const key = r.c + '|' + (r.r || '');
      const o = by.get(key) || { country: r.c, region: r.r || '', page: 0, calls: 0 };
      if (r.k === 'page') o.page += Number(r.n) || 0;
      else o.calls += Number(r.n) || 0;
      by.set(key, o);
    }
    return [...by.values()].sort((a, b) => (b.page + b.calls) - (a.page + a.calls));
  } catch {
    return null;
  }
}

// ---------- campaigns
export async function campaignsView(now = Date.now()) {
  const { data } = await rest('POST', 'rpc/campaign_stats', { body: { p_tz: TZ } });
  const src = data && typeof data === 'object' ? data : {};
  const today = localDate(now);
  const list = (Array.isArray(src.campaigns) ? src.campaigns : []).map((c) => ({
    label: c.label, name: c.name, note: c.note || '', active: c.active !== false, created_at: c.created_at,
    // Release 1.7 #78: counter sign fields. Business place names only, never people.
    kind: c.kind === 'sign' ? 'sign' : 'campaign', place: c.place || '', city: c.city || '', state: c.state || '',
    sign_status: c.kind === 'sign' ? (SIGN_STATUS.includes(c.sign_status) ? c.sign_status : 'not_placed') : null, placed_at: c.placed_at || null,
    start: localDate(new Date(c.created_at).getTime()),
    open: 0, play: 0, gift: 0, pass48: 0, forever: 0, daysSum: 0, daily: {}, places: [], other: 0,
  }));
  const by = new Map(list.map((c) => [c.label, c]));
  for (const r of Array.isArray(src.days) ? src.days : []) {
    const c = by.get(r.l);
    if (!c || !(r.e in c)) continue;
    const nn = Number(r.n) || 0;
    c[r.e] += nn;
    if (r.e === 'pass48' || r.e === 'forever') c.daysSum += Number(r.ds) || 0;
    if (r.e === 'open') c.daily[r.d] = (c.daily[r.d] || 0) + nn;
  }
  for (const r of Array.isArray(src.places) ? src.places : []) {
    const c = by.get(r.l);
    if (!c) continue;
    const nn = Number(r.n) || 0;
    if (!isUS(r)) c.other += nn;
    else c.places.push({ st: r.st, ci: r.ci || '', n: nn });
  }
  for (const c of list) {
    const f = foldPlaces(c.places, CAMP_MIN);
    c.cities = f.cities.map((x) => ({ city: x.city, state: x.state, county: x.county, countyName: countyName(x.county), n: x.total }));
    c.counties = f.counties.map((x) => ({ id: x.id, name: x.name, state: x.state, n: x.total }));
    c.rolls = f.rolls;
    delete c.places;
    const bought = c.pass48 + c.forever;
    c.avgDays = bought ? Math.round((c.daysSum / bought) * 10) / 10 : null;
    delete c.daysSum;
    const series = [];
    let t = Date.parse(c.start + 'T12:00:00Z');
    const end = Date.parse(today + 'T12:00:00Z');
    for (let i = 0; t <= end && i < 400; i++, t += 864e5) {
      const d = new Date(t).toISOString().slice(0, 10);
      series.push({ d, n: c.daily[d] || 0 });
    }
    c.daily = series;
  }
  return { campaigns: list, rule: CAMP_MIN };
}

export async function createCampaign({ name, label, note }) {
  const nm = String(name || '').trim().slice(0, 60);
  const lb = String(label || '').trim().toLowerCase();
  if (!nm) throw new Error('add a name so you know which event this is');
  if (!LABEL_RE.test(lb)) throw new Error('use 2 to 24 lowercase letters, numbers or dashes for the label');
  const { data: have } = await rest('GET', 'campaigns?label=eq.' + encodeURIComponent(lb) + '&select=label&limit=1');
  if (Array.isArray(have) && have.length) throw new Error('that label is taken. Try adding a month, like -oct');
  await rest('POST', 'campaigns', { body: { label: lb, name: nm, note: String(note || '').trim().slice(0, 200) || null }, prefer: 'return=minimal' });
  return { label: lb };
}

// Release 1.7 #78: edit a campaign (name, note) and a counter sign's place and status.
// Data rule: place names of businesses only. No people's names, phone numbers or email.
export const SIGN_STATUS = ['not_placed', 'placed', 'removed'];
const PHONE_RE = /(\d[\s().+-]*){7,}/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function plainText(v, max, what) {
  const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (t.length > max) throw new Error(what + ' is too long (up to ' + max + ' letters)');
  if (/@/.test(t) || PHONE_RE.test(t)) throw new Error('no email addresses or phone numbers in ' + what + '. Business place names only');
  return t;
}
export async function updateCampaign(input, now = Date.now()) {
  const lb = String(input.label || '');
  if (!LABEL_RE.test(lb)) throw new Error('bad label');
  const { data: have } = await rest('GET', 'campaigns?label=eq.' + encodeURIComponent(lb) + '&select=label,kind,sign_status,place,city,placed_at&limit=1');
  const cur = Array.isArray(have) && have[0];
  if (!cur) throw new Error('no campaign has that label');
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const body = {};
  if (has('name')) { const nm = plainText(input.name, 60, 'the name'); if (!nm) throw new Error('add a name so you know which event this is'); body.name = nm; }
  if (has('note')) body.note = plainText(input.note, 500, 'the note') || null;
  let kind = cur.kind === 'sign' ? 'sign' : 'campaign';
  if (has('kind')) {
    if (input.kind !== 'sign' && input.kind !== 'campaign') throw new Error('kind is campaign or sign');
    kind = input.kind; body.kind = kind;
  }
  if (has('place')) body.place = plainText(input.place, 80, 'the place') || null;
  if (has('city')) body.city = plainText(input.city, 60, 'the city') || null;
  if (has('state')) {
    const st = String(input.state || '').trim().toUpperCase();
    if (st && !/^[A-Z]{2}$/.test(st)) throw new Error('use the 2-letter state, like MI');
    body.state = st || null;
  }
  const sign = ['place', 'city', 'state', 'sign_status', 'placed_at'].some(has);
  if (sign && kind !== 'sign') throw new Error('only a counter sign has a place');
  if (has('sign_status')) {
    if (!SIGN_STATUS.includes(input.sign_status)) throw new Error('status is not placed, placed or removed');
    body.sign_status = input.sign_status;
    if (input.sign_status === 'placed') {
      const place = has('place') ? body.place : cur.place, city = has('city') ? body.city : cur.city;
      if (!place || !city) throw new Error('add the place name and the city');
      if (!has('placed_at') && cur.sign_status !== 'placed') body.placed_at = localDate(now);
    }
    if (input.sign_status === 'not_placed' && !has('placed_at')) body.placed_at = null;
  }
  if (has('placed_at')) {
    const d = String(input.placed_at || '');
    if (d && (!DATE_RE.test(d) || d > localDate(now) || Number.isNaN(Date.parse(d)))) throw new Error('use a date on or before today');
    body.placed_at = d || null;
  }
  if (has('kind')) {
    if (kind === 'sign' && !cur.sign_status && !has('sign_status')) body.sign_status = 'not_placed';
    if (kind === 'campaign') Object.assign(body, { sign_status: null, place: null, city: null, state: null, placed_at: null });
  }
  if (!Object.keys(body).length) throw new Error('nothing to change');
  await rest('PATCH', 'campaigns?label=eq.' + encodeURIComponent(lb), { body, prefer: 'return=minimal' });
  return { label: lb };
}

export async function setCampaignActive({ label, active }) {
  const lb = String(label || '');
  if (!LABEL_RE.test(lb)) throw new Error('bad label');
  await rest('PATCH', 'campaigns?label=eq.' + encodeURIComponent(lb), { body: { active: !!active }, prefer: 'return=minimal' });
  return { ok: true };
}
