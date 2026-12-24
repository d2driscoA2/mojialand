// Browser checks for /pass/, /pass/done/, /play/ and the website.
// Run: NODE_PATH=$(npm root -g) node tests/browser.e2e.mjs [shotsDir]
// Builds a copy of site/ with a test public key, serves it with the
// headers from _headers (CSP included), and drives headless Chromium.
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signToken, makeTokenPayload } from '../netlify/functions/_lib/token.mjs';
import { liveView, historyView, campaignsView, lastDays } from '../netlify/functions/_lib/analytics-admin.mjs';

// Admin analytics sample data, shaped by the real server code from fake database rows.
async function analyticsSamples() {
  process.env.SUPABASE_URL = 'https://db.example.test'; process.env.SUPABASE_SERVICE_KEY = 'k';
  const SLOT = 300e3, asOf = Math.floor(Date.now() / SLOT) * SLOT - SLOT, G = ['pattern', 'bounce', 'match', 'parade', 'draw', 'share', 'feelings'];
  const PL = [['MI', 'Troy', 9], ['MI', 'Royal Oak', 7], ['MI', 'Ann Arbor', 8], ['MI', 'Detroit', 6], ['MI', 'Novi', 4], ['MI', 'Grand Rapids', 4], ['OH', 'Columbus', 3], ['OH', 'Toledo', 2], ['IN', 'Indianapolis', 3], ['IL', 'Chicago', 3], ['TX', 'Austin', 1], ['CA', 'Los Angeles', 1], ['NY', 'New York', 2], ['KS', 'Salina', 0.3], ['MI', 'Birmingham', 1.1], ['MI', 'Southfield', 1.1], ['MI', 'Farmington Hills', 1.1], ['MI', 'Rochester Hills', 1.1]];
  const live = [], days = [], hours = [];
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const [st, ci, w] of PL) for (const g of G) {
    for (let k = 0; k < 6; k++) { const n = Math.round(w * rnd() * 0.9); if (n) live.push({ slot_start: new Date(asOf - k * SLOT).toISOString(), country: 'US', state: st, city: ci, game: g, n }); }
    for (const d of lastDays(180, Date.now())) { const o = Math.round(w * 1.3 * rnd()); if (o) days.push({ d, co: 'US', st, ci, g, m: rnd() < 0.58 ? 'app' : 'web', o, b0: Math.round(o * 0.2), b1: Math.round(o * 0.3), b2: Math.round(o * 0.35), b3: Math.round(o * 0.15) }); }
    for (let h = 6; h < 22; h++) hours.push({ h, co: 'US', st, ci, g, o: Math.round(w * 3 * rnd() * (h > 15 && h < 20 ? 2 : 1)) });
  }
  const today = lastDays(1, Date.now())[0];
  const camp = { campaigns: [{ label: 'mi-troy-lib-sep', name: 'Troy library story time', note: '150 cards', active: true, created_at: new Date(Date.now() - 5 * 864e5).toISOString() }, { label: 'ig-reel-1', name: 'Instagram Reel 1', note: '', active: true, created_at: new Date(Date.now() - 2 * 864e5).toISOString() }],
    days: [{ l: 'mi-troy-lib-sep', d: today, e: 'open', n: 41, ds: 0 }, { l: 'mi-troy-lib-sep', d: today, e: 'play', n: 33, ds: 0 }, { l: 'mi-troy-lib-sep', d: today, e: 'gift', n: 12, ds: 0 }, { l: 'mi-troy-lib-sep', d: today, e: 'pass48', n: 3, ds: 4.5 }, { l: 'ig-reel-1', d: today, e: 'open', n: 18, ds: 0 }],
    places: [{ l: 'mi-troy-lib-sep', co: 'US', st: 'MI', ci: 'Troy', n: 22 }, { l: 'mi-troy-lib-sep', co: 'US', st: 'MI', ci: 'Royal Oak', n: 9 }, { l: 'mi-troy-lib-sep', co: 'US', st: 'MI', ci: 'Novi', n: 3 }, { l: 'ig-reel-1', co: 'US', st: 'TX', ci: 'Austin', n: 6 }] };
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.includes('plays_live') ? live : u.includes('analytics_history') ? { days, hours } : camp;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const out = { live: await liveView(), history: await historyView(7), history1: await historyView(1), history24: await historyView('h24'), history48: await historyView('h48'), history90: await historyView(90), campaigns: await campaignsView() };
  globalThis.fetch = saved;
  return out;
}


const { chromium } = createRequire(import.meta.url)('playwright'); // global install; NODE_PATH=$(npm root -g)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.argv[2] || path.join(os.tmpdir(), 'mojia-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (info ? ' :: ' + info : '')); };

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const JWK = publicKey.export({ format: 'jwk' });

function build(withKey) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojia-build-'));
  fs.cpSync(path.join(ROOT, 'site'), path.join(dir, 'site'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  const env = { ...process.env, MOJIA_ENV: '' };
  if (withKey) env.PASS_SIGNING_PUBLIC_JWK = JSON.stringify(JWK); else delete env.PASS_SIGNING_PUBLIC_JWK;
  const r = spawnSync('python3', ['scripts/update-csp-hash.py'], { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('build failed: ' + r.stderr);
  return path.join(dir, 'site');
}

function parseHeaders(site) {
  const blocks = []; let cur = null;
  for (const line of fs.readFileSync(path.join(site, '_headers'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    if (!line.startsWith(' ')) { cur = { path: line.trim(), h: {} }; blocks.push(cur); }
    else { const i = line.indexOf(':'); cur.h[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  return blocks;
}
const matches = (pat, p) => pat.endsWith('*') ? p.startsWith(pat.slice(0, -1)) : p === pat;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.jpg': 'image/jpeg' };

function serve(site) {
  const blocks = parseHeaders(site);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    let p = decodeURIComponent(u.pathname);
    let f = path.join(site, p);
    if (!f.startsWith(site)) { res.writeHead(403).end(); return; }
    // Release 1.5 #66: stands in for netlify/edge-functions/geo-block.js (same page paths, the blocked page, status 451).
    if (globalThis.GEO_BLOCKED && (/^\/(index\.html)?$|^\/play\/(index\.html)?$|^\/pass\/(done\/)?(index\.html)?$|^\/[rg]\//.test(p))) {
      const bh = {}; for (const b of blocks) if (matches(b.path, '/blocked/')) Object.assign(bh, b.h);
      if (bh['Content-Security-Policy']) bh['Content-Security-Policy'] = bh['Content-Security-Policy'].replace(/;\s*upgrade-insecure-requests/, '');
      delete bh['Strict-Transport-Security']; bh['Content-Type'] = 'text/html; charset=utf-8'; bh['Cache-Control'] = 'no-store';
      res.writeHead(451, bh).end(fs.readFileSync(path.join(site, 'blocked', 'index.html'))); return;
    }
    if (globalThis.HOST_PAUSED && p === '/play/') { res.writeHead(503, { 'Content-Type': 'text/html' }).end('<html><body>Site not available</body></html>'); return; }
    if (/^\/r\/[^/]+$/.test(p)) f = path.join(site, 'r', 'index.html'); // _redirects: /r/*  /r/index.html  200
    if (/^\/g\/[^/]+$/.test(p)) f = path.join(site, 'g', 'index.html'); // _redirects: /g/*  /g/index.html  200
    if (p.endsWith('/')) f = path.join(f, 'index.html');
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end('not found'); return; }
    const h = {};
    for (const b of blocks) if (matches(b.path, p)) Object.assign(h, b.h); // later rule wins (Netlify Dev behavior)
    if (h['Content-Security-Policy']) h['Content-Security-Policy'] = h['Content-Security-Policy'].replace(/;\s*upgrade-insecure-requests/, '');
    delete h['Strict-Transport-Security'];
    h['Content-Type'] = TYPES[path.extname(f)] || 'application/octet-stream';
    res.writeHead(200, h); res.end(fs.readFileSync(f));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

const FAKE_STRIPE = `window.Stripe=function(pk){return{createEmbeddedCheckoutPage:async function(o){await o.fetchClientSecret();return{mount:function(sel){var d=document.querySelector(sel);d.innerHTML='<div style="border:1px solid #ddd;border-radius:14px;padding:14px;font:14px system-ui;color:#333;display:grid;gap:9px"><div style="background:#000;color:#fff;border-radius:8px;padding:12px;text-align:center;font-weight:600">Apple Pay</div><div style="text-align:center;color:#777;font-size:12px">or pay with card</div><div>Email</div><div style="border:1px solid #ccc;border-radius:6px;height:36px"></div><div>Card information</div><div style="border:1px solid #ccc;border-radius:6px;height:36px"></div><div style="background:#7138D1;color:#fff;border-radius:8px;padding:12px;text-align:center;font-weight:600">Pay</div><div style="text-align:center;color:#777;font-size:12px">Powered by Stripe (test stand-in)</div></div>';},destroy:function(){}};}};};`;

function tokenFor(kind, endsMs) {
  const payload = makeTokenPayload({ id: crypto.randomUUID(), kind, ends_at: kind === 'forever' ? null : new Date(endsMs).toISOString() }, 'staging');
  return { token: signToken(payload, PEM), payload };
}
function tamper(tok) {
  const [b, s] = tok.split('.');
  const p = JSON.parse(Buffer.from(b, 'base64url').toString());
  p.k = 'forever'; p.e = 0;
  return Buffer.from(JSON.stringify(p)).toString('base64url') + '.' + s;
}

// Release 1.4 #32: free play shows minutes after the free week, or the free week's days left.
const FREE_CHIP = /^(\d+:\d\d|⏳ \d+d free)$/;
const site = build(true);
const siteNoKey = build(false);
const A = await serve(site), B = await serve(siteNoKey);
const base = 'http://localhost:' + A.port, baseNoKey = 'http://localhost:' + B.port;
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: 'block', ...opts });
  const page = await ctx.newPage();
  page.csp = []; page.errors = []; page.reqs = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) page.csp.push(m.text()); });
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('request', (r) => page.reqs.push(r.url()));
  return { ctx, page };
}

// one inline script per built page
for (const rel of ['index.html', 'play/index.html', 'pass/index.html', 'pass/done/index.html', 'r/index.html', 'admin/index.html']) {
  const n = (fs.readFileSync(path.join(site, rel), 'utf8').match(/<script>/g) || []).length;
  check('one inline script: ' + rel, n === 1, String(n));
}

// Release 1.2 #18: device wording says up to 5, never "every device" or "all your devices"
for (const rel of ['index.html', 'play/index.html', 'pass/index.html', 'pass/done/index.html', 'r/index.html']) {
  const t = fs.readFileSync(path.join(site, rel), 'utf8');
  check('#18 no "every device" wording: ' + rel, !/every device|all your devices/i.test(t));
}
check('#18 website pass card says up to 5 devices', /Up to 5 devices share the same 30 days\./.test(fs.readFileSync(path.join(site, 'index.html'), 'utf8')));
// Marketing Nov 5: website claims for AI answers (title, JSON-LD, FAQ, /llms.txt)
{
  const t = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
  const title = (t.match(/<title>(.*?)<\/title>/) || [])[1] || '';
  check('AI claims: title names the category, never "emoji"', /Picture Games for Kids 3 and Up/.test(title) && !/emoji/i.test(title), title);
  const blocks = [...t.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => m[1]);
  let ld = null; try { ld = JSON.parse(blocks[0]); } catch (e) {}
  check('AI claims: one JSON-LD block that parses', blocks.length === 1 && !!ld, String(blocks.length));
  const graph = (ld && ld['@graph']) || [];
  const app = graph.find(g => g['@type'] === 'WebApplication') || {};
  const prices = (app.offers || []).map(o => o.price).join(',');
  check('AI claims: offers match the pass card ($0, $4.99, $14.99)', prices === '0,4.99,14.99' && /\$4\.99/.test(t) && /\$14\.99/.test(t), prices);
  const faq = graph.find(g => g['@type'] === 'FAQPage') || { mainEntity: [] };
  const visible = faq.mainEntity.every(q => t.includes('<summary>' + q.name + '</summary><div class="a">' + q.acceptedAnswer.text + '</div>'));
  check('AI claims: every FAQPage answer matches a visible FAQ word for word', faq.mainEntity.length === 5 && visible, String(faq.mainEntity.length));
  const ll = fs.existsSync(path.join(site, 'llms.txt')) ? fs.readFileSync(path.join(site, 'llms.txt'), 'utf8') : '';
  check('AI claims: /llms.txt exists with the plain claims', /^# Mojialand/.test(ll) && /No ads/.test(ll) && /\$14\.99/.test(ll));
  const words = t + ll;
  check('AI claims: never "No tracking", "educational", "learning" or "safe" in the new copy', !/no tracking|educational|learning|\bsafe\b/i.test(ll + blocks.join('') + title));
}

// 1. WebCrypto verifies node-signed tokens
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/logo/favicon.svg');
  const { token } = tokenFor('48h', Date.now() + 3600e3);
  const r = await page.evaluate(async ([jwk, tok, bad]) => {
    const b64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const v = async (t) => { const [b, s] = t.split('.'); return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64u(s), new TextEncoder().encode(b)); };
    return [await v(tok), await v(bad)];
  }, [JWK, token, tamper(token)]);
  check('Chromium WebCrypto verifies node token', r[0] === true);
  check('Chromium WebCrypto rejects tampered token', r[1] === false);
  await ctx.close();
}

// 2. /pass/?plan=pass: sheet with Stripe stand-in; create-checkout mocked
{
  const { ctx, page } = await newPage();
  let body = null;
  await page.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE }));
  await page.route('**/.netlify/functions/create-checkout', (r) => { body = r.request().postDataJSON(); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clientSecret: 'cs_test_x_secret', publishableKey: 'pk_test_x' }) }); });
  await page.goto(base + '/pass/?plan=pass');
  await page.waitForSelector('#checkout >> text=Apple Pay');
  check('/pass/ sheet: item and price', (await page.textContent('#coItem')) === '30-day pass' && (await page.textContent('#coPrice')) === '$4.99');
  await page.goto(base + '/play/#passes'); await page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#s-plans:not(.hidden)');
  check('1.4 pass screen: Forever shown first and picked first', (await page.textContent('#pwPay')) === 'Get Forever · $14.99' && (await page.getAttribute('#pwCards .pw-plan:first-child', 'data-plan')) === 'life', await page.textContent('#pwPay'));
  await page.click('[data-plan="pass"]');
  await page.screenshot({ path: path.join(SHOTS, 'plans-14-390.png') });
  check('pass screen CTA names the pass', (await page.textContent('#pwPay')) === 'Start 30 days · $4.99', await page.textContent('#pwPay'));
  await page.click('[data-plan="life"]');
  check('pass screen CTA for Forever', (await page.textContent('#pwPay')) === 'Get Forever · $14.99');
  await page.goto(base + '/pass/?plan=pass'); await page.waitForSelector('#checkout >> text=Apple Pay');
  check('/pass/ sends only the plan', JSON.stringify(body) === '{"plan":"pass"}', JSON.stringify(body));
  check('/pass/ wordmark visible', await page.isVisible('header img[src="/logo/wordmark.png"]'));
  check('/pass/ no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  const noScroll = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  check('/pass/ no horizontal scroll at 390', noScroll);
  await page.screenshot({ path: path.join(SHOTS, 'pass-sheet-390.png') });
  await page.click('#coCancel');
  await page.waitForURL('**/play/**');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  check('Cancel returns to /play/ and routes through the gate', (await page.evaluate(() => location.hash)) === '' && await page.isVisible('#s-ngate'));
  await page.screenshot({ path: path.join(SHOTS, 'cancel-gate-390.png') });
  await ctx.close();
}

// 3. /pass/ with Stripe blocked: friendly error state
{
  const { ctx, page } = await newPage();
  let calls = 0;
  await page.route('https://js.stripe.com/**', (r) => r.abort());
  await page.route('**/.netlify/functions/create-checkout', (r) => { calls++; r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"Checkout could not start. Please try again."}' }); });
  await page.goto(base + '/pass/?plan=life');
  await page.waitForSelector('#coError:not([hidden])');
  check('/pass/ Stripe blocked: error state', await page.isVisible('#coRetry') && await page.isVisible('#coError a[href="/play/#passes"]') && (await page.locator('a[href^="mailto:"]').count()) === 0);
  check('/pass/ Stripe blocked: no checkout request made', calls === 0);
  check('/pass/ life shows Forever $14.99', (await page.textContent('#coItem')) === 'Forever' && (await page.textContent('#coPrice')) === '$14.99');
  await page.screenshot({ path: path.join(SHOTS, 'pass-error-stripe-blocked-390.png') });
  await ctx.close();
}

// 4. /pass/ create-checkout fails, then Try again works; add sends the device code
{
  const { ctx, page } = await newPage();
  const bodies = []; let n = 0;
  await page.addInitScript(() => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-AAAA-BBBB-CCCC', kind: '48h', ends_at: Date.now() + 3600e3 })));
  await page.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE }));
  await page.route('**/.netlify/functions/create-checkout', (r) => { bodies.push(r.request().postDataJSON()); n++;
    if (n === 1) r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: "That pass can't be changed. Pick a new pass." }) });
    else r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clientSecret: 'cs_test_y_secret', publishableKey: 'pk_test_x' }) }); });
  await page.goto(base + '/pass/?plan=add');
  await page.waitForSelector('#coError:not([hidden])');
  check('/pass/ server error text shown', (await page.textContent('#coErrorText')) === "That pass can't be changed. Pick a new pass.");
  await page.screenshot({ path: path.join(SHOTS, 'pass-error-server-390.png') });
  await page.click('#coRetry');
  await page.waitForSelector('#checkout >> text=Apple Pay');
  check('/pass/ Try again mounts checkout', await page.isHidden('#coError'));
  check('/pass/?plan=add sends device code', bodies[0].plan === 'add' && bodies[0].code === 'MOJI-AAAA-BBBB-CCCC', JSON.stringify(bodies[0]));
  check('/pass/ add shows Add 30 days $4.99', (await page.textContent('#coItem')) === 'Add 30 days' && (await page.textContent('#coPrice')) === '$4.99');
  await ctx.close();
}

// 4b. Release 1.4 #14 step 5: the host fails with no JSON (Netlify busy page) -> Busy, try again soon
{
  const { ctx, page } = await newPage();
  await page.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE }));
  await page.route('**/.netlify/functions/create-checkout', (r) => r.fulfill({ status: 503, contentType: 'text/html', body: '<html>Site not available</html>' }));
  await page.goto(base + '/pass/?plan=pass');
  await page.waitForSelector('#coError:not([hidden])');
  check('1.4 #14 /pass/ busy host: Busy, try again soon, card not charged, Try again shown', (await page.textContent('#coErrorText')) === 'Busy, try again soon. Your card was not charged.' && await page.isVisible('#coRetry'));
  await ctx.close();
}

// 5. /pass/done/ -> pending, then paid -> /play/#allset -> All set -> home chip green
{
  const { ctx, page } = await newPage();
  const ends = Date.now() + 48 * 3600e3;
  const { token, payload } = tokenFor('48h', ends);
  let n = 0;
  await page.route('**/.netlify/functions/confirm-session', (r) => { n++;
    if (n === 1) return r.fulfill({ status: 402, contentType: 'application/json', body: '{"status":"pending"}' });
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-TEST-CODE-2345', kind: '48h', ends_at: payload.e, token, email_masked: 'p•••@example.com', plan: 'pass' }) }); });
  await page.goto(base + '/pass/done/?session_id=cs_test_x');
  await page.screenshot({ path: path.join(SHOTS, 'done-turning-on-390.png') });
  await page.waitForURL('**/play/**', { timeout: 15000 });
  await page.waitForSelector('#s-allset:not(.hidden)');
  check('done: retried after 402', n === 2, String(n));
  check('All set: title', (await page.textContent('#pwOkTitle')) === "You're all set for 48 hours");
  const okText = await page.textContent('#pwOkText');
  check('All set: line', /^Pass on until .+\. Code emailed to p•••@example\.com\.$/.test(okText), okText);
  check('All set: hash and flag cleared', (await page.evaluate(() => location.hash)) === '' && (await page.evaluate(() => localStorage.getItem('mojia.allset'))) === null);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass')));
  check('done: saved pass', saved.code === 'MOJI-TEST-CODE-2345' && saved.kind === '48h' && saved.ends_at === payload.e && saved.token === token, JSON.stringify(saved).slice(0, 120));
  check('All set: big Hand it back button, then two quiet links (Release 1.1.1 #48)', await page.isVisible('#pwOkBack') && await page.isVisible('#pwOkHS') && await page.isVisible('#pwOkShare')
    && (await page.textContent('#pwOkHSt')) === "Put Mojialand on this phone's Home Screen" && /Use Mojialand on another device/.test(await page.textContent('#pwOkShare')));
  check('All set: the big button comes first', await page.evaluate(() => { const ids = [...document.querySelectorAll('#s-allset button')].filter((b) => b.offsetParent).map((b) => b.id); return ids[0] === 'pwOkBack'; }));
  check('All set: no friend card buttons and no Home Screen card', (await page.locator('#s-allset [data-gift]').count()) === 0 && (await page.locator('#s-allset .pw-hsbig').count()) === 0);
  const fits = await page.evaluate(() => { const s = document.querySelector('#s-allset'); return s.scrollHeight <= s.clientHeight + 1; });
  check('All set fits at 390x844 with no scrolling', fits);
  await page.screenshot({ path: path.join(SHOTS, 'allset-48h-390.png') });
  await page.evaluate(() => { navigator.share = undefined; });
  await page.click('#pwOkShare');
  await page.waitForSelector('#pwOvSoon:not(.hidden)');
  check('Send code: sheet shows the /r/ link and the code when no share sheet exists', /\/r\/MOJITESTCODE2345/.test(await page.textContent('#pwSoonText')) && /MOJI-TEST-CODE-2345/.test(await page.textContent('#pwSoonText')));
  await page.click('#pwOvSoon [data-pw-close]');
  await page.click('#pwOkBack');
  await page.waitForSelector('#s-home:not(.hidden)');
  const chip = page.locator('#s-home [data-chip]');
  check('home chip shows green pass', /pass/.test(await chip.getAttribute('class')) && /48h left/.test(await chip.textContent()), await chip.textContent());
  await page.screenshot({ path: path.join(SHOTS, 'home-chip-pass-390.png') });
  const foreign = page.reqs.filter((u) => u.includes('/play/') || true).filter((u) => !u.startsWith(base) && !u.startsWith('data:'));
  check('no third-party requests (done + play)', foreign.length === 0, foreign.join(','));
  check('no CSP violations (done + play)', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 6. add/up keep the device's code; forever shows "yours for good"
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('forever');
  await page.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-KEEP-THIS-CODE', kind: '48h', ends_at: 1, device_id: 'dev-123' })); } });
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: null, kind: 'forever', ends_at: payload.e, token, email_masked: 'p•••@example.com', plan: 'up' }) }));
  await page.goto(base + '/pass/done/?session_id=cs_test_up1');
  await page.waitForSelector('#s-allset:not(.hidden)', { timeout: 15000 });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass')));
  check('up: keeps existing code; saves a device id', saved.code === 'MOJI-KEEP-THIS-CODE' && /^[0-9a-f]{32}$/.test(saved.device_id) && saved.kind === 'forever', JSON.stringify(saved).slice(0, 100));
  check('up: "Mojialand is yours for good"', (await page.textContent('#pwOkTitle')) === 'Mojialand is yours for good');
  await page.screenshot({ path: path.join(SHOTS, 'allset-forever-390.png') });
  await page.click('#pwOkBack');
  check('forever chip', (await page.locator('#s-home [data-chip]').textContent()).includes('Forever'));
  await ctx.close();
}

// 7. tampered token: done page refuses; play ignores a tampered stored pass
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 48 * 3600e3);
  const bad = tamper(token);
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-TEST-CODE-2345', kind: 'forever', ends_at: 0, token: bad, email_masked: 'x', plan: 'life' }) }));
  await page.goto(base + '/pass/done/?session_id=cs_test_bad');
  await page.waitForSelector('#dGrace:not([hidden])');
  check('done: tampered token refused, nothing saved, grace instead', (await page.evaluate(() => localStorage.getItem('mojia.pass'))) === null
    && (await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.grace')).sid)) === 'cs_test_bad');
  await page.evaluate(() => localStorage.removeItem('mojia.grace'));
  await page.evaluate(([bad]) => { localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-TEST-CODE-2345', kind: 'forever', ends_at: 0, token: bad })); localStorage.setItem('mojia.allset', JSON.stringify({ plan: 'life', email_masked: 'x', at: Date.now() })); }, [bad]);
  await page.goto(base + '/play/#allset');
  await page.waitForTimeout(800);
  const chip = await page.locator('#s-home [data-chip]').textContent();
  check('play: tampered pass ignored (no All set, free play chip)', await page.isHidden('#s-allset') && FREE_CHIP.test(chip.trim()), chip);
  // payload edited ends_at in storage but token valid: ignored
  await page.evaluate(([tok, e]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'X', kind: '48h', ends_at: e + 864e5, token: tok })), [token, payload.e]);
  await page.reload(); await page.waitForTimeout(800);
  check('play: stored ends_at not matching token ignored', FREE_CHIP.test((await page.locator('#s-home [data-chip]').textContent()).trim()));
  await page.evaluate(([tok, e]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'X', kind: '48h', ends_at: e, token: tok })), [token, payload.e]);
  await page.reload(); await page.waitForTimeout(800);
  check('play: valid stored pass honored', /48h left/.test(await page.locator('#s-home [data-chip]').textContent()));
  await ctx.close();
}

// 7b. server keeps failing after payment: quiet retries, then free minutes; the game finishes the job
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 48 * 3600e3);
  let n = 0, ok = false;
  await page.route('**/.netlify/functions/confirm-session', (r) => { n++;
    if (!ok) return r.fulfill({ status: n % 2 ? 202 : 500, contentType: 'application/json', body: n % 2 ? '{"status":"paid_pending"}' : '{"error":"x"}' });
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-LATE-CODE-2345', kind: '48h', ends_at: payload.e, token, email_masked: 'p•••@example.com', plan: 'pass' }) }); });
  await page.goto(base + '/pass/done/?session_id=cs_test_slow1');
  await page.waitForSelector('#dGrace:not([hidden])', { timeout: 45000 });
  check('done: retried quietly about 30 seconds', n >= 10, String(n));
  check('done: "Payment received" with one Back button', (await page.textContent('#dGraceTitle')) === 'Payment received'
    && (await page.locator('#dGrace a.primary').count()) === 1 && (await page.locator('#dGrace a.primary').getAttribute('href')) === '/play/');
  check('done: no mailto anywhere', (await page.locator('a[href^="mailto:"]').count()) === 0);
  await page.screenshot({ path: path.join(SHOTS, 'done-grace-390.png') });
  await page.click('#dGrace [data-contact]');
  check('done: contact form opens in page', await page.isVisible('#cSheet') && await page.isVisible('#cEmail'));
  await page.screenshot({ path: path.join(SHOTS, 'done-contact-390.png') });
  let sent = null;
  await page.route('**/.netlify/functions/contact', (r) => { sent = r.request().postDataJSON(); r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); });
  check('done: contact form has a pass code field', await page.isVisible('#cCode'));
  await page.fill('#cEmail', 'parent@example.com'); await page.fill('#cMsg', 'Paid, pass not on');
  await page.click('#cSend');
  await page.waitForSelector('#cDone:not([hidden])');
  check('done: contact sends email, message and payment id', sent && sent.email === 'parent@example.com' && sent.session_id === 'cs_test_slow1', JSON.stringify(sent));
  await page.click('#cDone [data-close]');
  ok = true;
  await page.click('#dGrace a.primary');
  await page.waitForURL('**/play/**');
  await page.waitForFunction(() => { const c = document.querySelector('#s-home [data-chip]'); return c && /48h left/.test(c.textContent); }, null, { timeout: 15000 });
  const saved = await page.evaluate(() => [JSON.parse(localStorage.getItem('mojia.pass')), localStorage.getItem('mojia.grace')]);
  check('play: background retry turns the pass on and clears grace', saved[0] && saved[0].code === 'MOJI-LATE-CODE-2345' && saved[1] === null);
  check('no CSP violations (grace flow)', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 7c. grace chip while waiting; free play does not run down
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.grace', JSON.stringify({ sid: 'cs_test_wait1', until: Date.now() + 60 * 60e3, at: Date.now() })); localStorage.setItem('mojia.freeUsed', '999'); localStorage.setItem('mojia.firstDone', 'true'); });
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 202, contentType: 'application/json', body: '{"status":"paid_pending"}' }));
  await page.goto(base + '/play/');
  await page.waitForTimeout(900);
  const chip = (await page.locator('#s-home [data-chip]').textContent()).trim();
  check('grace: chip shows minutes, not blocked', /min/.test(chip) && await page.isHidden('#s-rest'), chip);
  await ctx.close();
}

// 7d. /pass/done/ with an unknown payment: clear message, Back and Contact us
{
  const { ctx, page } = await newPage();
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"We could not find that payment."}' }));
  await page.goto(base + '/pass/done/?session_id=cs_test_nope1');
  await page.waitForSelector('#dErr:not([hidden])');
  check('done 404: Back to Mojialand and in-page Contact us', await page.isVisible('#dErr a[href="/play/"]') && await page.isVisible('#dErr [data-contact]'));
  await page.screenshot({ path: path.join(SHOTS, 'done-error-390.png') });
  await ctx.close();
}

// 7e. /r/CODE from the email button: turns the pass on, strips the code from the address bar
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 20 * 3600e3);
  let body = null;
  await page.route('**/.netlify/functions/redeem-code', (r) => { body = r.request().postDataJSON(); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-ABCD-EFGH-JKMN', kind: '48h', ends_at: payload.e, token, email_masked: 'p•••@example.com' }) }); });
  const hist = [];
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) hist.push(f.url()); });
  await page.goto(base + '/r/MOJIABCDEFGHJKMN');
  await page.waitForSelector('#rReady:not([hidden])');
  await page.waitForTimeout(800);
  check('#33 /r/: nothing redeems before a tap', body === null && await page.isVisible('#rTap'));
  check('#33 /r/: code out of the address bar before the tap', new URL(page.url()).pathname === '/r/');
  await page.screenshot({ path: path.join(SHOTS, 'r-ready-390.png') });
  await page.click('#rTap');
  await page.waitForSelector('#s-allset:not(.hidden)', { timeout: 15000 });
  check('/r/: sends normalized code and device id', body && body.code === 'MOJI-ABCD-EFGH-JKMN' && /^[0-9a-f]{32}$/.test(body.device_id), JSON.stringify(body));
  check('/r/: All set says "Mojialand is on!"', (await page.textContent('#pwOkTitle')) === 'Mojialand is on!');
  check('/r/: no email line on this device', !/emailed/.test(await page.textContent('#pwOkText')));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass')));
  check('/r/: pass saved with code', saved.code === 'MOJI-ABCD-EFGH-JKMN' && saved.token === token);
  await page.screenshot({ path: path.join(SHOTS, 'r-allset-390.png') });
  check('/r/: no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  await page.route('**/.netlify/functions/redeem-code', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"This code is on 5 devices already. Contact us to move it to a new device."}' }));
  await page.goto(base + '/r/MOJIABCDEFGHJKMN');
  await page.click('#rTap');
  await page.waitForSelector('#rStop:not([hidden])');
  check('/r/: code gone from the address bar', new URL(page.url()).pathname === '/r/');
  check('/r/ 409: device limit message and contact', /5 devices/.test(await page.textContent('#rStopText')) && await page.isVisible('#rStop [data-contact]'));
  await page.screenshot({ path: path.join(SHOTS, 'r-limit-390.png') });
  await page.goto(base + '/r/');
  await page.waitForSelector('#rForm:not([hidden])');
  await page.fill('#rCode', 'moji abcd');
  await page.click('#rGo');
  check('/r/ no code: form with format hint', /MOJI-XXXX/.test(await page.textContent('#rErr')));
  await page.screenshot({ path: path.join(SHOTS, 'r-form-390.png') });
  await ctx.close();
}

// Release 1.2 #33: gift links wait for a tap; a stale or mismatched /g/ tap never counts
{
  const { ctx, page } = await newPage();
  const bodies = [];
  await page.route('**/.netlify/functions/redeem-code', (r) => { bodies.push(r.request().postDataJSON()); r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"x"}' }); });
  await page.goto(base + '/r/');
  await page.evaluate(() => sessionStorage.setItem('mojia.tap', JSON.stringify({ l: 'ZZZZ', t: Date.now() })));
  await page.goto(base + '/r/GIFTABCDEFGHJKMN');
  await page.waitForSelector('#rReady:not([hidden])'); await page.waitForTimeout(800);
  check('#33 /r/ gift link waits; tap flag for a different code ignored', bodies.length === 0);
  await page.evaluate(() => sessionStorage.setItem('mojia.tap', JSON.stringify({ l: 'JKMN', t: Date.now() - 600000 })));
  await page.goto(base + '/r/GIFTABCDEFGHJKMN');
  await page.waitForSelector('#rReady:not([hidden])'); await page.waitForTimeout(800);
  check('#33 /r/ old tap flag (10 minutes) ignored', bodies.length === 0);
  await page.click('#rTap'); await page.waitForSelector('#rStop:not([hidden])');
  check('#33 /r/ gift code redeems after the tap', bodies.length === 1 && bodies[0].code === 'GIFT-ABCD-EFGH-JKMN', JSON.stringify(bodies));
  check('#33 /r/ no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// Release 1.2 #11: sports, fruit and vegetable emoji in every picker; balls lead Bounce
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('#s-home [data-go="bounce"]').click()); await page.waitForTimeout(400);
  const tray = await page.evaluate(() => [...document.querySelectorAll('#vtray .tile')].slice(0, 11).map((t) => t.textContent));
  check('#11 Bounce: balls lead the tray, soccer ball picked first', tray.slice(0, 4).join('') === '⚽🏀🏈⚾' && (await page.evaluate(() => document.querySelector('#vtray .tile.on').textContent)) === '⚽', tray.join(''));
  await page.evaluate(() => document.querySelector('#s-bounce [data-go="home"]').click()); await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('#s-home [data-go="parade"]').click()); await page.waitForTimeout(400);
  await page.click('#addBtn'); await page.waitForSelector('#drawer:not(.hidden)');
  const tabs = await page.evaluate(() => [...document.querySelectorAll('#dtabs .dtab')].map((t) => t.textContent.replace(/\p{Extended_Pictographic}|\uFE0F/gu, '').trim()));
  check('#11 picker: Balls, Sports, Fruits and Veggies tabs join the library', ['Balls', 'Sports', 'Fruits', 'Veggies'].every((n) => tabs.includes(n)), tabs.join(','));
  await page.evaluate(() => { const t = [...document.querySelectorAll('#dtabs .dtab')].find((x) => /Veggies/.test(x.textContent)); t.scrollIntoView(); t.click(); });
  await page.waitForTimeout(200);
  const pk = await page.evaluate(() => { const tabsEl = document.querySelector('#dtabs'), grid = document.querySelector('#dgrid'), first = grid.querySelector('.tile'); return { first: first.textContent, scrolls: tabsEl.scrollWidth > tabsEl.clientWidth, tabsBottom: tabsEl.getBoundingClientRect().bottom, gridTop: grid.getBoundingClientRect().top, tileTop: first.getBoundingClientRect().top }; });
  check('#11 picker: the tab row scrolls sideways and covers no emoji; Veggies opens on the carrot', pk.first === '🥕' && pk.scrolls && pk.tabsBottom <= pk.tileTop + 1, JSON.stringify(pk));
  await page.screenshot({ path: path.join(SHOTS, 'picker-veggies-390.png') });
  const lib = await page.evaluate(() => [...document.querySelectorAll('#dtabs .dtab')].length);
  check('#11 picker: 10 categories', lib === 10, String(lib));
  check('#11 no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 7f. Have a code? and Contact us inside the game (behind the grown-up gate)
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('forever');
  await page.route('**/.netlify/functions/redeem-code', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-ABCD-EFGH-JKMN', kind: 'forever', ends_at: payload.e, token, email_masked: '' }) }));
  await page.goto(base + '/play/#passes');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  const ans = await page.getAttribute('#pwChoices', 'data-a');
  await page.click('#pwChoices [data-n="' + ans + '"]');
  await page.waitForSelector('#s-plans:not(.hidden)');
  await page.evaluate(() => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-SAVE-DCOD-E234', kind: '48h', ends_at: 1 })));
  await page.click('#pwHelp');
  check('game: Contact us opens a form, not an email app', await page.isVisible('#pwOvContact') && await page.isVisible('#pwCEmail'));
  check('game: contact form prefills the saved pass code', (await page.inputValue('#pwCCode')) === 'MOJI-SAVE-DCOD-E234');
  await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, 'play-contact-390.png') });
  await page.click('#pwOvContact #pwCForm [data-pw-close]');
  await page.click('#pwCode');
  await page.fill('#pwCodeIn', 'gift-abcd-efgh-jkmn');
  await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, 'play-code-390.png') });
  await page.click('#pwCodeGo');
  await page.waitForSelector('#s-allset:not(.hidden)');
  check('game: Have a code? turns Forever on', (await page.textContent('#pwOkTitle')) === 'Mojialand is on!');
  check('game: no CSP violations (code + contact)', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 8. no public key in the build: no pass is valid
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('forever');
  await page.goto(baseNoKey + '/play/');
  await page.evaluate(([tok]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'X', kind: 'forever', ends_at: 0, token: tok })), [token]);
  await page.reload(); await page.waitForTimeout(800);
  const chip = (await page.locator('#s-home [data-chip]').textContent()).trim();
  check('play without key: pass not honored', FREE_CHIP.test(chip), chip);
  const src = fs.readFileSync(path.join(siteNoKey, 'play/index.html'), 'utf8');
  check('build without key writes null', src.includes('const PASS_PUBLIC_JWK=null;'));
  await ctx.close();
}

// 9. website footer credit
{
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
  await page.goto(base + '/');
  const a = page.locator('footer a[href="https://displayedux.com"]');
  check('website footer credit link', (await a.count()) === 1 && (await a.getAttribute('rel')).includes('noopener') && (await page.locator('footer .credit').textContent()).trim() === 'Mojialand is made by DisplayedUX');
  check('website no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await a.scrollIntoViewIfNeeded();
  await page.locator('footer').screenshot({ path: path.join(SHOTS, 'website-footer.png') });
  await ctx.close();
}

// 9b. website play window: phones go straight to /play/; desktop X sits outside the game frame
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/');
  await page.click('[data-play]');
  await page.waitForURL('**/play/**');
  check('website on a phone: Play opens /play/ full screen (no overlay, no X)', new URL(page.url()).pathname === '/play/');
  await ctx.close();
}
{
  const { ctx, page } = await newPage({ viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.goto(base + '/');
  await page.click('[data-play]');
  await page.waitForURL('**/play/**');
  check('website on a sideways iPad: Play opens /play/ full screen (no phone-sized frame)', new URL(page.url()).pathname === '/play/' && (await page.locator('#player').count()) === 0);
  await ctx.close();
}
{
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
  await page.goto(base + '/');
  await page.click('[data-play]');
  await page.waitForSelector('#player:not([hidden])');
  const r = await page.evaluate(() => { const x = document.querySelector('#closePlayer').getBoundingClientRect(), d = document.querySelector('.device').getBoundingClientRect(); return { x, d, sep: x.left >= d.right || x.bottom <= d.top }; });
  check('website desktop: X does not overlap the game frame', r.sep, JSON.stringify(r));
  await page.screenshot({ path: path.join(SHOTS, 'website-player-desktop.png') });
  await ctx.close();
}

// 9c. Grown-ups: one tap on the gear opens the number gate; the label is visible
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/play/#passes');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  await page.click('#pwGateBack');
  await page.waitForSelector('#s-home:not(.hidden)');
  check('home: gear shows a "Grown-ups" label', (await page.textContent('#lockBtn .gl')).trim() === 'Grown-ups' && await page.isVisible('#lockBtn .gl'));
  await page.click('#lockBtn');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  check('home: one tap on Grown-ups opens the number gate', await page.isVisible('#s-ngate'));
  const ans = await page.getAttribute('#pwChoices', 'data-a');
  await page.click('#pwChoices [data-n="' + ans + '"]');
  await page.waitForSelector('#s-gate:not(.hidden)');
  check('number gate leads to Grown-ups', await page.isVisible('#s-gate'));
  await page.screenshot({ path: path.join(SHOTS, 'home-grownups-label-390.png') });
  await ctx.close();
}

// 9d. Home Screen handoff: manifest link carries the pass; /play/?restore= saves it
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 40 * 3600e3);
  await page.goto(base + '/play/');
  await page.waitForTimeout(500);
  check('manifest link on a non-iPhone is the install file with start_url', (await page.getAttribute('link[rel="manifest"]', 'href')) === '/manifest-install.webmanifest');
  await page.evaluate(([tok, e]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-HAND-OFFF-2345', kind: '48h', ends_at: e, token: tok })), [token, payload.e]);
  await page.reload(); await page.waitForTimeout(800);
  check('page address carries the pass token only, never the pass code (Security R1)', new URL(page.url()).search === '?restore=' + encodeURIComponent(token) && !/MOJI/.test(page.url()), page.url());
  check('body is fixed so the app never scrolls under the status bar', (await page.evaluate(() => getComputedStyle(document.body).position)) === 'fixed');
  await ctx.close();
}
{
  const { ctx, page } = await newPage(); // a fresh "Home Screen app" with empty storage
  const { token } = tokenFor('48h', Date.now() + 40 * 3600e3);
  await page.goto(base + '/play/?restore=' + encodeURIComponent(token) + '&code=MOJI-HAND-OFFF-2345');
  await page.waitForFunction(() => { const c = document.querySelector('#s-home [data-chip]'); return c && /h left/.test(c.textContent); }, null, { timeout: 8000 });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass')));
  check('restore: older Home Screen apps with &code still restore the pass and code', saved && saved.token === token && saved.code === 'MOJI-HAND-OFFF-2345');
  check('restore: address keeps the pass for Home Screen adds', new URL(page.url()).search.startsWith('?restore='));
  const badTok = tamper(token);
  await page.evaluate(() => localStorage.clear());
  await page.goto(base + '/play/?restore=' + encodeURIComponent(badTok));
  await page.waitForTimeout(800);
  check('restore: tampered token ignored', (await page.evaluate(() => localStorage.getItem('mojia.pass'))) === null);
  await ctx.close();
}

// 9c2. Have a code? with a discount code shows the pass screen with the discount and passes it to checkout
{
  const { ctx, page } = await newPage();
  let payUrl = '';
  await page.route('**/.netlify/functions/redeem-code', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"discount":{"code":"FRIENDS50","percent_off":50,"amount_off":null,"name":"Friends"}}' }));
  await page.goto(base + '/play/#passes'); await page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#s-plans:not(.hidden)');
  await page.click('#pwCode'); await page.fill('#pwCodeIn', 'friends50'); await page.click('#pwCodeGo');
  await page.waitForSelector('#pwDiscount:not([hidden])');
  check('discount: green line and halved prices', (await page.textContent('#pwDiscount')) === 'FRIENDS50 applied: 50% off' && (await page.textContent('#pwPay')) === 'Get Forever · $' + (Math.round(14.99 * 0.5 * 100) / 100).toFixed(2), await page.textContent('#pwPay'));
  await page.screenshot({ path: path.join(SHOTS, 'plans-discount-390.png') });
  await page.evaluate(() => { window.__nav = null; });
  await page.route('**/pass/**', (r) => { payUrl = r.request().url(); r.fulfill({ status: 200, contentType: 'text/html', body: '<title>x</title>' }); });
  await page.click('#pwPay');
  await page.waitForTimeout(500);
  check('discount: checkout link carries plan and promo', /\/pass\/\?plan=life&promo=FRIENDS50$/.test(payUrl), payUrl);
  await ctx.close();
}

// 9d1. iPhone gets the manifest with no start_url, so the Home Screen app opens the page it was added from
{
  const { ctx, page } = await newPage({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' });
  await page.goto(base + '/play/'); await page.waitForTimeout(400);
  check('iphone: manifest link stays the file without start_url', (await page.getAttribute('link[rel="manifest"]', 'href')) === '/manifest.webmanifest');
  const m = JSON.parse(fs.readFileSync(path.join(site, 'manifest.webmanifest'), 'utf8'));
  const mi = JSON.parse(fs.readFileSync(path.join(site, 'manifest-install.webmanifest'), 'utf8'));
  check('manifest files: iPhone one has no start_url, install one has /play/, both scope /', !('start_url' in m) && mi.start_url === '/play/' && m.scope === '/' && mi.scope === '/');
  await ctx.close();
}

// 9d2. Release 1.1.1 #39 (final, Danny October 5): no pairing number anywhere. The Home Screen card only invites; no server handoff.
{
  {
    const { ctx, page } = await newPage();
    const { token, payload } = tokenFor('48h', Date.now() + 30 * 3600e3);
    const calls = [];
    await page.route('**/.netlify/functions/handoff', (r) => { calls.push(1); r.fulfill({ status: 404, body: '' }); });
    await page.route('**/.netlify/functions/pass-check', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: '48h', ends_at: payload.e, token }) }));
    await page.addInitScript(([tok, e]) => { if (!sessionStorage.getItem('s')) { sessionStorage.setItem('s', '1'); localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-HAND-OFFF-2345', kind: '48h', ends_at: e, token: tok })); } }, [token, payload.e]);
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    await page.click('#splash'); await page.waitForTimeout(400); await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)');
    { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
    await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(500);
    const card = await page.textContent('#pwHS');
    check('Home Screen card: only the invite, no number, no pass talk', !/pairing|number|paid in safari|pass/i.test(card) && await page.isVisible('#pwHSbtn'), card);
    check('no server handoff calls', calls.length === 0);
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { get: () => true }); });
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    await page.click('#splash'); await page.waitForTimeout(400); await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)');
    { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
    await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(400);
    check('Home Screen app with no pass: card says it is on the Home Screen, nothing about passes', /On your Home Screen/.test(await page.textContent('#pwHS')) && !/pairing|paid in safari/i.test(await page.textContent('#pwHS')));
    check('Home Screen app with no pass, day 1 (1.6 #76): Have a code? sits right under the status, so no Paid already line', !/Paid already\?/.test(await page.textContent('#pwStatus')) && await page.isVisible('.pw-gutop > .pw-gurow[data-a="code"]:first-child'));
    await ctx.close();
  }
}

// 9e. Pattern (Release 1.2 #35): 6 games per level, basket fruit each game, friend on game 3, bronze after level 1
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  await page.click('#splash');
  await page.click('[data-go="pattern"]');
  await page.waitForSelector('#s-pattern:not(.hidden)');
  await page.waitForTimeout(800);
  check('#35 pattern: World 1 level 1 is AB with 2 choices', (await page.locator('#pchoices .choice').count()) === 2 && (await page.textContent('#plevel')) === 'World 1 · Level 1' && (await page.locator('#prow .pc').count()) === 5);
  check('#35 pattern: 6 dots per level, the next one pulses', (await page.locator('#pdots i').count()) === 6 && (await page.locator('#pdots i.next').count()) === 1 && (await page.locator('#pdots i.on').count()) === 0);
  check('#35 pattern: empty basket to start', (await page.textContent('#pbasket .bn')) === '0');
  await page.click('#pchoices .choice[data-ok="0"]'); await page.waitForTimeout(300);
  check('#35 pattern: a wrong pick changes nothing', (await page.textContent('#pbasket .bn')) === '0' && (await page.evaluate(() => localStorage.getItem('mojia.patGame'))) === '0');
  for (let i = 0; i < 6; i++) {
    await page.waitForSelector('#pchoices .choice[data-ok="1"]');
    await page.click('#pchoices .choice[data-ok="1"]');
    await page.waitForTimeout(300);
    if (i === 0) { await page.waitForTimeout(900); check('#35 pattern: each game drops a fruit or veggie into the basket', (await page.textContent('#pbasket .bn')) === '1' && (await page.locator('#pdots i.on').count()) === 1); }
    if (i === 2) { check('#35 pattern: game 3 sends a friend running across', (await page.locator('#s-pattern .prun').count()) === 1 && (await page.locator('#pdots i.on').count()) === 3 && await page.isHidden('#preward')); await page.screenshot({ path: path.join(SHOTS, 'pattern-halfway-390.png') }); }
    if (i === 5) { await page.waitForTimeout(400); check('#35 pattern: sixth dot sets off the party', await page.locator('#pdots.full').count() === 1 && (await page.locator('#s-pattern .confetti').count()) > 0); }
    if (i < 5) await page.waitForTimeout(1000);
  }
  await page.waitForSelector('#preward:not(.hidden)', { timeout: 5000 });
  const txt = await page.textContent('#preward');
  check('#35 pattern: level 1 gives the bronze medal and shows the basket', /bronze medal/.test(txt) && (await page.locator('#preward .pmedals span.got').count()) === 1 && /🧺/.test(txt), txt.slice(0, 80));
  await page.screenshot({ path: path.join(SHOTS, 'pattern-reward-390.png') });
  check('#35 pattern: progress stays on the device', (await page.evaluate(() => localStorage.getItem('mojia.patGame'))) === '6');
  await page.waitForSelector('#preward.hidden', { state: 'attached', timeout: 6000 });
  check('#35 pattern: level 2 is AAB, still 2 choices', (await page.textContent('#plevel')) === 'World 1 · Level 2' && (await page.locator('#pchoices .choice').count()) === 2);
  await page.reload(); await page.click('#splash'); await page.click('[data-go="pattern"]'); await page.waitForTimeout(800);
  check('#35 pattern: progress survives a reopen', (await page.textContent('#plevel')) === 'World 1 · Level 2' && (await page.textContent('#pbasket .bn')) === '6');
  await ctx.close();
}
{
  // An old saved streak maps onto the new levels; level 6 gives the crown and the world badge; world 4 has a gap in the middle
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { if (sessionStorage.getItem('s')) return; sessionStorage.setItem('s', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.patStreak', '20'); });
  await page.goto(base + '/play/');
  await page.click('#splash'); await page.click('[data-go="pattern"]'); await page.waitForTimeout(800);
  check('#35 pattern: old streak 20 maps to 15 games (World 1 level 3, game 4)', (await page.evaluate(() => localStorage.getItem('mojia.patGame'))) === '15' && (await page.textContent('#plevel')) === 'World 1 · Level 3' && (await page.locator('#pdots i.on').count()) === 3);
  await page.evaluate(() => localStorage.setItem('mojia.patGame', '35'));
  await page.reload(); await page.click('#splash'); await page.click('[data-go="pattern"]'); await page.waitForTimeout(800);
  await page.click('#pchoices .choice[data-ok="1"]');
  await page.waitForSelector('#preward:not(.hidden)', { timeout: 5000 });
  const t6 = await page.textContent('#preward');
  check('#35 pattern: level 6 gives the crown plus the unicorn badge, then a new world', /crown/.test(t6) && /unicorn badge/.test(t6) && /New world next/.test(t6) && (await page.locator('#preward .pworld span.got').count()) === 1, t6.slice(0, 120));
  await page.screenshot({ path: path.join(SHOTS, 'pattern-world-390.png') });
  await page.waitForSelector('#preward.hidden', { state: 'attached', timeout: 6000 });
  check('#35 pattern: World 2 starts with an empty basket and 3 choices', (await page.textContent('#plevel')) === 'World 2 · Level 1' && (await page.textContent('#pbasket .bn')) === '0' && (await page.locator('#pchoices .choice').count()) === 3);
  await page.evaluate(() => localStorage.setItem('mojia.patGame', String(36 * 3)));
  await page.reload(); await page.click('#splash'); await page.click('[data-go="pattern"]'); await page.waitForTimeout(800);
  const g = await page.evaluate(() => { const cells = [...document.querySelectorAll('#prow .pc')]; const i = cells.findIndex((c) => c.id === 'pslot'); return { i, n: cells.length }; });
  check('#35 pattern: World 4 puts the gap in the middle with 4 choices', g.i > 0 && g.i < g.n - 1 && (await page.locator('#pchoices .choice').count()) === 4, JSON.stringify(g));
  await page.click('#pchoices .choice[data-ok="1"]'); await page.waitForTimeout(400);
  check('#35 pattern: the right answer fills the middle gap', (await page.textContent('#pslot')).length > 0);
  check('#35 pattern: no errors', page.errors.length === 0, page.errors.join(' | '));
  await ctx.close();
}

// 9e2. play settings from the admin page apply on the next open
{
  const { ctx, page } = await newPage();
  await page.route('**/.netlify/functions/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"free_days":7,"daily_minutes":20,"daily_reset":"04:00"}' }));
  await page.addInitScript(() => { localStorage.setItem('mojia.freeStart', String(Date.now() - 10 * 864e5)); });
  await page.goto(base + '/play/');
  await page.waitForTimeout(700);
  const first = (await page.locator('#s-home [data-chip]').textContent()).trim();
  await page.reload(); await page.waitForTimeout(700);
  const second = (await page.locator('#s-home [data-chip]').textContent()).trim();
  check('play: server settings apply on the next open (3:00 then 20:00, after the free week)', /^3:0\d|^2:5\d/.test(first) && /^20:0\d|^19:5\d/.test(second), first + ' -> ' + second);
  await ctx.close();
}

// 9f. admin page: sign in with an emailed code, then passes, codes, support, settings, services
{
  const { ctx, page } = await newPage({ viewport: { width: 1024, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
  let signedIn = false; const calls = [];
  page.on('dialog', (d) => d.accept(/Send the code email/.test(d.message()) ? 'real.parent@example.com' : 'note from test'));
  await page.route('**/.netlify/functions/admin-login', (r) => {
    const m = r.request().method(); const b = m === 'POST' ? r.request().postDataJSON() : {};
    if (m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ signed_in: signedIn }) });
    if (b.step === 'send') return r.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"11111111-1111-4111-8111-111111111111"}' });
    if (b.step === 'verify') { if (b.code === '123 456') { signedIn = true; return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); } return r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"That code did not work. Check it, or send a new one."}' }); }
    signedIn = false; r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  const pass = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', code_last4: 'AB12', prefix: 'MOJI', kind: '48h', source: 'stripe', email: 'parent@example.com', stripe_session_id: 'cs_test_x1', amount_cents: 150, created_at: new Date().toISOString(), ends_at: new Date(Date.now() + 3600e3).toISOString(), device_limit: 5, status: 'active', note: null, devices: 2 };
  const AN = await analyticsSamples();
  const tellBodies = []; const bodiesBy = {};
  let freePaused = false;
  // Release 1.7 #78: a stateful sign list for the Signs tests (signMode on), 20 signs plus one campaign.
  let signMode = false;
  const today78 = lastDays(1, Date.now())[0];
  const SG = Array.from({ length: 20 }, (_, i) => { const nn = String(i + 1).padStart(2, '0'); return { label: 'spot' + nn, name: 'Counter sign ' + nn, note: 'Counter sign ' + nn + '. Not placed yet.', active: true, created_at: new Date(Date.now() - 10 * 864e5).toISOString(), start: lastDays(10, Date.now())[0], open: 0, play: 0, gift: 0, pass48: 0, forever: 0, avgDays: null, daily: [{ d: today78, n: 0 }], cities: [], counties: [], rolls: {}, deletable: false, kind: 'sign', place: '', city: '', state: '', sign_status: 'not_placed', placed_at: null }; });
  Object.assign(SG[11], { open: 4, play: 3, pass48: 1, place: 'Rebel Salon', city: 'Royal Oak', state: 'MI', sign_status: 'placed', placed_at: lastDays(3, Date.now())[0] });
  Object.assign(SG[2], { open: 9, play: 6 });
  SG.unshift({ ...SG[0], label: 'fair-dec', name: 'Winter fair', note: '', kind: 'campaign', sign_status: null, open: 2 });
  await page.route('**/.netlify/functions/admin-api', (r) => {
    const b = r.request().postDataJSON(); calls.push(b.action); if (/^passes\.(add30|forever)$/.test(b.action)) tellBodies.push(b); bodiesBy[b.action] = b;
    if (signedIn && signMode && /^campaigns\.(list|update)$/.test(b.action)) {
      if (b.action === 'campaigns.update') {
        if (/@/.test(b.place || '')) return r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"No email addresses or phone numbers in the place. Business place names only."}' });
        const c = SG.find((x) => x.label === b.label);
        if (b.sign_status === 'placed' && c.sign_status !== 'placed') c.placed_at = today78;
        for (const k of ['name', 'note', 'place', 'city', 'sign_status', 'kind']) if (k in b) c[k] = b[k];
        if ('state' in b) c.state = String(b.state).toUpperCase();
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ campaigns: SG, rule: 5 }) });
    }
    if (signedIn && /^(analytics|campaigns)\./.test(b.action)) {
      if (b.action === 'campaigns.create' && !/^[a-z0-9][a-z0-9-]{1,23}$/.test(b.label || '')) return r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Use 2 to 24 lowercase letters, numbers or dashes for the label."}' });
      const made = b.action === 'campaigns.create' ? { campaigns: [{ ...AN.campaigns.campaigns[0], label: b.label, name: b.name, open: 0, play: 0, gift: 0, pass48: 0, forever: 0, cities: [], rolls: {}, daily: [{ d: AN.campaigns.campaigns[0].daily.at(-1).d, n: 0 }], avgDays: null, deletable: true }, ...AN.campaigns.campaigns] } : null;
      const o = { 'analytics.live': AN.live, 'analytics.website': { range: 7, ready: true, days: lastDays(7, Date.now()), perDay: [3, 5, 8, 6, 9, 12, 7], visits: 50, funnel: { visit: 50, play: 21, pass: 6, bought: 2 }, prev: { visits: 40 }, other: 4, sources: [{ source: 'qr', n: 20 }, { source: 'google', n: 18 }, { source: 'typed', n: 12 }], cities: [{ city: 'Troy', state: 'MI', total: 14 }], counties: [{ id: '26125', name: 'Oakland', state: 'MI', total: 6 }], states: [{ state: 'MI', total: 30 }, { state: 'OH', total: 8 }], rule: 5 }, 'analytics.history': b.range === 'h24' ? AN.history24 : b.range === 'h48' ? AN.history48 : b.range === 1 ? AN.history1 : b.range === 90 ? AN.history90 : AN.history, 'campaigns.list': AN.campaigns, 'campaigns.create': made, 'campaigns.active': AN.campaigns, 'campaigns.delete': AN.campaigns }[b.action];
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    }
    if (!signedIn) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Please sign in."}' });
    const out = { 'passes.list': { passes: [pass] }, 'passes.note': { pass: { ...pass, note: b.note } }, 'passes.add30': { pass: { ...pass, ends_at: new Date(Date.now() + 49 * 3600e3).toISOString() }, tell: b.skip_email ? { email: 'skipped' } : { email: 'sent', to: 'p•••@example.com' } },
      'passes.batches': { batches: [{ label: 'in-fair-oct', name: 'in-fair-oct', note: 'Busy table', made: new Date().toISOString(), codes: 30, used: 12, open: 18, voided: 0, pct: 40, avgDays: 2.5, bought: 3 }] }, 'codes.end_unused': { ended: 18 }, 'codes.delete_unused': { deleted: 18 }, 'gifts.report': { totals: { made: 6, on: 3, open: 3, expired: 0, givers: 2, holders: 1, reward_days: 21 }, rounds: [{ round: 1, made: 3, on: 2 }, { round: 2, made: 3, on: 1 }], bought: { passes: 1, forever: 1, cents: 1499 }, holders: [{ last4: 'HD01', prefix: 'MOJI', started: 'free week', kind: 'holder', status: 'active', round: 0, on: 2, left: 1, reward_days: 14, email: null, made: new Date().toISOString() }] },
      'codes.labels': { labels: ['in-fair-oct', 'lincoln-elem'] }, 'campaigns.note': { ok: true },
      'passes.forever': { pass: { ...pass, kind: 'forever', ends_at: null, email: null, source: 'gift', stripe_session_id: null }, tell: { email: 'none', share: 'Good news: your Mojialand pass is Forever now. Open Mojialand on each phone or tablet and Forever shows up.' } },
      'codes.create': { code: 'GIFT-ABCD-EFGH-JKMN', pass: {} }, 'passes.code': { code: 'MOJI-ABCD-EFGH-JKMN', link: 'https://mojialand.com/r/MOJIABCDEFGHJKMN' }, 'passes.email': b.to === 'real.parent@example.com' ? { pass, sent: true } : null, 'passes.refund': { pass: { ...pass, status: 'refunded' } }, 'codes.batch': { codes: Array.from({ length: b.count }, (_, i) => ({ code: 'GIFT-B' + String(i).padStart(3, '0') + '-EFGH-JKMN', id: 'id' + i, use_by: '2027-01-17T17:00:00.000Z' })) }, 'support.list': { messages: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'mom@example.com', topic: 'pass', message: 'Code not working\n\nCode ending AB12: pass ...', created_at: new Date().toISOString(), status: 'open' }] },
      'support.set': { ok: true }, 'settings.get': { settings: [{ key: 'daily_minutes', value: 3, help: 'Free play each day.' }, { key: 'daily_reset', value: '04:00', help: 'Reset time.' }, { key: 'free_days', value: '7', help: 'Free days.' }, { key: 'new_free_paused', value: freePaused ? '1' : '0', help: '' }] }, 'settings.set': { ok: true }, 'alerts.get': { ready: true, publicKey: 'BAAA', mode: 'each', phones: [], today: 'No new players, no gift codes used.' }, 'alerts.mode': { ok: true, mode: b.mode } }[b.action];
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out || { error: 'Unknown action.' }) });
  });
  await page.goto(base + '/admin/');
  await page.waitForSelector('#vLogin:not([hidden])');
  check('admin: sign-in screen first, no data calls', await page.isVisible('#lSendBtn') && calls.length === 0);
  await page.click('#lSendBtn');
  await page.waitForSelector('#lVerify:not([hidden])');
  await page.fill('#lCode', '000000'); await page.click('#lGo');
  await page.waitForFunction(() => document.querySelector('#lErr2').textContent.length > 0);
  check('admin: wrong code shows the server message', /did not work/.test(await page.textContent('#lErr2')));
  await page.fill('#lCode', '123 456'); await page.click('#lGo');
  await page.waitForSelector('#vApp:not([hidden])');
  await page.waitForSelector('#pList .item');
  check('admin: passes list after sign-in', /parent@example\.com/.test(await page.textContent('#pList')) && /2 of 5 devices/.test(await page.textContent('#pList')));
  check('1.5 admin: Gift codes offers a 90 days kind', (await page.locator('#cKind option[value="90d"]').count()) === 1);
  await page.click('#pList [data-act="note"]');
  await page.waitForFunction(() => /note from test/.test(document.querySelector('#pList').textContent));
  check('admin: note saved through prompt', true);
  await page.click('#pList [data-act="passes.code"]');
  await page.waitForSelector('#pList .codebox');
  check('admin: Show code shows the full paid code with copy buttons', /MOJI-ABCD-EFGH-JKMN/.test(await page.textContent('#pList .codebox')) && (await page.locator('#pList .codebox [data-copy]').count()) === 2);
  await page.click('#pList [data-act="passes.email"]');
  await page.waitForFunction(() => /Code email sent to real\.parent@example\.com/.test(document.querySelector('#pErr').textContent));
  check('admin: Email code sends to the typed address', calls.includes('passes.email'));
  // Release 1.2 #27: Add 48 hours asks first, emails unless Skip email is checked
  await page.click('#pList [data-act="passes.add30"]');
  await page.waitForSelector('#pList .tellbox');
  check('#27 admin: Add 48 hours asks first and names the masked email; nothing sent yet', /p•••@example\.com/.test(await page.textContent('#pList .tellbox')) && !(await page.isChecked('#pList .skipmail')) && tellBodies.length === 0);
  await page.screenshot({ path: path.join(SHOTS, 'admin-tell-ask.png') });
  await page.click('#pList [data-tell="passes.add30"]');
  await page.waitForFunction(() => /Email sent to p•••@example\.com/.test(document.querySelector('#pList').textContent));
  check('#27 admin: confirm sends with skip_email false and shows the confirm line', tellBodies.length === 1 && tellBodies[0].skip_email === false);
  await page.click('#pList [data-act="passes.add30"]');
  await page.check('#pList .tellbox .skipmail');
  await page.click('#pList [data-tell="passes.add30"]');
  await page.waitForFunction(() => /No email sent/.test(document.querySelector('#pList').textContent));
  check('#27 admin: Skip email sends skip_email true', tellBodies.length === 2 && tellBodies[1].skip_email === true);
  await page.click('#pList [data-act="passes.add30"]'); await page.click('#pList [data-tell="cancel"]');
  check('#27 admin: Cancel closes the ask without a call', tellBodies.length === 2 && (await page.locator('#pList .tellbox').count()) === 0);
  // Release 1.2 #2: Passes tabs, sort, Campaigns and schools; iPhone width keeps cards inside their border
  await page.setViewportSize({ width: 390, height: 844 });
  const over = await page.evaluate(() => [...document.querySelectorAll('#pList .item')].some((i) => i.scrollWidth > i.clientWidth + 1 || i.getBoundingClientRect().right > document.querySelector('#pList').getBoundingClientRect().right + 1));
  check('#2 admin: pass cards fit inside their border at 390 px', !over);
  await page.screenshot({ path: path.join(SHOTS, 'admin-passes-390.png'), fullPage: true });
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.click('#pTabs [data-ptab="active"]');
  await page.waitForFunction(() => document.querySelector('#pList .item'));
  check('#2 admin: Active tab asks for active passes, most recently turned on first', bodiesBy['passes.list'].tab === 'active' && bodiesBy['passes.list'].sort === 'on' && (await page.inputValue('#pSort')) === 'on');
  await page.click('#pTabs [data-ptab="gifts"]'); await page.waitForTimeout(150);
  check('#2 admin: Gifts tab', bodiesBy['passes.list'].tab === 'gifts');
  await page.selectOption('#pSort', 'ends'); await page.waitForTimeout(150);
  check('#2 admin: sort menu sends Ends soonest', bodiesBy['passes.list'].sort === 'ends');
  await page.click('#pTabs [data-ptab="camps"]');
  await page.waitForSelector('#pList [data-label="in-fair-oct"]');
  check('#2 admin: Campaigns and schools shows one row per batch with counts', /30 codes · 12 used · 18 open · 2.5 days from making to use · 3 passes bought after/.test(await page.textContent('#pList')) && /40% used/.test(await page.textContent('#pList')) && await page.isHidden('#pSortL'));
  await page.screenshot({ path: path.join(SHOTS, 'admin-campaigns.png') });
  check('1.4 #57 admin: a batch with open codes offers End 18 unused', (await page.textContent('#pList [data-batch="end"]')) === 'End 18 unused');
  await page.click('#pList [data-batch="end"]'); await page.waitForTimeout(300);
  check('1.4 #57 admin: End unused asks first, sends the batch, and reports the count', bodiesBy['codes.end_unused'] && bodiesBy['codes.end_unused'].batch === 'in-fair-oct' && /18 unused codes in in-fair-oct ended/.test(await page.textContent('#pList')));
  check('1.5 #67 admin: a batch with unused codes offers Delete 18 unused', (await page.textContent('#pList [data-batch="delete"]')) === 'Delete 18 unused');
  await page.click('#pList [data-batch="delete"]'); await page.waitForTimeout(300);
  check('1.5 #67 admin: Delete unused asks first, sends the batch, and reports the count', bodiesBy['codes.delete_unused'] && bodiesBy['codes.delete_unused'].batch === 'in-fair-oct' && /18 unused codes in in-fair-oct deleted/.test(await page.textContent('#pList')));
  await page.click('[data-tab="gifts"]'); await page.waitForSelector('#gStats div');
  check('1.4 #58 admin: Gifts tab shows totals, rounds and sharing families with no names', /6gifts made/.test(await page.textContent('#gStats')) && /\$14\.99paid after a gift/.test(await page.textContent('#gStats')) && (await page.locator('#gRounds tbody tr').count()) === 2 && /2 turned on · 1 left · 14 of 21 bonus days/.test(await page.textContent('#gList')));
  await page.click('[data-tab="passes"]'); await page.click('#pTabs [data-ptab="camps"]').catch(() => {}); await page.waitForTimeout(300);
  await page.click('#pList [data-batch="view"]');
  await page.waitForSelector('#pBatchHead:not([hidden])');
  check('#2 admin: tapping a batch lists its codes', bodiesBy['passes.list'].batch === 'in-fair-oct' && /Codes in in-fair-oct/.test(await page.textContent('#pBatchHead')));
  await page.click('#pBack'); await page.waitForSelector('#pList [data-label]');
  await page.click('#pList [data-batch="note"]'); await page.waitForTimeout(200);
  check('#2 admin: batch note saves', bodiesBy['campaigns.note'] && bodiesBy['campaigns.note'].label === 'in-fair-oct' && bodiesBy['campaigns.note'].note === 'note from test');
  await page.click('#pTabs [data-ptab="all"]'); await page.waitForSelector('#pList .item[data-id]');
  check('admin: search hint names Hide My Email', /Hide My Email/.test(await page.getAttribute('#pq', 'placeholder')));
  check('admin: Refund button on a Stripe pass', await page.isVisible('#pList [data-act="passes.refund"]'));
  await page.click('#pList [data-act="passes.refund"]');
  await page.waitForFunction(() => /refunded/.test(document.querySelector('#pList .pill').textContent));
  check('admin: refund marks the pass refunded and hides the button', (await page.locator('#pList [data-act="passes.refund"]').count()) === 0);
  await page.click('#pList [data-act="passes.forever"]');
  await page.click('#pList [data-tell="passes.forever"]');
  await page.waitForSelector('#pList .tellbox .msg');
  check('#27 admin: no email on file shows the message with Share and Copy', /Forever now/.test(await page.textContent('#pList .tellbox .msg')) && await page.isVisible('#pList [data-sharemsg]') && await page.isVisible('#pList .tellbox [data-copy]'));
  await page.screenshot({ path: path.join(SHOTS, 'admin-tell-share.png') });
  await page.screenshot({ path: path.join(SHOTS, 'admin-passes.png') });
  await page.click('[data-tab="codes"]');
  await page.waitForSelector('#cLabels [data-label="lincoln-elem"]');
  await page.click('#cLabels [data-label="lincoln-elem"]');
  check('#2 admin: last labels offered as taps fill the batch label', (await page.inputValue('#cBatch')) === 'lincoln-elem');
  check('#2 admin: batch label rule says event or school, never a family or a child (Security R1)', /Name the event or the school, never a family or a child\./.test(await page.textContent('[data-panel="codes"]')));
  await page.fill('#cBatch', '');
  await page.click('#cGo');
  await page.waitForSelector('#cOut:not([hidden])');
  check('admin: gift code shown once with a /r/ link', (await page.textContent('#cCode')) === 'GIFT-ABCD-EFGH-JKMN' && (await page.getAttribute('#cLink', 'href')).endsWith('/r/GIFTABCDEFGHJKMN'));
  check('admin: share row with Text and Email links carrying the code', /GIFT-ABCD-EFGH-JKMN/.test(decodeURIComponent(await page.getAttribute('#cSms', 'href'))) && /r\/GIFTABCDEFGHJKMN/.test(decodeURIComponent(await page.getAttribute('#cMail', 'href'))) && await page.isVisible('#cShare [data-share="share"]'));
  // Release 1.3 #16: result card with settings; Done waits for a save; Make a code waits for Done
  check('#16 admin: result card names kind, reason and use-by; Done is gray', /7 free days · Gift/.test(await page.textContent('#cMeta')) && await page.isDisabled('#cDone') && await page.isDisabled('#cGo'));
  await page.screenshot({ path: path.join(SHOTS, 'admin-code-card.png') });
  await page.check('#cSaved');
  check('#16 admin: I saved it turns Done on', await page.isEnabled('#cDone'));
  await page.click('#cDone');
  check('#16 admin: Done closes the card and turns Make a code back on', await page.isHidden('#cOut') && await page.isEnabled('#cGo') && (await page.textContent('#cCode')) === '');
  await page.click('#cHist'); await page.waitForTimeout(200);
  check('#16 admin: Code history opens Passes, Gifts', bodiesBy['passes.list'].tab === 'gifts' && !(await page.isHidden('[data-panel="passes"]')));
  await page.click('[data-tab="codes"]');
  await page.click('#bGo');
  check('1.4 #57 admin: Make cards asks for a batch label first', /batch label first/.test(await page.textContent('#bErr')) && (await page.locator('#bList > div').count()) === 0);
  await page.fill('#bBatch', 'lincoln-elem');
  check('1.4 #57 admin: cards default to 1 code per card and count before making', (await page.inputValue('#bPer')) === '1' && (await page.textContent('#bCount')) === '10 cards, 10 codes');
  await page.fill('#bCards', '3'); await page.click('#bGo');
  await page.waitForSelector('#bOut:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#sheet .tk img.art').length === 3);
  const one = await page.evaluate(() => ({ cards: document.querySelectorAll('#sheet .bc.one.tk').length, qrs: [...document.querySelectorAll('#sheet .tk img.tq')].filter((i) => i.src.startsWith('data:image/')).length, art: [...document.querySelectorAll('#sheet .tk img.art')].filter((i) => i.src.startsWith('data:image/png')).length, codes: [...document.querySelectorAll('#sheet .tk code')].map((c) => c.textContent) }));
  check('1.4 #57 admin: 1 per card makes 3 codes for 3 cards, one big QR each', (await page.locator('#bList > div').count()) === 3 && /3 cards, 3 codes made \(1 on each card\)/.test(await page.textContent('#bOk')) && one.cards === 3 && one.qrs === 3, JSON.stringify(one));
  check('1.5.1 #73 admin: the print sheet shows card B, the golden ticket art with the QR and code on top', one.art === 3 && one.codes.join() === 'GIFT-B000-EFGH-JKMN,GIFT-B001-EFGH-JKMN,GIFT-B002-EFGH-JKMN', JSON.stringify(one));
  const tk = await page.evaluate(() => { const M = MojiCardPdf; return { heads: ['7d', '30d', '90d', 'forever'].map(M.headlineFor), date: M.useByText('2027-01-17T17:00:00.000Z'), none: M.useByText(''), mine: [...document.querySelectorAll('#sheet .tk .face')].map((f) => f.dataset.useby).join('|'), useWith: M.rightLayout(M.faceOf({ kind: '7d' }, 'Jan 17, 2027')), useWithout: M.rightLayout(M.faceOf({ kind: 'forever' }, '')), label: M.rightLayout(M.faceOf({ kind: '7d', label: 'x' }, 'Jan 17, 2027')).label !== undefined }; });
  check('1.5.1 #73 admin: headline by pass kind: 7 FREE DAYS, 30 FREE DAYS, 90 FREE DAYS, FOREVER', tk.heads.join('|') === '7 FREE DAYS|30 FREE DAYS|90 FREE DAYS|FOREVER', tk.heads.join('|'));
  check('1.5.1 #73 admin: use-by date from the code (Turn on by Jan 17, 2027); no date leaves the clause out', tk.mine === 'Jan 17, 2027|Jan 17, 2027|Jan 17, 2027' && tk.date === 'Jan 17, 2027' && tk.none === '' && tk.useWith.use !== undefined && tk.useWithout.use !== undefined && tk.useWith.qr < tk.useWithout.qr && tk.label, JSON.stringify(tk));
  const big = await page.evaluate(async () => { const t0 = performance.now(); const cards = Array.from({ length: 200 }, (_, i) => ({ code: 'GIFT-' + String(i).padStart(4, '0') + '-EFGH-JKMN', link: location.origin + '/r/GIFT' + String(i).padStart(4, '0') + 'EFGHJKMN?c=lincoln-elem', useBy: i < 150 ? 'Jan 17, 2027' : 'Jan 18, 2027' }));
    const r = await MojiCardPdf.buildTicket({ kind: '30d', label: 'lincoln-elem', cards }); const t = new TextDecoder('latin1').decode(await r.blob.arrayBuffer());
    return { pages: (t.match(/\/Type \/Page /g) || []).length, faces: r.faces, bytes: r.blob.size, codes: (t.match(/\(GIFT-\d{4}-EFGH-JKMN\)/g) || []).length, ms: Math.round(performance.now() - t0) }; });
  check('1.5.1 #73 admin: 200 cards make 20 pages, one art image per distinct face, under 3 MB', big.pages === 20 && big.faces === 2 && big.codes === 200 && big.bytes < 3e6, JSON.stringify(big));
  await page.emulateMedia({ media: 'print' }); await page.screenshot({ path: path.join(SHOTS, 'admin-cards-print-one.png'), fullPage: true });   const fitOne = await page.evaluate(() => ({ fit: [...document.querySelectorAll('#sheet .bc')].every((c) => c.scrollHeight <= c.clientHeight + 1 && c.scrollWidth <= c.clientWidth + 1), shown: [...document.body.children].filter((e) => e.id !== 'sheet' && getComputedStyle(e).display !== 'none').map((e) => e.tagName + '#' + e.id) }));
  const pagesOf = (buf) => (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  await page.evaluate(() => { const s = document.getElementById('sheet'); s.dataset.keep = s.innerHTML; s.innerHTML = s.innerHTML.repeat(4); });
  const tenCards = await page.evaluate(() => { const s = document.getElementById('sheet'); const cards = [...s.querySelectorAll('.bc')].slice(0, 10); s.innerHTML = cards.map((c) => c.outerHTML).join(''); return s.querySelectorAll('.bc').length; });
  const pdfIos = await page.pdf({ format: 'Letter', margin: { top: '0.5in', bottom: '0.5in', left: '0.5in', right: '0.5in' }, displayHeaderFooter: true, preferCSSPageSize: false });
  const pdfCss = await page.pdf({ preferCSSPageSize: true });
  fs.writeFileSync(path.join(SHOTS, 'admin-cards-one.pdf'), pdfIos);
  check('1.4 #57 admin: 10 one-code cards fit one letter page with phone-style margins and with the page CSS', tenCards === 10 && pagesOf(pdfIos) === 1 && pagesOf(pdfCss) === 1, tenCards + ' cards, ' + pagesOf(pdfIos) + ' and ' + pagesOf(pdfCss) + ' pages');
  check('1.4 #57 admin: nothing spills out of a card in print, only the sheet prints', fitOne.fit && fitOne.shown.length === 0, JSON.stringify(fitOne));
  await page.emulateMedia({ media: 'screen' });
  await page.evaluate(() => { const s = document.getElementById('sheet'); s.innerHTML = s.dataset.keep; });
  check('1.4 #57 admin: after Make cards, Make cards and Done stay gray until the codes are saved', await page.isDisabled('#bGo') && await page.isDisabled('#bDone'));
  const [dl1] = await Promise.all([page.waitForEvent('download'), page.click('#bPrint')]);
  const pdf1 = fs.readFileSync(await dl1.path()); fs.writeFileSync(path.join(SHOTS, 'admin-cards-one-real.pdf'), pdf1);
  const s1 = pdf1.toString('latin1');
  check('1.4 #57 admin: Print cards makes a real PDF, one letter page, every code on it', dl1.suggestedFilename() === 'mojialand-cards.pdf' && s1.startsWith('%PDF-1.4') && (s1.match(/\/Type \/Page /g) || []).length === 1 && s1.includes('/MediaBox [0 0 612 792]') && ['GIFT-B000-EFGH-JKMN', 'GIFT-B001-EFGH-JKMN', 'GIFT-B002-EFGH-JKMN'].every((c) => s1.includes('(' + c + ')')));
  check('1.4 #57 admin: PDF cards are exact business cards, 252 by 144 points, placed like Avery 8371', /252 0 0 144 54 612 cm \/Im1 Do/.test(s1) && /252 0 0 144 306 612 cm \/Im1 Do/.test(s1) && /252 0 0 144 54 468 cm \/Im1 Do/.test(s1));
  check('1.5.1 #73 admin: the ticket art is one 300 dpi image (1050 by 600) shared by the batch; QR stays vector', (s1.match(/\/Subtype \/Image \/Width 1050 \/Height 600/g) || []).length === 1 && (s1.match(/ re /g) || []).length > 300 && !/emoji/i.test(s1));
  check('1.4 #57 admin: PDF hint says actual size', /100 percent/.test(await page.textContent('#bPdfHint')));
  check('1.4 #57 admin: printing the PDF turns Done on', await page.isEnabled('#bDone'));
  await page.fill('#bNote', 'Lincoln Elementary, Oct 2026');
  await page.click('#bDone');
  check('1.4 #57 admin: Done clears the codes, the note and the batch label, and turns Make cards back on', await page.isHidden('#bOut') && (await page.locator('#bList > div').count()) === 0 && (await page.inputValue('#bNote')) === '' && (await page.inputValue('#bBatch')) === '' && await page.isEnabled('#bGo') && (await page.inputValue('#bPer')) === '1');
  await page.fill('#bBatch', 'lincoln-elem');
  await page.selectOption('#bPer', '3');
  check('1.4 #57 admin: switching to 3 per card updates the count line', (await page.textContent('#bCount')) === '3 cards, 9 codes');
  await page.fill('#bCards', '4'); await page.click('#bGo');
  await page.waitForSelector('#bOut:not([hidden])');
  await page.waitForFunction(() => /4 cards/.test(document.querySelector('#bOk').textContent));
  const [dl3] = await Promise.all([page.waitForEvent('download'), page.click('#bPrint')]);
  const s3 = fs.readFileSync(await dl3.path()).toString('latin1');
  fs.writeFileSync(path.join(SHOTS, 'admin-cards-three-real.pdf'), fs.readFileSync(await dl3.path()));
  check('1.4 #57 admin: 3-per-card PDF holds 4 cards and 12 codes on one page', (s3.match(/\/Type \/Page /g) || []).length === 1 && (s3.match(/252 144 re S/g) || []).length === 4 && (s3.match(/\(GIFT-/g) || []).length === 12 && s3.includes('(7 free days for 3'));
  check('1.5.1 #73 admin: 3-code cards keep the old layout and never say emoji', !/Width 1050/.test(s3) && !/emoji/i.test(s3) && !/emoji/i.test(await page.textContent('#sheet')) && s3.includes('(Picture games for kids 3'));
  check('admin: cards batch makes 3 codes per card', (await page.locator('#bList > div').count()) === 12 && /4 cards, 12 codes made \(3 on each card\)/.test(await page.textContent('#bOk')));
  check('1.4 #57 admin: the count line matches the codes made', (await page.textContent('#bCount')) === '4 cards, 12 codes');
  const sheet = await page.evaluate(() => ({ cards: document.querySelectorAll('#sheet .bc').length, qrs: [...document.querySelectorAll('#sheet .q img')].filter((i) => i.src.startsWith('data:image/')).length, codes: document.querySelectorAll('#sheet .q code').length }));
  check('admin: print sheet has 4 cards, 12 QR codes, 12 codes', sheet.cards === 4 && sheet.qrs === 12 && sheet.codes === 12, JSON.stringify(sheet));
  check('#2 admin: cards carry the batch label in small print and in the batch call', bodiesBy['codes.batch'].batch === 'lincoln-elem' && (await page.locator('#sheet .blabel').count()) === 4 && /lincoln-elem/.test(await page.textContent('#sheet .blabel')));
  await page.emulateMedia({ media: 'print' });
  await page.screenshot({ path: path.join(SHOTS, 'admin-cards-print.png'), fullPage: true });
  check('1.4 #57 admin: 3-code cards fit their card in print', await page.evaluate(() => [...document.querySelectorAll('#sheet .bc')].every((c) => c.scrollHeight <= c.clientHeight + 1 && c.scrollWidth <= c.clientWidth + 1)), JSON.stringify(await page.evaluate(() => { const c = document.querySelector('#sheet .bc'); return { card: [c.scrollWidth, c.clientWidth, c.scrollHeight, c.clientHeight], l: c.querySelector('.l').getBoundingClientRect().height, r: c.querySelector('.r').getBoundingClientRect().height, rw: c.querySelector('.r').scrollWidth, rcw: c.querySelector('.r').clientWidth }; })));
  await page.emulateMedia({ media: null });
  await page.screenshot({ path: path.join(SHOTS, 'admin-codes.png') });
  await page.click('[data-tab="support"]');
  await page.waitForSelector('#sList .item');
  check('admin: support inbox lists the message', /mom@example\.com/.test(await page.textContent('#sList')));
  // phone alerts (Release 1.1 #23)
  await page.click('[data-tab="settings"]');
  await page.waitForFunction(() => /Today so far/.test(document.querySelector('#alInfo').textContent));
  check('admin: Phone alerts card with turn on, test, and when to buzz', await page.isVisible('#alOn') && await page.isVisible('#alTest') && (await page.inputValue('#alMode')) === 'each' && /No phones get alerts yet/.test(await page.textContent('#alInfo')));
  await page.selectOption('#alMode', 'daily');
  await page.waitForFunction(() => /Saved/.test(document.querySelector('#alOk').textContent));
  check('admin: changing when to buzz saves', calls.includes('alerts.mode'));
  check('admin: page carries a Home Screen manifest', (await page.getAttribute('link[rel=manifest]', 'href')) === '/admin/manifest.webmanifest');
  const man = await page.evaluate(() => fetch('/admin/manifest.webmanifest').then((r) => r.json()));
  const sw = await page.evaluate(() => fetch('/admin/sw.js').then((r) => r.text()));
  check('admin: manifest opens standalone at /admin/; service worker shows pushes', man.display === 'standalone' && man.start_url === '/admin/' && man.scope === '/admin/' && /showNotification/.test(sw) && !/addEventListener\('fetch'/.test(sw));
  await page.screenshot({ path: path.join(SHOTS, 'admin-alerts.png') });
  await page.click('[data-tab="support"]'); await page.waitForSelector('#sList .item');
  await page.click('#sList [data-st="done"]');
  await page.waitForTimeout(300);
  check('admin: mark done calls support.set', calls.includes('support.set'));
  await page.click('[data-tab="settings"]');
  await page.waitForSelector('#stList .item');
  await page.fill('#stList .item[data-key="daily_minutes"] input', '5');
  await page.press('#stList .item[data-key="daily_minutes"] input', 'Tab');
  await page.waitForFunction(() => /Saved/.test(document.querySelector('#stOk').textContent));
  check('admin: settings save on change', calls.includes('settings.set'));
  check('1.4 #14 admin: four busy day switches show off when no row exists, and stay out of the number list', (await page.locator('#swList button[data-sw]').count()) === 4 && (await page.locator('#swList button[data-to="1"]').count()) === 4 && (await page.locator('#stList .item[data-key="lite_home"]').count()) === 0);
  await page.click('#swList button[data-sw="emails_paused"]');
  await page.waitForFunction(() => /On: Pause emails/.test(document.querySelector('#swOk').textContent));
  check('1.4 #14 admin: Turn on sends emails_paused = 1', bodiesBy['settings.set'].key === 'emails_paused' && String(bodiesBy['settings.set'].value) === '1');
  await page.click('[data-tab="services"]');
  check('admin: services tab lists Stripe, Supabase, Resend with links', (await page.locator('#svcList a[href^="https://"]').count()) >= 8 && /Stripe/.test(await page.textContent('#svcList')));
  await page.screenshot({ path: path.join(SHOTS, 'admin-services.png') });
  // Analytics tab
  await page.click('[data-tab="analytics"]');
  await page.waitForSelector('#anLiveMap svg .anBub');
  await page.waitForTimeout(300);
  check('analytics: live counter and map bubbles', Number((await page.textContent('#anTotal')).replace(/,/g, '')) === AN.live.total && (await page.locator('#anLiveMap .anBub').count()) === AN.live.cities.length + AN.live.counties.length && AN.live.cities.length > 0, AN.live.total + ' / ' + AN.live.cities.length + ' + ' + AN.live.counties.length);
  check('analytics: small places show as +N on the state, never by name', !JSON.stringify(AN).includes('Salina') && (await page.locator('#anLiveMap .anRoll').count()) >= 1);
  check('analytics: live boards filled', (await page.locator('#anBusy .anRow').count()) >= 1 && (await page.locator('#anGames .anRow').count()) === 7 && (await page.locator('#anFeed .it').count()) >= 1);
  await page.focus('#anLiveMap .anBub');
  check('analytics: bubble tip shows counts by game', await page.isVisible('#anLiveMap .anTip') && /,\s*MI|,\s*[A-Z]{2}/.test(await page.textContent('#anLiveMap .anTip')));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-live.png'), fullPage: true });
  await page.click('#anViews [data-v="history"]');
  await page.waitForSelector('#anHistMap svg .anBub');
  check('analytics: history tiles, charts and tables', /Plays/.test(await page.textContent('#anKpis')) && (await page.locator('#anOverTime rect').count()) > 5 && (await page.locator('#anHours rect').count()) === 24 && (await page.locator('#anTPlays tbody tr').count()) >= 1);
  await page.fill('#anHour', '9');
  await page.dispatchEvent('#anHour', 'input');
  check('analytics: hour slider replays the day', /By /.test(await page.textContent('#anHourLbl')));
  check('1.5 #56 analytics: History opens on Past 24 hours with the hour chart across the window', bodiesBy['analytics.history'].range === 'h24' && /Plays by hour, past 24 hours/.test(await page.textContent('#anOtTitle')) && (await page.locator('#anRanges [data-r="h24"][aria-pressed="true"]').count()) === 1 && (await page.locator('#anRanges [data-r="1"]').count()) === 0 && await page.isHidden('#anTrendCard') && /Replay the 24 hours/.test(await page.textContent('#anPlay')));
  await page.click('#anRanges [data-r="h48"]');
  await page.waitForFunction(() => /past 48 hours/.test(document.querySelector('#anOtTitle').textContent));
  check('1.5 #56 analytics: Past 48 hours shows 48 hourly columns and compares with the 48 hours before', calls.filter((c) => c === 'analytics.history').length === 2 && (await page.locator('#anOverTime svg text.anAxis').count()) >= 8 && (!AN.history48.prev || !AN.history48.prev.plays || /vs the 48 hours before/.test(await page.textContent('#anKpis'))) && await page.isHidden('#anReplayRow'));
  await page.click('#anRanges [data-r="7"]');
  await page.waitForFunction(() => /per day/.test(document.querySelector('#anOtTitle').textContent));
  check('analytics: usage trend with the week before', (await page.locator('#anTrendPlays polyline.anCur').count()) === 1 && (await page.locator('#anTrendPlays polyline.anPrev').count()) === 1 && /vs the 7 days before/.test(await page.textContent('#anKpis')));
  check('analytics: small towns show as a county bubble', AN.history.counties.some((k) => k.name === 'Oakland') && (await page.locator('#anHistMap .anBub.cty').count()) >= 1, JSON.stringify(AN.history.counties.map((k) => k.name + ' ' + k.total)));
  await page.$eval('#anHistMap path.anState[data-st="MI"]', (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitForSelector('#anHistMap path.anCounty');
  await page.waitForTimeout(600);
  check('analytics: tap a state zooms in with its counties and a place list', (await page.locator('#anHistMap path.anCounty').count()) === 83 && /Michigan/.test(await page.textContent('#anHistMap .anCrumbs')) && /Troy/.test(await page.textContent('#anHistPlaces')) && /Small towns in Oakland County/.test(await page.textContent('#anHistPlaces')));
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-state.png'), fullPage: false, clip: { x: 0, y: 0, width: 1024, height: 1400 } }).catch(() => {});
  await page.$eval('#anHistMap path.anCounty[data-id="26125"]', (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitForFunction(() => /Oakland County, Michigan/.test(document.querySelector('#anHistPlaces').textContent));
  await page.waitForTimeout(600);
  check('analytics: tap a county lists its towns', /Troy/.test(await page.textContent('#anHistPlaces')) && !/Ann Arbor/.test(await page.textContent('#anHistPlaces')));
  await page.locator('#anHistMap').screenshot({ path: path.join(SHOTS, 'admin-analytics-county.png') });
  await page.click('#anHistMap .anBack');
  await page.waitForFunction(() => !/Oakland County, Michigan/.test(document.querySelector('#anHistPlaces').textContent));
  await page.click('#anHistMap .anBack');
  await page.waitForFunction(() => document.querySelectorAll('#anHistMap path.anCounty').length === 0);
  check('analytics: Back returns to the whole US', (await page.textContent('#anHistPlaces')) === '');
  await page.click('#anRanges [data-r="90"]');
  await page.waitForFunction(() => /per week/.test(document.querySelector('#anTrendPlaysT').textContent));
  check('analytics: 90 days groups by week and compares with the 90 days before', /vs the 90 days before/.test(await page.textContent('#anKpis')) && (await page.locator('#anTrendPlays polyline.anPrev').count()) === 1 && await page.isHidden('#anReplayRow'));
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-90.png'), fullPage: true });
  await page.click('#anRanges [data-r="7"]');
  await page.waitForFunction(() => /per day/.test(document.querySelector('#anTrendPlaysT').textContent));
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-history.png'), fullPage: true });
  await page.click('#anViews [data-v="website"]');
  await page.waitForSelector('#anWKpis .anKpi');
  check('1.5 #64 admin Website view: visits with change, sources, funnel, places', /Visits50/.test(await page.textContent('#anWKpis')) && /vs the 7 days before/.test(await page.textContent('#anWKpis')) && (await page.locator('#anWSources .anRow').count()) === 3 && /QR cards/.test(await page.textContent('#anWSources')) && (await page.locator('#anWFunnel .anRow').count()) === 4 && /Troy, MI/.test(await page.textContent('#anWPlaces')) && /Small towns in Oakland/.test(await page.textContent('#anWPlaces')) && (await page.locator('#anWTrend polyline.anCur').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-website.png'), fullPage: true });
  await page.click('#anWRanges [data-w="30"]'); await page.waitForTimeout(200);
  check('1.5 #64 admin Website view: range buttons ask for 30 days', bodiesBy['analytics.website'].range === 30);
  await page.click('#anViews [data-v="campaigns"]');
  await page.waitForSelector('#anCamps .anCamp');
  check('analytics: campaign cards with QR codes', (await page.locator('#anCamps .anCamp img[src^="data:image/"]').count()) === 2);
  check('analytics: campaign board funnel', /41/.test(await page.textContent('#anBoardC')) && /1\.5/.test(await page.textContent('#anBoardC')) && (await page.locator('#anCampMap .anBub').count()) === 2);
  await page.fill('#anName', 'Pumpkin Fest Oct!');
  check('analytics: label fills from the name', (await page.inputValue('#anLabel')) === 'pumpkin-fest-oct' && /\?c=pumpkin-fest-oct$/.test(await page.textContent('#anLinkPrev')));
  await page.click('#anMakeBtn');
  await page.waitForFunction(() => /Pumpkin Fest Oct!/.test(document.querySelector('#anBoardC').textContent));
  check('analytics: new campaign opens its board', /No opens yet/.test(await page.textContent('#anBoardC')));
  check('1.6 #74 admin: an empty campaign shows Delete', await page.isVisible('#anDelC'));
  await page.fill('#anName', 'x'); await page.fill('#anLabel', '');
  await page.click('#anMakeBtn');
  await page.waitForFunction(() => document.querySelector('#anMakeErr').textContent.length > 0);
  check('analytics: bad label shows the server message', /lowercase/.test(await page.textContent('#anMakeErr')));
  const [dlc] = await Promise.all([page.waitForEvent('download'), page.click('#anPrintC')]);
  const sc = fs.readFileSync(await dlc.path()).toString('latin1'); fs.writeFileSync(path.join(SHOTS, 'admin-qr-cards.pdf'), fs.readFileSync(await dlc.path()));
  check('analytics: campaign QR cards print as a PDF page of 10 golden tickets with the campaign link', dlc.suggestedFilename() === 'mojialand-qr-cards.pdf' && (sc.match(/\/Type \/Page /g) || []).length === 1 && (sc.match(/cm \/Im1 Do/g) || []).length === 10 && (sc.match(/\?c=pumpkin-fest-oct\)/g) || []).length === 10 && !/emoji/i.test(sc));
  const campFace = await page.evaluate(() => MojiCardPdf.faceOf({ campaign: { link: 'x', host: 'x', freeDays: 7 } }));
  check('1.5.1 #73 analytics: campaign card headline Scan to play free, pill names the Free days setting', campFace.headline === 'Scan to play free' && campFace.pill === '7 FREE DAYS' && bodiesBy['settings.get'] !== undefined, JSON.stringify(campFace));
  freePaused = true;
  await page.click('#anCamps .anCamp:nth-child(2)'); await page.waitForSelector('#anPrintC');
  await page.click('#anPrintC'); await page.waitForFunction(() => /paused/.test(document.querySelector('#anErr').textContent));
  check('1.5.1 #73 analytics: paused free weeks print no campaign cards and say why', /Turn them on in Settings/.test(await page.textContent('#anErr')));
  check('1.6 #74 admin: a campaign with opens shows no Delete', !(await page.isVisible('#anDelC')));
  freePaused = false;
  await page.click('#anCamps .anCamp:nth-child(1)'); await page.waitForSelector('#anDelC');
  let delAsk = '';
  const recAsk = (dl) => { delAsk = dl.message(); };
  page.on('dialog', recAsk);
  await page.click('#anDelC');
  await page.waitForFunction(() => document.querySelectorAll('#anCamps .anCamp').length === 2);
  page.off('dialog', recAsk);
  check('1.6 #74 admin: Delete asks first naming the label, sends it, and the card leaves', /^Delete the campaign pumpkin-fest-oct\?/.test(delAsk) && bodiesBy['campaigns.delete'] && bodiesBy['campaigns.delete'].label === 'pumpkin-fest-oct', delAsk);
  await page.click('#anCamps .anCamp:nth-child(1)'); await page.waitForSelector('#anPrintC');
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-campaigns.png'), fullPage: true });
  // Release 1.7 #78: counter signs. Phone first: the Signs list at 390 wide, three taps and two fields to mark a sign placed.
  check('1.7 #78 no campaigns are signs: the Signs list stays hidden', await page.isHidden('#anSignsCard'));
  await page.setViewportSize({ width: 390, height: 844 });
  signMode = true;
  await page.click('#anViews [data-v="live"]'); await page.waitForTimeout(200);
  await page.click('#anViews [data-v="campaigns"]'); // tap 1 (the Campaigns view)
  await page.waitForSelector('#anSigns .anSign');
  const rows78 = () => page.$$eval('#anSigns .anSign', (els) => els.map((e) => e.dataset.l));
  let r78 = await rows78();
  check('1.7 #78 Signs list: 20 signs, campaigns left out, most opens first then by number', r78.length === 20 && r78[0] === 'spot03' && r78[1] === 'spot12' && r78[2] === 'spot01' && !r78.includes('fair-dec'), r78.slice(0, 4).join());
  check('1.7 #78 Signs list: summary counts and a row shows number, place, city, status, date, opens, plays, passes', /1 placed · 19 not placed/.test(await page.textContent('#anSignsSum')) && /Rebel Salon/.test(await page.textContent('[data-l="spot12"]')) && /Royal Oak, MI/.test(await page.textContent('[data-l="spot12"]')) && /Placed \w{3} \d+/.test(await page.textContent('[data-l="spot12"] .sStat')) && /4 QR opens · 3 plays · 1 passes/.test(await page.textContent('[data-l="spot12"] .sCounts')) && (await page.textContent('[data-l="spot12"] .sNum')) === '12');
  const lay78 = await page.evaluate(() => { const r = [...document.querySelectorAll('#anSigns .anSign')].slice(0, 2).map((e) => e.getBoundingClientRect()); const btn = document.querySelector('[data-l="spot15"] button[data-a="place"]').getBoundingClientRect(); return { oneCol: Math.abs(r[0].left - r[1].left) < 1 && r[1].top > r[0].bottom, wide: document.documentElement.scrollWidth <= innerWidth + 1, btnH: btn.height }; });
  check('1.7 #78 phone layout at 390: one column, no sideways scroll, big buttons', lay78.oneCol && lay78.wide && lay78.btnH >= 44, JSON.stringify(lay78));
  check('1.7 #78 sign cards carry the game link /play/?c=', /\/play\/\?c=spot15/.test(await page.textContent('#anCamps')));
  await page.click('[data-l="spot15"] button[data-a="place"]'); // tap 2
  await page.waitForSelector('[data-l="spot15"] .sForm');
  check('1.7 #78 Mark placed opens place and city, state filled with MI, cursor in the place name', await page.evaluate(() => document.activeElement && document.activeElement.name === 'place') && (await page.inputValue('[data-l="spot15"] input[name="state"]')) === 'MI');
  await page.fill('[data-l="spot15"] input[name="place"]', 'front@desk.com'); await page.fill('[data-l="spot15"] input[name="city"]', 'Birmingham');
  await page.click('[data-l="spot15"] button[type="submit"]');
  await page.waitForFunction(() => /phone numbers/.test(document.querySelector('[data-l="spot15"] .sErr').textContent));
  check('1.7 #78 the server refusal shows in the sign form and nothing changes', /Business place names only/.test(await page.textContent('[data-l="spot15"] .sErr')) && /1 placed/.test(await page.textContent('#anSignsSum')));
  await page.fill('[data-l="spot15"] input[name="place"]', 'Bloom Pediatrics');
  await page.click('[data-l="spot15"] button[type="submit"]'); // tap 3
  await page.waitForFunction(() => /2 placed/.test(document.querySelector('#anSignsSum').textContent));
  const ub = bodiesBy['campaigns.update'];
  check('1.7 #78 Save sends place, city, state and placed; the row shows the place and today', ub.label === 'spot15' && ub.place === 'Bloom Pediatrics' && ub.city === 'Birmingham' && ub.state === 'MI' && ub.sign_status === 'placed' && /Bloom Pediatrics/.test(await page.textContent('[data-l="spot15"]')) && /Placed/.test(await page.textContent('[data-l="spot15"] .sStat')), JSON.stringify(ub));
  await page.screenshot({ path: path.join(SHOTS, 'admin-signs-phone.png'), fullPage: false });
  await page.click('#anSignF [data-f="placed"]');
  await page.click('#anSignS [data-s="num"]');
  check('1.7 #78 filter Placed and sort by number', (await rows78()).join() === 'spot12,spot15');
  let ask78 = '';
  const rec78 = (dl) => { ask78 = dl.message(); };
  page.on('dialog', rec78);
  await page.click('[data-l="spot15"] button[data-a="remove"]');
  await page.waitForFunction(() => !document.querySelector('[data-l="spot15"]'));
  page.off('dialog', rec78);
  check('1.7 #78 Removed asks first, keeps place and counts, and leaves the Placed filter', /^Mark sign 15 removed from Bloom Pediatrics\?/.test(ask78) && bodiesBy['campaigns.update'].sign_status === 'removed' && Object.keys(bodiesBy['campaigns.update']).filter((k) => k !== 'action').join() === 'label,sign_status', ask78);
  await page.click('#anSignF [data-f="removed"]');
  check('1.7 #78 Removed filter shows the sign with its place and Placed again', /Bloom Pediatrics/.test(await page.textContent('[data-l="spot15"]')) && await page.isVisible('[data-l="spot15"] button[data-a="place"]') && /Placed again/.test(await page.textContent('[data-l="spot15"] button[data-a="place"]')));
  await page.click('#anSignF [data-f="all"]');
  await page.click('[data-l="spot12"] button[data-a="results"]');
  await page.waitForFunction(() => /Sign 12 · Placed · Rebel Salon, Royal Oak MI/.test(document.querySelector('#anBoardC').textContent));
  check('1.7 #78 Results opens the sign board with its place line and the /play/ link', /mojialand|\/play\/\?c=spot12/.test(await page.textContent('#anBoardC')) && /\/play\/\?c=spot12/.test(await page.textContent('#anBoardC .anLinkbox')));
  await page.click('#anEditC');
  check('1.7 #78 Edit opens name, note and the counter sign switch', await page.isVisible('#anEditF') && (await page.inputValue('#anEName')) === 'Counter sign 12' && await page.isChecked('#anESign'));
  await page.fill('#anEName', 'Sign 12 salon'); await page.fill('#anENote', 'Take-home cards fit better');
  await page.click('#anEditF button[type="submit"]');
  await page.waitForFunction(() => /Sign 12 salon/.test(document.querySelector('#anBoardC h2').textContent));
  check('1.7 #78 Edit saves the name and note only', bodiesBy['campaigns.update'].name === 'Sign 12 salon' && bodiesBy['campaigns.update'].note === 'Take-home cards fit better' && !('kind' in bodiesBy['campaigns.update']));
  check('1.7 #78 phone: no sideways scroll on the sign board', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: path.join(SHOTS, 'admin-signs-board-phone.png'), fullPage: true });
  signMode = false;
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#anViews [data-v="live"]');
  await page.waitForTimeout(400);
  check('analytics: no sideways scroll at phone width', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: path.join(SHOTS, 'admin-analytics-phone.png'), fullPage: true });
  // 1.5 sticky bars on phones (Danny picked A): the main tabs and the time range pin to the top.
  await page.click('#anViews [data-v="history"]');
  await page.waitForTimeout(400);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(300);
  const sa = await page.evaluate(() => { const t = document.getElementById('tabs').getBoundingClientRect(); const r = document.getElementById('anRanges').getBoundingClientRect(); return { tabsTop: Math.round(t.top), tabsBottom: Math.round(t.bottom), rTop: Math.round(r.top), wide: document.documentElement.scrollWidth <= innerWidth + 1, demo: !!document.getElementById('stickyDemo') }; });
  check('1.5 sticky: at the bottom of History, the main tabs pin to the top and the time range sits right under them', sa.tabsTop >= 0 && sa.tabsTop <= 2 && Math.abs(sa.rTop - sa.tabsBottom) <= 2 && sa.wide && !sa.demo, JSON.stringify(sa));
  await page.click('#anRanges [data-r="30"]');
  await page.waitForTimeout(300);
  check('1.5 sticky: the pinned time range still switches the range', bodiesBy['analytics.history'].range === 30 && (await page.locator('#anRanges [data-r="30"][aria-pressed="true"]').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'admin-sticky.png') });
  await page.setViewportSize({ width: 1024, height: 900 });
  check('1.5 sticky: desktop width keeps the old layout (tabs not pinned)', await page.evaluate(() => getComputedStyle(document.getElementById('tabs')).position === 'static'));
  await page.click('[data-tab="services"]');
  await page.click('#outBtn');
  await page.waitForSelector('#vLogin:not([hidden])');
  check('admin: sign out returns to the sign-in screen', await page.isHidden('#vApp'));
  check('admin: no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 10. play normal load: splash, no foreign requests, no CSP errors
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/play/');
  await page.waitForTimeout(600);
  check('play normal load shows welcome screen', await page.isVisible('#splash'));
  check('welcome screen shows the 3D logo', (await page.getAttribute('#splash img.sp-word', 'src')) === '/logo/logo-3d-1000.webp' && await page.isVisible('#splash img.sp-word'));
  await page.screenshot({ path: path.join(SHOTS, 'welcome-3d-390.png') });
  check('Welcome screen switch is gone', (await page.locator('#replaySplash').count()) === 0);
  const order = await page.evaluate(() => [...document.querySelectorAll('#s-gate > *')].map((e) => e.id || e.className.split(' ')[0]));
  const ix = (k) => order.indexOf(k);
  check('Grown-ups order: pass rows, Home Screen, Settings, promise last (1.6 #76: no lock card)', ix('pwGuList') < ix('pwHS') && ix('pwHS') < ix('guSetBtn') && ix('guSetBtn') < ix('guSets') && ix('note') === order.length - 1 && ix('banner') === -1, order.join(','));
  check('play: zero third-party requests', page.reqs.every((u) => u.startsWith(base) || u.startsWith('data:')));
  check('play: no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 10a. new-player alert (Release 1.1 #23): one bare ping the first time the game starts on a new device
{
  const { ctx, page } = await newPage();
  const pings = [];
  await page.route('**/api/ping', (r) => { pings.push(JSON.parse(r.request().postData() || 'null')); r.fulfill({ status: 204 }); });
  await page.goto(base + '/play/');
  await page.waitForTimeout(300);
  const firsts = () => pings.filter((p) => p && p.e === 'first');
  check('alerts: a new device sends one first-start ping with nothing else in it', firsts().length === 1 && JSON.stringify(firsts()[0]) === '{"e":"first"}', JSON.stringify(pings));
  await page.reload(); await page.waitForTimeout(300);
  check('alerts: the same device never sends it again', firsts().length === 1);
  await ctx.close();
  const b = await newPage();
  const p2 = [];
  await b.page.route('**/api/ping', (r) => { p2.push(JSON.parse(r.request().postData() || 'null')); r.fulfill({ status: 204 }); });
  await b.page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); });
  await b.page.goto(base + '/play/'); await b.page.waitForTimeout(300);
  check('alerts: a device that played before the update is not counted as new', !p2.some((p) => p && p.e === 'first'));
  await b.ctx.close();
}

// 10b. play counts: QR label saved and counted once, game open and close pings carry no personal data
{
  const { ctx, page } = await newPage();
  const pings = [];
  await page.route('**/api/ping', (r) => { pings.push(JSON.parse(r.request().postData() || 'null')); r.fulfill({ status: 204 }); });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/?c=mi-troy-lib-sep');
  await page.waitForTimeout(300);
  const camp = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.camp') || 'null'));
  check('counts: QR label saved on the device with a time only', camp && camp.l === 'mi-troy-lib-sep' && Object.keys(camp).join() === 'l,t', JSON.stringify(camp));
  check('counts: label leaves the address bar', !/c=/.test(page.url()));
  check('counts: first QR open counted once', pings.filter((p) => p && p.e === 'camp').length === 1);
  await page.click('#splash');
  await page.click('[data-go="draw"]');
  await page.waitForSelector('#s-draw:not(.hidden)');
  await page.waitForTimeout(200);
  const open = pings.find((p) => p && p.e === 'open');
  check('counts: game open sends game, mode and the campaign once', open && open.g === 'draw' && open.m === 'web' && open.c === 'mi-troy-lib-sep' && open.cp === 1 && Object.keys(open).length === 5, JSON.stringify(open));
  await page.click('#s-draw [data-go="home"]');
  await page.waitForTimeout(200);
  const close = pings.find((p) => p && p.e === 'close');
  check('counts: leaving a game sends a play-length range, not a time', close && close.g === 'draw' && close.b === 0 && !('t' in close), JSON.stringify(close));
  await page.click('#s-home [data-go="match"]');
  await page.waitForTimeout(200);
  check('counts: later games do not credit the campaign again', pings.filter((p) => p && p.e === 'open').length === 2 && !pings.filter((p) => p && p.e === 'open')[1].c);
  check('counts: pings carry no device or pass data', !JSON.stringify(pings).match(/device|token|MOJI-|restore/i));
  // Release 1.3: Share Party and Feelings Faces count like the other games
  for (const g of ['share', 'feelings']) {
    await page.evaluate(() => { const b = document.querySelector('.screen:not(.hidden) [data-go="home"]'); if (b) b.click(); }); await page.waitForTimeout(200);
    await page.evaluate((id) => document.querySelector('#s-home [data-go="' + id + '"]').click(), g); await page.waitForTimeout(300);
    check('counts 1.3: opening ' + g + ' sends one open ping with the game id', pings.filter((p) => p && p.e === 'open' && p.g === g).length === 1);
  }
  await page.goto(base + '/play/?c=mi-troy-lib-sep');
  await page.waitForTimeout(200);
  check('counts: scanning the same card again counts nothing', pings.filter((p) => p && p.e === 'camp').length === 1);
  check('counts: no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  const pings = [];
  await page.route('**/api/ping', (r) => { pings.push(JSON.parse(r.request().postData() || 'null')); r.fulfill({ status: 204 }); });
  await page.goto(base + '/?c=oh-pumpkin-sep');
  await page.waitForTimeout(300);
  const camps = () => pings.filter((p) => p && p.e === 'camp');
  check('1.5 #64 counts: a website QR visit counts once, with source qr', JSON.stringify(pings.filter((p) => p && p.e === 'site')) === '[{"e":"site","s":"visit","r":"qr"}]', JSON.stringify(pings));
  pings.splice(0, pings.length, ...camps());
  check('counts: website QR link saves the label and counts the open', pings.length === 1 && pings[0].e === 'camp' && pings[0].c === 'oh-pumpkin-sep' && !/c=/.test(page.url()) && JSON.parse(await page.evaluate(() => localStorage.getItem('mojia.camp'))).l === 'oh-pumpkin-sep');
  await page.goto(base + '/?c=BAD LABEL<script>');
  await page.waitForTimeout(200);
  check('counts: a bad label counts nothing', camps().length === 1);
  check('1.5 #64 counts: the same tab never counts a second visit', !pings.some((p) => p && p.e === 'site'));
  check('counts: website no CSP violations', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// Release 1.5 #61: Add to Home Screen video for grown-ups (iPhone Safari only)
{
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  const IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  const spy = () => { window.__plays = []; const orig = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { if (this.tagName !== 'VIDEO') return orig.call(this); window.__plays.push({ id: this.id, muted: this.muted }); return Promise.resolve(); }; };
  const openGU = async (page) => {
    await page.click('#splash'); await page.waitForTimeout(400); await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)');
    { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
    await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(400);
  };
  {
    const { ctx, page } = await newPage({ userAgent: IPHONE });
    await page.addInitScript(spy);
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    check('1.5 #61 kid screens never show the video', await page.isHidden('#pwGuVid') && await page.evaluate(() => [...document.querySelectorAll('video')].every((v) => !!v.closest('#s-gate,#pwOvHS,#pwOvSign'))));
    await openGU(page);
    const first = await page.evaluate(() => window.__plays.slice());
    check('1.5 #61 first Grown-ups open on iPhone Safari plays the video once, muted', await page.isVisible('#pwGuVid') && await page.isHidden('#pwMini') && first.length === 1 && first[0].id === 'pwGuVid' && first[0].muted === true && await page.isHidden('#pwGuVidAgain'), JSON.stringify(first));
    check('1.5 #61 video loads only on play, from this site, with a poster', await page.evaluate(() => { const v = document.getElementById('pwGuVid'); return v.preload === 'none' && v.getAttribute('poster') === '/img/a2hs-iphone-poster.jpg' && v.querySelector('source').getAttribute('src') === '/img/a2hs-iphone.mp4'; }));
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    await openGU(page);
    check('1.5 #61 later opens show Watch again and do not play by themselves', (await page.evaluate(() => window.__plays.length)) === 0 && await page.isVisible('#pwGuVidAgain'));
    await page.click('#pwGuVidAgain');
    check('1.5 #61 Watch again plays from the start', (await page.evaluate(() => window.__plays.length)) === 1);
    await page.click('#pwHSbtn'); await page.waitForTimeout(200);
    check('1.5 #61 Show me how opens the steps with the video playing', await page.isVisible('#pwOvVid') && await page.isHidden('#pwMiniBig') && (await page.evaluate(() => window.__plays.at(-1).id)) === 'pwOvVid');
    check('1.5 #61 no CSP violations with the video', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage({ userAgent: IPAD, viewport: { width: 820, height: 1180 } });
    await page.addInitScript(spy);
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    await openGU(page);
    check('1.5 #61 iPad plays the iPad video (landscape, Share at the top) on the first Grown-ups open', await page.isVisible('#pwGuVid') && (await page.evaluate(() => document.querySelector('#pwGuVid source').getAttribute('src'))) === '/img/a2hs-ipad.mp4' && (await page.getAttribute('#pwGuVid', 'poster')) === '/img/a2hs-ipad-poster.jpg' && (await page.locator('#pwGuVidWrap.ipad').count()) === 1 && (await page.evaluate(() => window.__plays.length)) === 1);
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage({ userAgent: IPHONE });
    await page.addInitScript(spy);
    await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { get: () => true }); });
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    await openGU(page);
    check('1.5 #61 the Home Screen app never shows the video', await page.isHidden('#pwGuVid') && (await page.evaluate(() => window.__plays.length)) === 0);
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage({ userAgent: IPHONE });
    await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { get: () => true }); window.__said = []; const S = window.SpeechSynthesisUtterance; window.SpeechSynthesisUtterance = function (t) { window.__said.push(t); return new S(t); }; });
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    check('1.5 #24 Home sweet home waits for the welcome splash', (await page.locator('.hs-party').count()) === 0);
    await page.click('#splash'); await page.waitForTimeout(700);
    check('1.5 #24 the first Home Screen open shows Home sweet home with confetti and stays quiet (Danny, December 11: home has no voice)', await page.isVisible('.hs-party .badge') && /Home sweet home!/.test(await page.textContent('.hs-party')) && !page.reqs.some((u) => /\/audio\/core\//.test(u)) && !(await page.evaluate(() => window.__said.includes('Home sweet home!'))) && (await page.evaluate(() => localStorage.getItem('mojia.voice'))) !== 'true');
    await page.click('.hs-party'); await page.waitForTimeout(200);
    check('1.5 #24 a tap closes the badge', (await page.locator('.hs-party').count()) === 0);
    await page.goto(base + '/play/'); await page.waitForTimeout(600); await page.click('#splash'); await page.waitForTimeout(700);
    check('1.5 #24 Home sweet home shows once', (await page.locator('.hs-party').count()) === 0);
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage({ userAgent: IPHONE });
    await page.goto(base + '/play/'); await page.waitForTimeout(600); await page.click('#splash'); await page.waitForTimeout(700);
    check('1.5 #24 Safari (not the Home Screen app) never shows Home sweet home', (await page.locator('.hs-party').count()) === 0);
    await ctx.close();
  }
  // Release 1.5 #24: the unicorn walkthrough left the release (Danny, October 16: the Share sheet covers the steps). It must not show.
  {
    const { ctx, page } = await newPage({ userAgent: IPHONE });
    await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.coach', JSON.stringify({ g: 5, ms: 6 * 60000, day: '', n: 0 })); });
    await page.goto(base + '/play/'); await page.waitForTimeout(600); await page.click('#splash'); await page.waitForTimeout(2500);
    check('1.5 #24 no kid walkthrough after play in iPhone Safari', (await page.locator('.coach').count()) === 0 && !(await page.content()).includes('Tap the share button'));
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    const r = await page.goto(base + '/home-screen/'); await page.waitForTimeout(300);
    const html = await page.content();
    check('1.5 #61 /home-screen/ plays the video page with no script and no CSP errors', r.status() === 200 && (await page.locator('video source[src="/img/a2hs-iphone.mp4"]').count()) === 1 && (await page.locator('video source[src="/img/a2hs-ipad.mp4"]').count()) === 1 && !/<script/.test(html) && page.csp.length === 0 && page.errors.length === 0, page.csp.join(' | '));
    for (const f of ['a2hs-iphone.mp4', 'a2hs-ipad.mp4']) { const buf = fs.readFileSync(path.join(site, 'img', f)); check('1.5 #61 ' + f + ' is small and has no sound track', buf.length < 1600000 && !buf.includes(Buffer.from('soun')) && buf.includes(Buffer.from('vide'))); }
    await ctx.close();
  }
}

// Release 1.5 #64: website visit, Play free tap and pass page counts, once per tab
{
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false });
  const pings = [];
  await page.route('**/api/ping', (r) => { pings.push(r.request().postData()); r.fulfill({ status: 204 }); });
  await page.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE }));
  await page.route('**/.netlify/functions/create-checkout', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ clientSecret: 'cs_test_x_secret', publishableKey: 'pk_test_x' }) }));
  await page.goto(base + '/'); await page.waitForTimeout(300);
  check('1.5 #64 a home page visit with no referrer counts once as typed', JSON.stringify(pings) === '["{\\"e\\":\\"site\\",\\"s\\":\\"visit\\",\\"r\\":\\"typed\\"}"]', JSON.stringify(pings));
  await page.click('[data-play]'); await page.waitForTimeout(200);
  await page.keyboard.press('Escape').catch(() => {}); await page.click('#closePlayer').catch(() => {});
  await page.click('[data-play]').catch(() => {}); await page.waitForTimeout(200);
  check('1.5 #64 Play free counts once per tab', pings.filter((x) => x === '{"e":"site","s":"play"}').length === 1, JSON.stringify(pings));
  await page.goto(base + '/pass/?plan=pass'); await page.waitForSelector('#checkout >> text=Apple Pay');
  await page.reload(); await page.waitForSelector('#checkout >> text=Apple Pay');
  check('1.5 #64 the pass page counts once per tab, with no plan, code or device', pings.filter((x) => x === '{"e":"site","s":"pass"}').length === 1 && pings.filter((x) => /"e":"site"/.test(x)).every((x) => !/plan|code|device|id/.test(x)), JSON.stringify(pings));
  check('1.5 #64 no CSP violations on the website or pass page', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  const p2 = await ctx.newPage(); const pings2 = [];
  await p2.route('**/api/ping', (r) => { pings2.push(r.request().postData()); r.fulfill({ status: 204 }); });
  await p2.goto(base + '/', { referer: 'https://www.google.com/search?q=kids+emoji+games' }); await p2.waitForTimeout(300);
  check('1.5 #64 a visit from Google counts as google, never the search words', pings2.length === 1 && /"r":"google"/.test(pings2[0]) && !/kids|search/.test(pings2[0]), JSON.stringify(pings2));
  await ctx.close();
}

// 11. Emoji Draw: tools, marks, Undo, picture-only Clear check, color a friend, fridge, Save to Photos behind the gate
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  await page.click('#splash');
  check('draw: home has a Draw tile', await page.isVisible('#s-home [data-go="draw"]'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-home-390.png') });
  await page.click('[data-go="draw"]');
  await page.waitForSelector('#s-draw:not(.hidden)');
  await page.waitForTimeout(300);
  check('draw: Draw opens straight to a blank canvas, no page picker', await page.isHidden('#dfriend'));
  check('draw: coloring book button pulses on the first visit', /\bbookpulse\b/.test(await page.getAttribute('#dbook', 'class')) && (await page.evaluate(() => getComputedStyle(document.querySelector('#dbook')).animationName)) === 'dbookhint');
  check('draw: book button shows a unicorn page, no words', (await page.locator('#dbook .dbthumb svg path').count()) > 3 && ((await page.textContent('#dbook')).replace(/[\s🖍️️]/gu, '')) === '');
  await page.screenshot({ path: path.join(SHOTS, 'draw-open-390.png') });
  const ink = () => page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; });
  const line = () => page.evaluate(() => { const c = document.querySelector('#dline'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; });
  const box = await page.locator('#dmain').boundingBox();
  const setSize = async (t) => { await tools(); const s = await page.locator('#dslider').boundingBox(); await page.mouse.click(s.x + 14 + t * (s.width - 28), s.y + s.height / 2); };
  const prevInk = () => page.evaluate(() => { const c = document.querySelector('#dprev'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0, h = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) { n++; h = (h * 31 + d[i - 3] + d[i - 2] * 3 + d[i - 1] * 7) >>> 0; } return { n, h }; });
  // Release 1.2 #30: the tools panel slides over the canvas. Pick tools with the panel open; draw with it hidden.
  const isFull = () => page.evaluate(() => document.querySelector('#s-draw').classList.contains('dfull'));
  const tools = async () => { if (await isFull()) { await page.click('#dtab'); await page.waitForTimeout(380); } };
  const hideTools = async () => { if (!(await isFull())) { await page.click('#dhide'); await page.waitForTimeout(380); } };
  const stroke = async (x0, y0, x1, y1, steps = 12) => { await hideTools(); await page.mouse.move(box.x + x0, box.y + y0); await page.mouse.down(); for (let i = 1; i <= steps; i++) await page.mouse.move(box.x + x0 + (x1 - x0) * i / steps, box.y + y0 + (y1 - y0) * i / steps); await page.mouse.up(); };
  check('draw: thirteen tools (eraser included), one size slider with a preview card, twelve colors with your own color last', (await page.locator('#dtools .dtool').count()) === 13 && (await page.locator('#dslider[role=slider]').count()) === 1 && (await page.locator('#dprev').count()) === 1 && (await page.locator('#dswatches .dsw').count()) === 12 && (await page.locator('#dswatches .dsw:last-child#dcustom input[type=color]').count()) === 1);
  const small = await page.evaluate(() => [...document.querySelectorAll('#s-draw button')].filter((b) => b.offsetParent && (b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 44)).map((b) => b.id || b.className || b.getAttribute('aria-label')));
  check('draw: every visible button is at least 44 px', small.length === 0, small.join(','));
  const pal = await page.evaluate(() => [...document.querySelectorAll('#dswatches .dsw:not(.dswc) i')].map((b) => getComputedStyle(b).backgroundColor));
  check('draw: palette is the brand colors plus red, orange, brown, and peach', pal.join('|') === 'rgb(113, 56, 209)|rgb(255, 95, 162)|rgb(244, 86, 92)|rgb(255, 138, 61)|rgb(255, 200, 61)|rgb(114, 214, 154)|rgb(77, 188, 236)|rgb(167, 102, 63)|rgb(255, 203, 164)|rgb(48, 37, 74)|rgb(255, 255, 255)', pal.join('|'));
  check('draw: colors sit in two rows of 6', await page.evaluate(() => { const t = [...document.querySelectorAll('#dswatches .dsw')].map((b) => Math.round(b.getBoundingClientRect().top)); return new Set(t).size === 2 && t.filter((y) => y === t[0]).length === 6; }));
  await page.evaluate(() => { const i = document.querySelector('#dcustomIn'); i.value = '#12a4b6'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  check('draw: your own color becomes the drawing color and stays on the device', await page.evaluate(() => document.querySelector('#dcustom').classList.contains('on') && document.querySelector('#dcustom').classList.contains('set') && localStorage.getItem('mojia.drawCustom') === '"#12a4b6"'));
  await tools(); await page.click('#dswatches .dsw:nth-child(1)');
  check('draw: canvas starts empty', (await ink()) === 0);
  await stroke(40, 60, 250, 90);
  const a1 = await ink();
  check('draw: crayon leaves a mark', a1 > 500, String(a1));
  await tools(); await page.click('#dtools [data-tool="marker"]'); await tools(); await page.click('#dswatches .dsw:nth-child(2)'); await stroke(40, 130, 250, 150);
  const a2 = await ink();
  check('draw: marker adds a mark', a2 > a1, a2 + ' > ' + a1);
  await tools(); await page.click('#dtools [data-tool="paint"]'); await stroke(40, 200, 250, 220);
  const a3 = await ink();
  check('draw: paint brush adds a wide mark', a3 - a2 > 4000, String(a3 - a2));
  await tools(); await page.click('#dtools [data-tool="trail"]');
  check('draw: emoji tools swap colors for the emoji tray', await page.isVisible('#dtray') && await page.isHidden('#dswatches'));
  await stroke(40, 280, 300, 290, 20);
  const a4 = await ink();
  check('draw: emoji brush leaves a trail', a4 > a3, String(a4 - a3));
  await tools(); await page.click('#dtools [data-tool="stamp"]'); await tools(); await page.click('#dtray .tile:nth-child(2)');
  await page.mouse.click(box.x + 200, box.y + 360);
  const a5 = await ink();
  check('draw: stamp drops one emoji', a5 > a4, String(a5 - a4));
  check('draw: stamp tool shows the picked emoji', (await page.textContent('#dtools [data-tool="stamp"]')).includes('❤️'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-marks-390.png') });
  await page.click('#dundo');
  check('draw: Undo removes the last mark', (await ink()) === a4, String(await ink()));
  await page.click('#dredo');
  check('draw: Redo puts the mark back', (await ink()) === a5, String(await ink()));
  await page.click('#dundo');
  await tools(); await page.evaluate(() => { document.querySelector('#dtools').scrollLeft = 0; });
  const tlay = await page.evaluate(() => { const t = document.querySelector('#dtools'), tb = t.getBoundingClientRect(); return { ox: getComputedStyle(t).overflowX, tb: [tb.left, tb.right], k: [...t.children].map((b) => { const x = b.getBoundingClientRect(); return [Math.round(x.left), Math.round(x.right), Math.round(x.top)]; }) }; });
  check('draw: undo and redo sit in the top bar; phone tools sit in one sideways row with the next tool peeking', await page.evaluate(() => { const u = document.querySelector('#dundo').getBoundingClientRect(), r = document.querySelector('#dredo').getBoundingClientRect(), t = document.querySelector('#dtools'), tb = t.getBoundingClientRect(), k = [...t.children].map((b) => b.getBoundingClientRect()); return document.querySelector('#s-draw .bar').contains(document.querySelector('#dundo')) && Math.abs(u.top - r.top) < 2 && getComputedStyle(t).overflowX === 'auto' && Math.max(...k.map((x) => x.top)) - Math.min(...k.map((x) => x.top)) < 4 && k.filter((x) => x.right <= tb.right).length >= 5 && k.some((x) => x.left < tb.right && x.right > tb.right); }), JSON.stringify(tlay));
  check('#30 draw: the tools panel sits over the top of the canvas, the canvas runs from the top bar to the help row', await page.evaluate(() => { const st = document.querySelector('#dstage').getBoundingClientRect(), p = document.querySelector('#dpanel').getBoundingClientRect(), bar = document.querySelector('#s-draw .bar').getBoundingClientRect(), help = document.querySelector('#s-draw .helprow').getBoundingClientRect(); return p.top >= st.top && p.top < st.top + 20 && p.bottom < st.bottom && st.top - bar.bottom < 16 && help.top - st.bottom < 16; }));
  // Clear check: keep, time out, then clear, then Undo restores
  await page.click('#dclear'); await page.waitForTimeout(350);
  check('draw: Clear opens the picture check with a snapshot', await page.isVisible('#dconfirm') && /^data:image\/jpeg/.test(await page.getAttribute('#dcimg', 'src')));
  check('draw: Clear check has no words to read', ((await page.textContent('#dconfirm')).replace(/[\s🗑️↩️️]/gu, '')) === '', await page.textContent('#dconfirm'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-clear-check-390.png') });
  await page.click('#dcno');
  check('draw: green arrow keeps the drawing', await page.isHidden('#dconfirm') && (await ink()) === a4);
  await page.click('#dclear'); await page.waitForTimeout(5400);
  check('draw: the check closes after 5 seconds and keeps the drawing', await page.isHidden('#dconfirm') && (await ink()) === a4);
  await page.click('#dclear'); await page.click('#dcyes'); await page.waitForTimeout(800);
  check('draw: red trash clears', (await ink()) === 0);
  check('draw: after Clear the canvas stays open, no page picker', await page.isHidden('#dfriend'));
  await page.click('#dundo');
  check('draw: Undo brings back a cleared drawing', (await ink()) === a4, String(await ink()));
  await page.click('#dclear'); await page.click('#dcyes'); await page.waitForTimeout(800);
  await page.click('#dclear');
  check('draw: Clear on an empty page does nothing', await page.isHidden('#dconfirm'));
  // round 2 tools: pen, sizes, rainbow, glitter, eraser
  await tools(); await page.click('#dtools [data-tool="pen"]'); await tools(); await page.click('#dswatches .dsw:nth-child(6)');
  await stroke(40, 60, 300, 60);
  const pen1 = await ink();
  check('draw: pen draws a thin line', pen1 > 200 && pen1 < 6000, String(pen1));
  const pv0 = await prevInk();
  await setSize(1); // big
  const pv1 = await prevInk();
  check('draw: dragging the slider to the end picks the biggest size', (await page.getAttribute('#dslider', 'aria-valuenow')) === '100');
  check('draw: preview card draws a sample, thicker when the size goes up', pv0.n > 50 && pv1.n > pv0.n, pv0.n + ' -> ' + pv1.n);
  await stroke(40, 110, 300, 110);
  const pen2 = await ink();
  check('draw: big pen draws wider than medium', pen2 - pen1 > pen1 * 1.2, pen1 + ' then +' + (pen2 - pen1));
  await setSize(0); // small
  check('draw: slider left end picks the smallest size', (await page.getAttribute('#dslider', 'aria-valuenow')) === '0');
  await tools(); await page.click('#dtools [data-tool="rainbow"]'); await stroke(40, 170, 300, 170);
  const rb = await page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; const hues = new Set(); for (let i = 0; i < d.length; i += 4 * 7) if (d[i + 3] > 200) hues.add(Math.round(d[i] / 64) + ',' + Math.round(d[i + 1] / 64) + ',' + Math.round(d[i + 2] / 64)); return hues.size; });
  check('draw: rainbow brush lays down many colors', rb >= 6, String(rb));
  const onPal = await page.evaluate(() => { const P = [[244, 86, 92], [255, 138, 61], [255, 200, 61], [114, 214, 154], [77, 188, 236], [113, 56, 209], [255, 95, 162]]; const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let near = 0, all = 0; for (let i = 0; i < d.length; i += 4 * 5) { if (d[i + 3] < 250) continue; all++; if (P.some((p) => Math.abs(p[0] - d[i]) + Math.abs(p[1] - d[i + 1]) + Math.abs(p[2] - d[i + 2]) < 40)) near++; } return all ? near / all : 0; });
  check('draw: rainbow brush walks through the palette colors', onPal > 0.25, onPal.toFixed(2));
  const s0 = await ink();
  await tools(); await page.click('#dtools [data-tool="sprinkles"]'); await stroke(40, 250, 300, 250);
  const sp = await page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, Math.round(236 * 2), c.width, 56).data; const hues = new Set(); for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 220) hues.add(Math.round(d[i] / 64) + ',' + Math.round(d[i + 1] / 64) + ',' + Math.round(d[i + 2] / 64)); return hues.size; });
  check('draw: sprinkles brush tosses many colored bits', (await ink()) > s0 && sp >= 5, String(sp));
  await page.screenshot({ path: path.join(SHOTS, 'draw-sprinkles-390.png') });
  const g0 = await ink();
  await setSize(.5); const pr = await prevInk(); await tools(); await page.click('#dtools [data-tool="glitter"]'); const pg = await prevInk();
  check('draw: preview card changes when the tool changes', pg.n > 20 && pg.h !== pr.h);
  await page.focus('#dslider'); await page.keyboard.press('ArrowRight');
  check('draw: arrow keys move the slider', (await page.getAttribute('#dslider', 'aria-valuenow')) === '60'); await stroke(40, 240, 300, 240);
  check('draw: glitter adds sparkles', (await ink()) > g0, String((await ink()) - g0));
  // ice cream: waffle cone then a scoop on top
  const w0 = await ink();
  await tools(); await page.click('#dtools [data-tool="rainbow"]');
  const offR = await page.evaluate(() => { const e = document.querySelector('#dswatches'); return e.classList.contains('off') && parseFloat(getComputedStyle(e.querySelector('.dsw i')).opacity) < .5; });
  await tools(); await page.click('#dtools [data-tool="eraser"]'); const offE = await page.evaluate(() => document.querySelector('#dswatches').classList.contains('off'));
  await tools(); await page.click('#dtools [data-tool="waffle"]'); const onW = await page.evaluate(() => !document.querySelector('#dswatches').classList.contains('off'));
  check('draw: colors gray out for rainbow and eraser, and stay bright for the waffle cone', offR && offE && onW, JSON.stringify({ offR, offE, onW }));
  await tools(); await page.click('#dswatches .dsw:nth-child(7)'); await stroke(150, 330, 190, 400, 10);
  const waf = await page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let fill = 0, dark = 0; for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 200) continue; const r = d[i], g = d[i + 1], b = d[i + 2]; if (r > 65 && r < 90 && g > 178 && g < 198 && b > 226) fill++; else if (r < 80 && g > 125 && g < 160 && b > 165 && b < 205) dark++; } return { fill, dark }; });
  check('draw: waffle cone draws in the picked color (blue) with a darker crosshatch', (await ink()) > w0 && waf.fill > 300 && waf.dark > 50 && (await page.evaluate(() => document.querySelector('#dtools .dtool.on').dataset.tool)) === 'waffle', JSON.stringify(waf));
  const i0 = await ink();
  await tools(); await page.click('#dtools [data-tool="scoop"]'); await tools(); await page.click('#dswatches .dsw:nth-child(2)'); await stroke(140, 320, 200, 320, 8);
  check('draw: ice cream scoop adds a round scoop', (await ink()) - i0 > 1500, String((await ink()) - i0));
  check('draw: scoop and waffle tools show a picture, no words', ((await page.textContent('#dtools [data-tool="scoop"]')) + (await page.textContent('#dtools [data-tool="waffle"]'))).replace(/[\s🍦🧇️]/gu, '') === '');
  await page.screenshot({ path: path.join(SHOTS, 'draw-icecream-390.png') });
  await tools(); await page.click('#dtools [data-tool="crayon"]'); await tools(); await page.click('#dswatches .dsw:nth-child(1)'); await stroke(40, 320, 300, 320);
  const holes = await page.evaluate(() => { const c = document.querySelector('#dmain'); const k = c.getContext('2d'); const y = Math.round((320 - 8) * 2); const d = k.getImageData(100, y, 400, 6).data; let empty = 0, full = 0; for (let i = 3; i < d.length; i += 4) { if (d[i] < 20) empty++; else full++; } return { empty, full }; });
  check('draw: crayon edge shows paper grain gaps', holes.empty > 150 && holes.full > 150, JSON.stringify(holes));
  await tools(); await page.click('#dtools [data-tool="paint"]'); await stroke(20, 320, 360, 320, 40);
  await page.screenshot({ path: path.join(SHOTS, 'draw-tools2-390.png') });
  const e0 = await ink();
  await tools();
  check('#19 draw: the eraser is a full-size tile in the tool panel, next to the crayon; no eraser in the top bar', (await page.locator('#derase').count()) === 0 && (await page.locator('#dtools .dtool:nth-child(2)[data-tool="eraser"] svg').count()) === 1 && await page.evaluate(() => { const e = document.querySelector('#dtools [data-tool="eraser"]').getBoundingClientRect(), c = document.querySelector('#dtools [data-tool="crayon"]').getBoundingClientRect(); return Math.abs(e.width - c.width) < 2 && Math.abs(e.height - c.height) < 2 && Math.abs(e.top - c.top) < 4; }) && (await page.locator('#s-draw .bar #dundo').count()) === 1 && (await page.locator('#s-draw .bar #dredo').count()) === 1);
  await page.click('#dtools [data-tool="eraser"]');
  check('#19 draw: picked eraser tile lights up like the other tools', /\bon\b/.test(await page.getAttribute('#dtools [data-tool="eraser"]', 'class')) && (await page.locator('#dtools .dtool.on').count()) === 1);
  await stroke(20, 60, 360, 400, 30);
  const e1 = await ink();
  check('draw: eraser removes ink', e1 < e0, e0 + ' -> ' + e1);
  await page.click('#dundo');
  check('draw: Undo brings back erased ink', (await ink()) === e0, String(await ink()));
  // wet sponge smears the paint: pulls color into blank paper, keeps a record for undo and redo
  const sig = () => page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7 + d[i + 3] * 11) >>> 0; return h; });
  const below = () => page.evaluate(() => { const c = document.querySelector('#dmain'), k = c.width / c.getBoundingClientRect().width; const d = c.getContext('2d').getImageData(Math.round(150 * k), Math.round(350 * k), Math.round(100 * k), Math.round(40 * k)).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 20) n++; return n; });
  const sp0 = await sig(), b0 = await below();
  await tools(); await page.click('#dtools [data-tool="sponge"]');
  check('draw: picking the sponge turns the eraser off', !/\bon\b/.test(await page.getAttribute('#dtools [data-tool="eraser"]', 'class')) && /\bon\b/.test(await page.getAttribute('#dtools [data-tool="sponge"]', 'class')));
  await stroke(200, 300, 200, 390, 20);
  const sp1 = await sig(), b1 = await below();
  check('draw: sponge smears paint onto blank paper below the stroke', sp1 !== sp0 && b1 > b0 + 200, b0 + ' -> ' + b1);
  await page.click('#dundo');
  check('draw: Undo removes the smear', (await sig()) === sp0);
  await page.click('#dredo');
  check('draw: Redo puts back the same smear', (await sig()) === sp1);
  await page.screenshot({ path: path.join(SHOTS, 'draw-sponge-390.png') });
  await page.click('#dclear'); await page.waitForTimeout(350); await page.click('#dcyes'); await page.waitForTimeout(800);
  await tools(); await page.click('#dtools [data-tool="crayon"]');
  // color a friend
  await page.click('#dbook');
  check('draw: opening the book stops the pulse for good', !/\bbookpulse\b/.test(await page.getAttribute('#dbook', 'class')) && (await page.evaluate(() => localStorage.getItem('mojia.bookHint'))) === '3');
  check('draw: coloring book shows 36 pages and a blank page', (await page.locator('#dpages .dpage').count()) === 37 && (await page.locator('#dpages .dpage svg').count()) === 36);
  await page.screenshot({ path: path.join(SHOTS, 'draw-friends-390.png') });
  const pgNames = await page.evaluate(() => [...document.querySelectorAll('#dpages .dpage')].map((b) => b.getAttribute('aria-label')));
  check('draw: book starts with the blank page and the unicorn, and has the new treat, sparkle, and animal pages', pgNames[0] === 'Blank page' && pgNames[1] === 'unicorn' && ['ice cream cone', 'cupcake', 'crown', 'rainbow', 'donut', 'kitty', 'sundae', 'castle', 'magic wand', 'diamond', 'dinosaur', 'mermaid tail'].every((n) => pgNames.includes(n)) && new Set(pgNames).size === 37, pgNames.join(','));
  await page.click('#dpages .dpage[aria-label="ice cream cone"]');
  check('draw: ice cream cone outline appears', (await line()) > 1000);
  await page.click('#dbook');
  await page.click('#dpages .dpage[aria-label="smiley"]');
  check('draw: smiley outline appears, crayon selected', (await line()) > 1000 && /on/.test(await page.getAttribute('#dtools [data-tool="crayon"]', 'class')));
  await tools(); await page.click('#dtools [data-tool="paint"]');
  for (let y = 40; y < box.height - 30; y += 18) await stroke(20, y, box.width - 20, y, 8);
  await page.waitForTimeout(200);
  check('draw: coloring the friend sets off the cheer', (await page.getAttribute('#dstage', 'data-cheered')) === 'smiley');
  await page.screenshot({ path: path.join(SHOTS, 'draw-friend-done-390.png') });
  await page.click('#dbook');
  check('draw: finished page gets a gold star in the book', (await page.locator('#dpages .dpage[aria-label="smiley"] .gold').count()) === 1);
  await page.click('#dfriend [data-dclose]');
  // fridge scene (Release 1.1 #20, #25, #31)
  const idb = () => new Promise((res) => { const r = indexedDB.open('mojia', 1); r.onupgradeneeded = () => r.result.createObjectStore('drawings', { keyPath: 'id' }); r.onsuccess = () => { const q = r.result.transaction('drawings').objectStore('drawings').getAll(); q.onsuccess = () => { res(q.result); r.result.close(); }; }; });
  const cv0 = await page.evaluate(() => { const r = document.querySelector('#dmain').getBoundingClientRect(); return r.width + 'x' + r.height; });
  await page.click('#dfridgeBtn');
  check('draw: fridge scene with 9 empty spots, first spot glows', await page.isVisible('#dfridge .fridge') && (await page.locator('#dfslots .fslot.empty').count()) === 9 && (await page.locator('#dfslots .fslot.glow').count()) === 1);
  check('draw: fridge opens full screen on a phone', await page.evaluate(() => { const r = document.querySelector('#dfridge').getBoundingClientRect(); return r.width >= 389 && r.height >= innerHeight - 1 && r.top <= 0; }));
  check('draw: fridge row sits 20 px lower, clear of the iPhone status bar', await page.evaluate(() => document.querySelector('#dfkids .fkid .fmini').getBoundingClientRect().top >= 40));
  check('draw: the selected fridge is a small fridge wearing the pencil; no separate pencil button', (await page.locator('#dfkids .fkid.on .fmini #dfeditBtn').count()) === 1 && (await page.locator('#dfkids .fkid.edit').count()) === 0);
  check('draw: fridge shows its friend and a trash can', (await page.locator('#dfkids .fkid.on .fk').count()) === 1 && (await page.textContent('#dfown')) === '🦄' && await page.isVisible('#dftrash'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-empty-390.png') });
  await page.click('#dfslots .fslot.glow'); await page.waitForTimeout(800);
  const fr = await page.evaluate(idb);
  check('draw: tapping a spot hangs the drawing there (IndexedDB, this device only)', fr.length === 1 && fr[0].slot === 0 && fr[0].f === 'f1' && /^data:image\/jpeg;base64,/.test(fr[0].src) && fr[0].src.length < 600000 && (await page.evaluate(() => localStorage.getItem('mojia.fridge'))) === null, String(fr[0] && fr[0].src.length));
  check('draw: a coloring page drawing saves the page and the coloring layer (#31)', fr[0].page === 'smiley' && /^data:image\/png;base64,/.test(fr[0].layer || '') && fr[0].rel && fr[0].rel.w > 1);
  check('draw: fresh page after hanging the drawing', (await ink()) === 0 && (await line()) === 0 && (await page.locator('#dfslots .fslot.full').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-390.png') });
  await page.click('#dfslots .fslot.empty'); await page.waitForTimeout(200);
  check('draw: empty page does not go on the fridge', (await page.evaluate(idb)).length === 1);
  await page.click('#dfslots .fslot.full'); await page.waitForTimeout(300);
  check('draw: tapping a fridge drawing shows it big with draw more and trash', await page.isVisible('#dfview') && await page.isVisible('#dfvdraw') && await page.isVisible('#dfvtrash'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-view-390.png') });
  await page.click('#dfvdraw'); await page.waitForTimeout(400);
  check('draw: draw more opens a copy: coloring back, page lines live again (#31)', await page.isHidden('#dfridge') && (await ink()) > 50000 && (await line()) > 1000);
  const cv1 = await page.evaluate(() => { const r = document.querySelector('#dmain').getBoundingClientRect(); return r.width + 'x' + r.height; });
  check('draw: the canvas never resizes for the fridge', cv0 === cv1, cv0 + ' vs ' + cv1);
  await page.click('#dundo'); await page.waitForTimeout(100); await page.click('#dundo'); await page.waitForTimeout(100);
  await page.click('#dbook'); await page.click('#dpages .dpage.blank'); await page.waitForTimeout(100);
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= 390 && document.querySelector('#s-draw .helprow').getBoundingClientRect().height < 60);
  check('draw: fits 390 wide, help row on one line', fits);
  const swOk = await page.evaluate(() => { const r = document.querySelector('#dswatches').getBoundingClientRect(); return [...document.querySelectorAll('#dswatches .dsw')].every((b) => { const q = b.getBoundingClientRect(); return q.left >= r.left && q.right <= r.right; }); });
  check('draw: every color shows without scrolling at 390', swOk);
  await tools();
  const cBefore = await page.evaluate(() => { const r = document.querySelector('#dmain').getBoundingClientRect(); return [r.width, r.height, document.querySelector('#dmain').width]; });
  await page.click('#dhide'); await page.waitForTimeout(400);
  const cAfter = await page.evaluate(() => { const r = document.querySelector('#dmain').getBoundingClientRect(); return [r.width, r.height, document.querySelector('#dmain').width]; });
  check('#30 draw: hiding the tools never resizes the canvas', JSON.stringify(cBefore) === JSON.stringify(cAfter) && await isFull() && (await page.getAttribute('#dtab', 'aria-label')) === 'Show tools', JSON.stringify([cBefore, cAfter]));
  check('draw: hidden tools leave a big purple tab showing the current tool', await page.evaluate(() => { const t = document.querySelector('#dtab'), r = t.getBoundingClientRect(); return r.width >= 64 && r.height >= 56 && getComputedStyle(t).backgroundColor === 'rgb(113, 56, 209)' && document.querySelector('#dtabtool').innerHTML.length > 10; }));
  await page.screenshot({ path: path.join(SHOTS, 'draw-tools-hidden-390.png') });
  await page.click('#dtab'); await page.waitForTimeout(400);
  check('draw: the tab brings the tools back', !(await isFull()) && await page.isVisible('#dtools') && await page.isHidden('#dtab'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-tools-open-390.png') });
  check('draw: kid screen has no links; the only inputs are the color picker and the fridge name box', (await page.locator('#s-draw a').count()) === 0 && (await page.locator('#s-draw input:not([type=color]):not(#dfname)').count()) === 0);
  // Save to Photos behind the number gate
  await page.click('#s-draw [data-go="home"]');
  await page.click('#lockBtn');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  const ans = await page.getAttribute('#pwChoices', 'data-a');
  await page.click('#pwChoices .pw-choice[data-n="' + ans + '"]');
  await page.waitForSelector('#s-gate:not(.hidden)');
  await page.click('.pw-gurow[data-a="photos"]'); await page.waitForTimeout(400);
  check('draw: Grown-ups Save to Photos lists fridge drawings', await page.isVisible('#pwOvPhotos') && (await page.locator('#pwPhGrid img').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'draw-photos-390.png') });
  check('draw: Save to Photos has no delete button', (await page.locator('#pwPhGrid .rm').count()) === 0 && (await page.evaluate(idb)).length === 1);
  // Release 1.2 #30: a coloring page drawing saves with or without its lines (the grown-up picks)
  await page.evaluate(() => { window.__shared = []; navigator.canShare = () => true; navigator.share = (d) => { window.__shared.push(d.files[0].name); return Promise.resolve(); }; });
  check('#30 Save to Photos: a coloring page offers With lines and Without lines', (await page.locator('#pwPhGrid .pw-lines button').count()) === 2);
  await page.click('#pwPhGrid .pw-lines [data-l="0"]'); await page.waitForTimeout(400);
  await page.click('#pwPhGrid .pw-lines [data-l="1"]'); await page.waitForTimeout(200);
  const shared = await page.evaluate(() => window.__shared);
  check('#30 Save to Photos: Without lines saves the coloring only, With lines saves the fridge picture', shared.length === 2 && /-nolines\.jpg$/.test(shared[0]) && !/nolines/.test(shared[1]), JSON.stringify(shared));
  check('draw: zero third-party requests', page.reqs.every((u) => u.startsWith(base) || u.startsWith('data:')));
  check('draw: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}


// 11b. Emoji Draw fridges (Release 1.1 #20): old drawings move over, nothing drops out on its own, trash can with a check, a fridge per kid
{
  const { ctx, page } = await newPage();
  const idb = () => new Promise((res) => { const r = indexedDB.open('mojia', 1); r.onupgradeneeded = () => r.result.createObjectStore('drawings', { keyPath: 'id' }); r.onsuccess = () => { const q = r.result.transaction('drawings').objectStore('drawings').getAll(); q.onsuccess = () => { res(q.result); r.result.close(); }; }; });
  await page.addInitScript(() => { if (sessionStorage.getItem('seeded')) return; sessionStorage.setItem('seeded', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true');
    const c = document.createElement('canvas'); c.width = 30; c.height = 40; const src = c.toDataURL('image/png');
    localStorage.setItem('mojia.fridge', JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ id: 'd' + i, src, t: 1000 + i, slot: i })))); });
  await page.goto(base + '/play/');
  await page.click('#splash');
  await page.click('[data-go="draw"]');
  await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(500);
  let all = await page.evaluate(idb);
  check('fridges: the old fridge moves into the first fridge, spots kept', all.length === 9 && all.every((x) => x.f === 'f1') && all.map((x) => x.slot).sort().join('') === '012345678' && (await page.evaluate(() => localStorage.getItem('mojia.fridge'))) === null);
  const box = await page.locator('#dmain').boundingBox();
  const scribble = async () => { if (!(await page.evaluate(() => document.querySelector('#s-draw').classList.contains('dfull')))) { await page.click('#dhide'); await page.waitForTimeout(380); } await page.mouse.move(box.x + 40, box.y + 60); await page.mouse.down(); await page.mouse.move(box.x + 200, box.y + 90, { steps: 10 }); await page.mouse.up(); };
  await scribble();
  await page.click('#dfridgeBtn'); await page.waitForTimeout(300);
  check('fridges: a full door moves nothing; the basket glows', (await page.locator('#dfslots .fslot.full').count()) === 9 && (await page.locator('#dfslots .fslot.empty').count()) === 0 && await page.isVisible('#dbasket.glow') && (await page.evaluate(idb)).every((x) => x.slot >= 0));
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-full-390.png') });
  await page.click('#dbasket'); await page.waitForTimeout(600);
  all = await page.evaluate(idb);
  check('fridges: tapping the glowing basket puts the drawing in the basket', all.length === 10 && all.filter((x) => x.slot < 0).length === 1 && await page.isVisible('#dfbasketview') && (await page.locator('#dfgrid img').count()) === 1);
  await page.click('#dfback');
  check('fridges: back from the basket shows the fridge', await page.isVisible('#dfridge .fridge') && (await page.textContent('#dbasket b')) === '1');
  // trash: keep, then throw away
  await page.click('#dfslots .fslot.full >> nth=0'); await page.click('#dfvtrash'); await page.waitForTimeout(200);
  check('fridges: trash shows the red and green check', await page.isVisible('#dftconfirm') && await page.isVisible('#dftyes') && await page.isVisible('#dftno'));
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-trash-390.png') });
  await page.click('#dftno'); await page.waitForTimeout(200);
  check('fridges: green keeps the drawing', await page.isHidden('#dftconfirm') && (await page.evaluate(idb)).length === 10);
  await page.click('#dfslots .fslot.full >> nth=0'); await page.click('#dfvtrash'); await page.waitForTimeout(150); await page.click('#dftyes'); await page.waitForTimeout(700);
  check('fridges: red trash throws it away', (await page.evaluate(idb)).length === 9 && (await page.locator('#dfslots .fslot.full').count()) === 8);
  // drag to the trash, then wait: the check keeps it after 5 seconds
  const s1 = await page.locator('#dfslots .fslot.full >> nth=0').boundingBox(), tb = await page.locator('#dftrash').boundingBox();
  await page.mouse.move(s1.x + s1.width / 2, s1.y + s1.height / 2); await page.mouse.down(); await page.mouse.move(s1.x + 40, s1.y + 60, { steps: 4 }); await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 8 });
  check('fridges: dragging lifts the drawing and the trash can lights up', (await page.locator('.fghost').count()) === 1 && await page.isVisible('#dftrash.hot'));
  await page.mouse.up(); await page.waitForTimeout(200);
  check('fridges: dropping on the trash can asks first', await page.isVisible('#dftconfirm') && (await page.locator('.fghost').count()) === 0);
  await page.waitForTimeout(5300);
  check('fridges: 5 seconds keeps the drawing', await page.isHidden('#dftconfirm') && (await page.evaluate(idb)).length === 9);
  // a fridge per kid
  await page.click('#dfadd'); await page.waitForTimeout(200);
  check('fridges: + adds a fridge and opens its friend, color, and name', await page.isVisible('#dfedit') && (await page.locator('#dfkids .fkid:not(.add):not(.edit)').count()) === 2 && (await page.locator('#dfefriends button').count()) === 10);
  await page.fill('#dfname', "Ava's fridge"); await page.click('#dfefriends button[aria-label="dino"]'); await page.click('#dfecolors button >> nth=2');
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridge-edit-390.png') });
  await page.click('#dfedone'); await page.waitForTimeout(200);
  const meta = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.fridges')));
  check('fridges: name, friend, and color stay on this device', meta.list.length === 2 && meta.list[1].name === "Ava's fridge" && meta.list[1].e === '🦖' && meta.cur === meta.list[1].id && (await page.textContent('#dfkids .fkid.on b')) === "Ava's fridge");
  check('fridges: a new fridge starts empty', (await page.locator('#dfslots .fslot.empty').count()) === 9 && (await page.textContent('#dfown')) === '🦖');
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridges-390.png') });
  await page.click('#dfclose'); await scribble(); await page.click('#dfridgeBtn'); await page.waitForTimeout(200);
  await page.click('#dfslots .fslot.glow'); await page.waitForTimeout(700);
  all = await page.evaluate(idb);
  check('fridges: the drawing hangs on the fridge in use', all.length === 10 && all.filter((x) => x.f === meta.cur).length === 1);
  await page.click('#dfkids .fkid:not(.add):not(.edit) >> nth=0'); await page.waitForTimeout(200);
  await page.click('#dfclose'); await page.click('#dfridgeBtn'); await page.waitForTimeout(100);
  check('fridges: with 2 fridges, the other fridge hops to show it is tappable', (await page.locator('#dfkids .fkid.hop:not(.on)').count()) === 1 && (await page.locator('#dfkids .fkid.on.hop').count()) === 0);
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridges-hop-390.png') });
  check('fridges: switching shows the other kid\'s fridge', (await page.locator('#dfslots .fslot.full').count()) === 8 && (await page.textContent('#dfown')) === '🦄');
  // opening a drawing makes a copy; hanging it adds one, the original stays
  await page.click('#dfslots .fslot.full >> nth=0'); await page.click('#dfvdraw'); await page.waitForTimeout(300);
  await scribble(); await page.click('#dfridgeBtn'); await page.waitForTimeout(200); await page.click('#dfslots .fslot.glow'); await page.waitForTimeout(700);
  check('fridges: drawing on an opened drawing hangs a copy, the original stays', (await page.evaluate(idb)).length === 11 && (await page.locator('#dfslots .fslot.full').count()) === 9);
  // last fridge used opens first after a reload; an empty fridge can go
  await page.click('#dfkids .fkid:not(.add):not(.edit) >> nth=1'); await page.click('#dfclose');
  await page.reload(); await page.click('#splash'); await page.click('[data-go="draw"]'); await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(400);
  await page.click('#dfridgeBtn'); await page.waitForTimeout(300);
  check('fridges: the last fridge used opens first', (await page.textContent('#dfown')) === '🦖' && (await page.locator('#dfslots .fslot.full').count()) === 1);
  await page.click('#dfslots .fslot.full >> nth=0'); await page.click('#dfvtrash'); await page.click('#dftyes'); await page.waitForTimeout(700);
  await page.click('#dfeditBtn'); await page.waitForTimeout(200);
  check('fridges: an empty fridge shows remove', await page.isVisible('#dferm'));
  await page.click('#dferm'); await page.waitForTimeout(200);
  check('fridges: removing an empty fridge leaves the first fridge whole', (await page.locator('#dfkids .fkid:not(.add):not(.edit)').count()) === 1 && (await page.locator('#dfslots .fslot.full').count()) === 9);
  await page.click('#dfeditBtn'); await page.waitForTimeout(200);
  check('fridges: a fridge with drawings cannot be removed', await page.isHidden('#dferm'));
  await page.click('#dfedone');
  for (let i = 0; i < 5; i++) { await page.click('#dfadd'); await page.click('#dfedone'); }
  check('fridges: 6 fridges at most', (await page.locator('#dfkids .fkid:not(.add):not(.edit)').count()) === 6 && (await page.locator('#dfadd').count()) === 0);
  await page.screenshot({ path: path.join(SHOTS, 'draw-fridges-six-390.png') });
  check('fridges: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}


// Release 1.2 #19 and #30: panel opens on the first visit, drawing hides it, Draw opens the way it was left;
// eraser glow after a few strokes; coloring stays inside the lines through hide, show and a turn of the phone; Outline switch
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  await page.click('#splash'); await page.click('[data-go="draw"]');
  await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(500);
  const full = () => page.evaluate(() => document.querySelector('#s-draw').classList.contains('dfull'));
  const ink = () => page.evaluate(() => { const c = document.querySelector('#dmain'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; });
  const line = () => page.evaluate(() => { const c = document.querySelector('#dline'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; });
  check('#30 draw: the tools panel is open on the first visit', !(await full()) && await page.isVisible('#dtools') && await page.isHidden('#dtab'));
  let box = await page.locator('#dmain').boundingBox();
  const drag = async (pts) => { await page.mouse.move(box.x + pts[0][0], box.y + pts[0][1]); await page.mouse.down(); for (const p of pts.slice(1)) await page.mouse.move(box.x + p[0], box.y + p[1], { steps: 6 }); await page.mouse.up(); };
  await drag([[60, box.height - 60], [300, box.height - 80]]);
  await page.waitForTimeout(450);
  check('#30 draw: drawing on the canvas slides the panel away; the purple tools button nudges', (await full()) && (await ink()) > 300 && /\bnudge\b/.test(await page.getAttribute('#dtab', 'class')) && (await page.evaluate(() => localStorage.getItem('mojia.drawToolsOpen'))) === 'false');
  await page.screenshot({ path: path.join(SHOTS, 'draw-autohide-390.png') });
  await drag([[60, 300], [300, 320]]); await drag([[60, 360], [300, 380]]);
  check('#19 draw: no eraser glow while the tools are hidden', (await page.evaluate(() => localStorage.getItem('mojia.eraserHint'))) === null);
  await page.click('#dtab'); await page.waitForTimeout(450);
  check('#19 draw: after 3 strokes the eraser tile glows once when the tools open', /\bglow\b/.test(await page.getAttribute('#dtools [data-tool="eraser"]', 'class')) && (await page.evaluate(() => localStorage.getItem('mojia.eraserHint'))) === 'true');
  await page.screenshot({ path: path.join(SHOTS, 'draw-eraser-glow-390.png') });
  await page.click('#dhide'); await page.waitForTimeout(400);
  await page.click('#s-draw [data-go="home"]'); await page.waitForTimeout(300);
  await page.click('[data-go="draw"]'); await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(400);
  check('#30 draw: Draw opens the way the kid left the panel (hidden)', await full());
  // coloring page: color inside the lines, then hide and show the tools 5 times and turn the phone
  await page.click('#dclear'); await page.waitForTimeout(350); await page.click('#dcyes'); await page.waitForTimeout(800);
  await page.click('#dbook'); await page.click('#dpages .dpage[aria-label="smiley"]'); await page.waitForTimeout(300);
  check('#30 draw: page lines are thinner (half width)', /ox\.lineWidth=2\.5;/.test(fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8')) && !/ox\.lineWidth=5;/.test(fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8')));
  check('#30 draw: the Outline switch shows when a page is open', await page.evaluate(() => !document.querySelector('#dpagerow').classList.contains('hidden')));
  box = await page.locator('#dmain').boundingBox();
  const cx = box.width / 2, cy = box.height / 2;
  await drag([[cx - 40, cy], [cx + 40, cy], [cx - 40, cy + 10], [cx + 40, cy + 10]]);
  const inside = () => page.evaluate(() => { const m = document.querySelector('#dmain'), l = document.querySelector('#dline'); const a = m.getContext('2d').getImageData(0, 0, m.width, m.height).data, b = l.getContext('2d').getImageData(0, 0, l.width, l.height).data;
    let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, ix0 = 1e9, ix1 = -1, iy0 = 1e9, iy1 = -1; for (let y = 0; y < l.height; y += 2) for (let x = 0; x < l.width; x += 2) { const i = (y * l.width + x) * 4 + 3; if (b[i] > 0) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } if (a[i] > 0) { ix0 = Math.min(ix0, x); ix1 = Math.max(ix1, x); iy0 = Math.min(iy0, y); iy1 = Math.max(iy1, y); } }
    const pc = [(x0 + x1) / 2, (y0 + y1) / 2], ic = [(ix0 + ix1) / 2, (iy0 + iy1) / 2], ps = x1 - x0; return { off: Math.hypot(pc[0] - ic[0], pc[1] - ic[1]) / ps, inBox: ix0 > x0 && ix1 < x1 && iy0 > y0 && iy1 < y1 }; });
  const i0 = await inside(), n0 = await ink(), l0 = await line();
  check('#30 draw: coloring sits inside the page lines', i0.inBox && i0.off < 0.08, JSON.stringify(i0));
  for (let k = 0; k < 5; k++) { await page.click('#dtab'); await page.waitForTimeout(380); await page.click('#dhide'); await page.waitForTimeout(380); }
  const i1 = await inside();
  check('#30 draw: hide and show the tools 5 times: coloring and lines unchanged', (await ink()) === n0 && (await line()) === l0 && JSON.stringify(i1) === JSON.stringify(i0), JSON.stringify(i1));
  await page.setViewportSize({ width: 844, height: 390 }); await page.waitForTimeout(500);
  const i2 = await inside(), n2 = await ink();
  check('#30 draw: turning the phone keeps the coloring inside the lines, smaller, never cropped', i2.inBox && i2.off < 0.08 && n2 < n0 && n2 > n0 * 0.1, JSON.stringify({ i2, n0, n2 }));
  await page.screenshot({ path: path.join(SHOTS, 'draw-turned-844.png') });
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(500);
  check('#30 draw: turning back brings the drawing back to full size', (await ink()) === n0 && (await line()) === l0, (await ink()) + ' vs ' + n0);
  // Outline switch
  await page.click('#dtab'); await page.waitForTimeout(400);
  await page.click('#dlines');
  check('#30 draw: Outline switch hides the page lines; the coloring stays', await page.evaluate(() => getComputedStyle(document.querySelector('#dline')).visibility === 'hidden') && (await page.getAttribute('#dlines', 'aria-pressed')) === 'false' && (await ink()) === n0);
  await page.screenshot({ path: path.join(SHOTS, 'draw-lines-off-390.png') });
  await page.click('#dlines');
  check('#30 draw: Outline switch shows the lines again', await page.evaluate(() => getComputedStyle(document.querySelector('#dline')).visibility === 'visible') && (await page.getAttribute('#dlines', 'aria-pressed')) === 'true');
  await page.click('#dundo'); await page.waitForTimeout(150); await page.click('#dredo'); await page.waitForTimeout(150);
  check('#30 draw: Undo and Redo stay lined up', JSON.stringify(await inside()) === JSON.stringify(i0) && (await ink()) === n0);
  check('#30 draw: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 11c. Emoji Draw on upright iPad: tools in a side panel so the drawing area is as big as possible
{
  const { ctx, page } = await newPage({ viewport: { width: 480, height: 691 }, deviceScaleFactor: 2, isMobile: false });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); if (!sessionStorage.getItem('hinted')) { sessionStorage.setItem('hinted', '1'); localStorage.setItem('mojia.bookHint', '2'); } });
  await page.goto(base + '/play/');
  await page.click('#splash');
  await page.click('[data-go="draw"]');
  await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(400);
  const g = await page.evaluate(() => { const c = document.querySelector('#dmain').getBoundingClientRect(), p = document.querySelector('#s-draw .dctl'), pr = p.getBoundingClientRect(); return { area: Math.round(c.width * c.height), side: pr.left >= c.left && pr.left < c.left + 16 && pr.right < c.left + c.width / 2, fits: p.scrollHeight <= p.clientHeight + 1, sw: [...document.querySelectorAll('#dswatches .dsw')].every((b) => { const r = b.getBoundingClientRect(); return r.bottom <= pr.bottom && r.width >= 44; }) }; });
  check('#30 draw iPad upright: tools panel slides over the left side; the canvas fills the screen (over 220,000 square points)', g.side && g.area > 220000, JSON.stringify(g));
  check('draw iPad upright: every tool, the slider, and all 7 colors fit without scrolling', g.fits && g.sw, JSON.stringify(g));
  const small = await page.evaluate(() => [...document.querySelectorAll('#s-draw button,#dslider')].filter((b) => b.offsetParent && (b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 44)).map((b) => b.id || b.className));
  check('draw iPad upright: every control is at least 44 px', small.length === 0, small.join(','));
  await page.screenshot({ path: path.join(SHOTS, 'draw-ipad-upright.png') });
  check('draw: book still pulses on the third visit', /\bbookpulse\b/.test(await page.getAttribute('#dbook', 'class')));
  await page.click('#s-draw [data-go="home"]'); await page.waitForTimeout(300);
  await page.click('[data-go="draw"]'); await page.waitForSelector('#s-draw:not(.hidden)'); await page.waitForTimeout(300);
  check('draw: book stops pulsing after 3 visits', !/\bbookpulse\b/.test(await page.getAttribute('#dbook', 'class')));
  check('draw iPad upright: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 11e. Welcome screen on a sideways iPad: logo, tagline, and Tap to Play all show
{
  const { ctx, page } = await newPage({ viewport: { width: 921, height: 640 }, deviceScaleFactor: 2, isMobile: false });
  await page.goto(base + '/play/');
  await page.waitForTimeout(2000);
  const sp = await page.evaluate(() => { const vis = (sel) => { const e = document.querySelector(sel), r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.right <= innerWidth && r.bottom <= innerHeight && parseFloat(cs.opacity) > 0.9; }; return { ready: document.querySelector('#splash').classList.contains('ready'), logo: vis('#splash .sp-word') && document.querySelector('#splash .sp-word').complete && document.querySelector('#splash .sp-word').naturalWidth > 0, tag: vis('#splash .sp-tag'), cta: vis('#splash .sp-cta') }; });
  check('welcome on a sideways iPad: logo loads, tagline and Tap to Play show within 2 seconds', sp.ready && sp.logo && sp.tag && sp.cta, JSON.stringify(sp));
  await page.screenshot({ path: path.join(SHOTS, 'ipad-side-welcome.png') });
  check('welcome: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 11d. Sideways iPad: every game uses the full screen width
{
  const { ctx, page } = await newPage({ viewport: { width: 921, height: 640 }, deviceScaleFactor: 2, isMobile: false });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  await page.click('#splash'); await page.waitForTimeout(300);
  const homeCols = await page.evaluate(() => getComputedStyle(document.querySelector('#hgrid')).gridTemplateColumns.split(' ').length);
  const hv = await page.evaluate(() => { const vh = innerHeight, ok = (e) => { const r = e.getBoundingClientRect(); return r.bottom <= vh + 1 && r.top >= 0 && r.width > 0; }; return { games: [...document.querySelectorAll('#hfeat .htile, #hgrid .htile')].map(ok), tray: [...document.querySelectorAll('#tray .tile')].map(ok), app: Math.round(document.querySelector('#app').getBoundingClientRect().width), scroll: document.querySelector('#s-home').scrollHeight - document.querySelector('#s-home').clientHeight }; });
  check('sideways iPad: home fills the width; all 7 games and every emoji show without scrolling', hv.app === 921 && hv.games.length === 7 && hv.games.every(Boolean) && hv.tray.length >= 12 && hv.tray.every(Boolean) && hv.scroll <= 1, JSON.stringify(hv));
  await page.screenshot({ path: path.join(SHOTS, 'ipad-side-home.png') });
  const widths = {};
  for (const g of ['pattern', 'bounce', 'match', 'parade', 'draw']) {
    await page.evaluate((g) => document.querySelector('#s-home [data-go="' + g + '"]').click(), g); await page.waitForTimeout(500);
    widths[g] = await page.evaluate((g) => Math.round(document.querySelector('#s-' + g + ' .stage, #s-' + g + ' #dstage').getBoundingClientRect().width), g);
    if (g === 'match') widths.matchCols = await page.evaluate(() => { const s = getComputedStyle(document.querySelector('#mgrid')); return [s.gridTemplateColumns.split(' ').length, s.gridTemplateRows.split(' ').length]; });
    if (g === 'pattern') widths.choice = await page.evaluate(() => Math.round(document.querySelector('#pchoices .choice').getBoundingClientRect().width));
    await page.screenshot({ path: path.join(SHOTS, 'ipad-side-' + g + '.png') });
    await page.evaluate((g) => document.querySelector('#s-' + g + ' [data-go="home"]').click(), g); await page.waitForTimeout(300);
  }
  check('sideways iPad: Pattern, Match, and Parade stages span the screen; Bounce keeps its emoji rail', ['pattern', 'match', 'parade'].every((g) => widths[g] >= 850) && widths.bounce >= 780, JSON.stringify(widths));
  check('sideways iPad: Match lays the cards out wide (more columns than rows)', widths.matchCols[0] > widths.matchCols[1], JSON.stringify(widths.matchCols));
  check('sideways iPad: Pattern picture cards grow with the screen', widths.choice > 140, String(widths.choice));
  await page.evaluate(() => document.querySelector('#s-home [data-go="draw"]').click()); await page.waitForTimeout(400);
  await page.click('#dtools [data-tool="stamp"]'); await page.click('#dtray .tile:last-child'); await page.waitForTimeout(500);
  const dr = await page.evaluate(() => { const d = document.querySelector('#drawer').getBoundingClientRect(), tabs = [...document.querySelectorAll('#drawer .dtabs .dtab')].map((t) => t.getBoundingClientRect()), tile = document.querySelector('#drawer .dgrid .tile').getBoundingClientRect(); return { inRow: tabs.every((t) => Math.abs(t.top - tabs[0].top) < 2 && t.top >= d.top && t.bottom < d.top + 90), pos: getComputedStyle(document.querySelector('#drawer .dtabs .dtab')).position, tile: Math.round(tile.width), width: Math.round(d.width) }; });
  check('sideways iPad: emoji drawer keeps category buttons in a row and kid-sized tiles', dr.inRow && dr.pos === 'static' && dr.tile >= 56 && dr.tile <= 90 && dr.width <= 860, JSON.stringify(dr));
  await page.screenshot({ path: path.join(SHOTS, 'ipad-side-drawer.png') });
  await page.click('#drawer .dclose'); await page.waitForTimeout(300);
  check('sideways iPad: games, no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 12. Home: big stamp canvas first, featured card peeks at the bottom edge, games scroll below
// (Release 1.3: Share Party and Feelings Faces already played here, so Draw is featured; 12c covers the new games.)
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); if (!localStorage.getItem('mojia.played')) localStorage.setItem('mojia.played', JSON.stringify({ share: 1, feelings: 1 })); });
  await page.goto(base + '/play/');
  await page.click('#splash'); await page.waitForTimeout(400);
  const lay = await page.evaluate(() => { const c = document.querySelector('#canvas').getBoundingClientRect(), f = document.querySelector('#hfeat .hfeat').getBoundingClientRect(), sc = document.querySelector('#s-home'); return { canvas: Math.round(c.height), featTop: Math.round(f.top), vh: innerHeight, scrolls: sc.scrollHeight > sc.clientHeight + 100 }; });
  check('home: stamp canvas fills most of the first screen', lay.canvas >= 420, JSON.stringify(lay));
  check('home: featured card peeks at the bottom edge', lay.featTop < lay.vh - 60 && lay.featTop > lay.vh - 150, JSON.stringify(lay));
  check('home: games below the fold scroll', lay.scrolls);
  check('home: original header kept (centered logo, tagline, timer chip, gear over Grown-ups)', await page.isVisible('.homehead .tagline') && await page.isVisible('#lockBtn .gl') && await page.isVisible('.homehead [data-chip]') && await page.evaluate(() => { const r = document.querySelector('.homehead .wordmark').getBoundingClientRect(); return Math.abs(r.left + r.width / 2 - innerWidth / 2) < 12; }));
  check('home: new Draw game is featured with a New! tag', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'draw' && /New!/.test(await page.textContent('#hfeat')));
  check('home: grid shows the other six games once each', (await page.evaluate(() => [...document.querySelectorAll('#hgrid .hcell')].map((b) => b.dataset.go).join(','))) === 'pattern,bounce,match,parade,share,feelings');
  const box = await page.locator('#canvas').boundingBox();
  await page.mouse.click(box.x + 120, box.y + 200);
  check('home: tapping the canvas still stamps', (await page.locator('#canvas .stamp').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'home-top-390.png') });
  await page.evaluate(() => { document.querySelector('#s-home').scrollTop = 9999; }); await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'home-games-390.png') });
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-draw:not(.hidden)');
  await page.click('#s-draw [data-go="home"]'); await page.waitForTimeout(300);
  check('home: Draw stays featured with New! after playing, home scrolls back to the top', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'draw' && /New!/.test(await page.textContent('#hfeat')) && (await page.evaluate(() => document.querySelector('#s-home').scrollTop)) === 0);
  await page.click('#hgrid [data-go="match"]'); await page.waitForSelector('#s-match:not(.hidden)');
  await page.click('#s-match [data-go="home"]'); await page.waitForTimeout(300);
  check('home: after playing Match, Draw is still featured and Match stays in the grid', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'draw' && (await page.locator('#hgrid [data-go="match"]').count()) === 1);
  await page.evaluate(() => localStorage.setItem('mojia.homeProg', JSON.stringify({ match: { medal: 1, frac: 0.5 } })));
  await page.click('#hgrid [data-go="pattern"]'); await page.waitForSelector('#s-pattern:not(.hidden)'); await page.click('#s-pattern [data-go="home"]'); await page.waitForTimeout(300);
  check('home: medal line shows the earned medal on the grid tile', /Silver/.test(await page.textContent('#hgrid [data-go="match"]')));
  await page.evaluate(() => { document.querySelector('#s-home').scrollTop = 9999; }); await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS, 'home-keep-390.png') });
  const small = await page.evaluate(() => [...document.querySelectorAll('#s-home button')].filter((b) => b.offsetParent && (b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 40)).map((b) => b.id || b.className));
  check('home: every button is a big tap target', small.length === 0, small.join(','));
  check('home: no horizontal scroll at 390', await page.evaluate(() => document.documentElement.scrollWidth <= 390 && document.querySelector('#s-home').scrollWidth <= document.querySelector('#s-home').clientWidth));
  check('home: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// 12b. Home on a small phone (375x667) and iPad portrait
for (const [w, h, name] of [[375, 667, 'se'], [820, 1180, 'ipad']]) {
  const { ctx, page } = await newPage({ viewport: { width: w, height: h } });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  const lay = await page.evaluate(() => ({ canvas: document.querySelector('#canvas').getBoundingClientRect().height, featTop: document.querySelector('#hfeat .hfeat').getBoundingClientRect().top, vh: innerHeight }));
  check('home ' + name + ': canvas big, featured card peeks', lay.canvas >= 240 && lay.featTop < lay.vh && lay.featTop > lay.vh - 170, JSON.stringify(lay));
  await page.screenshot({ path: path.join(SHOTS, 'home-' + name + '.png') });
  await ctx.close();
}

// 12c. Release 1.3: Share Party and Feelings Faces. New tiles, silent play (no device voice), saved progress, layouts.
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => {
    localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.voice', 'true');
    window.__spoke = []; try { speechSynthesis.speak = (u) => { window.__spoke.push(u && u.text); }; } catch (e) {}
  });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => { window.__spoke = []; });
  check('1.3 home: Share Party is featured with New! on a fresh device', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'share' && /New!/.test(await page.textContent('#hfeat')));
  check('1.3 home: grid holds the other six games once each', (await page.evaluate(() => [...document.querySelectorAll('#hgrid .hcell')].map((b) => b.dataset.go).join(','))) === 'pattern,bounce,match,parade,feelings,draw');
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-share:not(.hidden)'); await page.waitForTimeout(400);
  check('1.3 share: level map shows 9 levels', (await page.locator('#sharestage .sh-lv').count()) === 9);
  check('1.3 share: timer chip shows in the game bar', await page.isVisible('#s-share [data-chip]'));
  check('1.3 share: no say-it button (no voice)', (await page.locator('#s-share .sh-again, #s-share #msay').count()) === 0);
  await page.screenshot({ path: path.join(SHOTS, 'share-map-390.png') });
  await page.click('#sharestage .sh-lv[data-lv="0"]'); await page.waitForTimeout(1200);
  check('1.3 share: pointing hand shows the first cut on level 1', await page.evaluate(() => document.querySelector('#sharestage .sh-point').classList.contains('show')));
  await page.screenshot({ path: path.join(SHOTS, 'share-cut-390.png') });
  const fb = await page.locator('#sharestage .sh-food').boundingBox();
  await page.mouse.move(fb.x + fb.width * 0.15, fb.y + fb.height * 0.5); await page.mouse.down();
  await page.mouse.move(fb.x + fb.width * 0.85, fb.y + fb.height * 0.5, { steps: 12 }); await page.mouse.up();
  await page.waitForTimeout(900);
  check('1.3 share: one swipe on the dotted line cuts the pizza in 2', (await page.locator('#sharestage .sh-item.piece').count()) === 2);
  const sr = await page.locator('#sharestage').boundingBox();
  for (let i = 0; i < 2; i++) {
    const v = await page.evaluate((k) => { const p = [...document.querySelectorAll('#sharestage .sh-item.piece')].filter((e) => e.dataset.loc === '-1')[0]; return p ? [Number(p.dataset.vx), Number(p.dataset.vy)] : null; }, i);
    if (!v) break;
    await page.mouse.click(sr.x + v[0], sr.y + v[1]); await page.waitForTimeout(150);
    await page.click('#sharestage .sh-plate[data-i="' + i + '"]'); await page.waitForTimeout(500);
  }
  await page.waitForTimeout(5200);
  check('1.3 share: a fair share finishes puzzle 1 and opens puzzle 2', await page.evaluate(() => { const d = [...document.querySelectorAll('#sharestage .sh-dots i')]; return d[0].className === 'on' && d[1].className === 'cur'; }));
  // Back goes up one step (Danny, October 10): from a level to the Share Party map, then from the map to home.
  check('1.3 share: in a level, the back button says Back to the levels', (await page.getAttribute('#s-share .bar [data-go="home"]', 'aria-label')) === 'Back to the levels');
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(300);
  check('1.3 share: back from a level opens the Share Party map, not home', await page.isVisible('#s-share') && (await page.locator('#sharestage .sh-root.map').count()) === 1 && (await page.getAttribute('#s-share .bar [data-go="home"]', 'aria-label')) === 'Back to home');
  check('1.3 share: the map shows all 9 levels after back', (await page.locator('#sharestage .sh-lv').count()) === 9);
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(300);
  check('1.3 share: back from the map goes home', await page.isVisible('#s-home'));
  // Option B (Danny, October 10): the big card holds for the whole visit; nothing on the home screen moves.
  check('1.3 home: after Share Party, Share Party stays in the big card for this visit, chip Keep playing', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'share' && /Keep playing/.test(await page.textContent('#hfeat')) && !/New!/.test(await page.textContent('#hfeat')));
  check('1.3 home: the grid did not move during the visit', (await page.evaluate(() => [...document.querySelectorAll('#hgrid .hcell')].map((b) => b.dataset.go).join(','))) === 'pattern,bounce,match,parade,feelings,draw');
  await page.evaluate(() => localStorage.setItem('mojia.shareStars', JSON.stringify([0, 1, 99, 'x'])));
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-share:not(.hidden)'); await page.waitForTimeout(300);
  check('1.3 share: stars saved on the device show on the map (bad values ignored)', (await page.locator('#sharestage .sh-lv.done').count()) === 2);
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(300);
  // Next app open: a new visit picks the next new game.
  await page.evaluate(() => sessionStorage.removeItem('mojia.featVisit')); await page.reload(); await page.click('#splash'); await page.waitForTimeout(400);
  check('1.3 home: next app open, Feelings Faces fills the big card with New!', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'feelings' && /New!/.test(await page.textContent('#hfeat')));
  await page.evaluate(() => { window.__spoke = []; });

  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-feelings:not(.hidden)');
  check('1.3 feelings: picture strip has 3 panels, first lit', await page.evaluate(() => document.querySelectorAll('#feelingsstage .panel').length === 3 && document.querySelector('#feelingsstage .panel[data-b="1"]').classList.contains('on')));
  await page.waitForTimeout(3300);
  check('1.3 feelings: the event lights panel 2 and the spotlight', await page.evaluate(() => document.querySelector('#feelingsstage .panel[data-b="2"]').classList.contains('on') && document.querySelector('#feelingsstage svg').classList.contains('spoton')));
  await page.screenshot({ path: path.join(SHOTS, 'feelings-event-390.png') });
  await page.waitForSelector('#feelingsstage .pick', { timeout: 9000 }); await page.waitForTimeout(600);
  check('1.3 feelings: 3 face choices after the story, panel 3 lit', (await page.locator('#feelingsstage .pick').count()) === 3 && await page.evaluate(() => document.querySelector('#feelingsstage .panel[data-b="3"]').classList.contains('on')));
  const wrong = await page.evaluate(() => { const b = [...document.querySelectorAll('#feelingsstage .pick')].find((x) => x.dataset.feel !== 'sad'); return b ? b.dataset.feel : null; });
  await page.click('#feelingsstage .pick[data-feel="' + wrong + '"]'); await page.waitForTimeout(400);
  check('1.3 feelings: a wrong face keeps all choices (no penalty)', (await page.locator('#feelingsstage .pick:not(.gone)').count()) === 3);
  await page.click('#feelingsstage .pick[data-feel="sad"]'); await page.waitForTimeout(500);
  check('1.3 feelings: the right face fills panel 3 and the bubble', await page.evaluate(() => /😢/.test(document.querySelector('#feelingsstage .panel[data-b="3"]').textContent) && document.querySelector('#feelingsstage .bub').classList.contains('has')));
  await page.screenshot({ path: path.join(SHOTS, 'feelings-right-390.png') });
  await page.waitForSelector('#feelingsstage .ffhelp', { timeout: 6000 });
  await page.click('#feelingsstage .ffhelp', { force: true }); // the help button bounces; force skips the stillness wait (flake seen October 15)
  await page.waitForSelector('#feelingsstage .nextbtn', { timeout: 8000 });
  check('1.3 feelings: helping finishes the scene and saves it on the device', (await page.evaluate(() => localStorage.getItem('mojia.feelRound'))) === '1');
  await page.click('#s-feelings [data-go="home"]'); await page.waitForTimeout(300);
  check('1.3 home: Feelings Faces holds the big card for this visit', (await page.getAttribute('#hfeat .hfeat', 'data-go')) === 'feelings' && /Keep playing/.test(await page.textContent('#hfeat')));
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-feelings:not(.hidden)'); await page.waitForTimeout(300);
  check('1.3 feelings: reopening starts on scene 2', await page.evaluate(() => [...document.querySelectorAll('#feelingsstage .ffdot')].findIndex((d) => d.classList.contains('now')) === 1));
  await page.click('#s-feelings [data-go="home"]'); await page.waitForTimeout(2500);
  check('1.3: leaving mid-story stops the game (stage empty)', await page.evaluate(() => document.querySelector('#feelingsstage').children.length === 0 && document.querySelector('#sharestage').children.length === 0));
  { const spoke = await page.evaluate(() => window.__spoke); check('1.3: no device voice in either game, even with Voice on', spoke.length === 0, JSON.stringify(spoke)); }
  // Board #77: with Voice on, the games play our own voice files from this site.
  check('#77 voice: Voice on loads the voice map from /audio/', page.reqs.some((u) => u === base + '/audio/voice.json'));
  check('#77 voice: Share Party asks for its first line file', page.reqs.includes(base + '/audio/share/share-the-pizza-with-two-friends-cut-on-the-dott.m4a'), page.reqs.filter((u) => /audio/.test(u)).join(' '));
  check('#77 voice: Feelings Faces asks for the Puppy story line', page.reqs.includes(base + '/audio/feelings/puppy-is-at-the-park-with-a-red-balloon.m4a'));
  check('#77 voice: every voice file asked for exists (no 404)', !page.reqs.some((u) => /\/audio\//.test(u) && !fs.existsSync(path.join(site, decodeURIComponent(u.slice(base.length))))));
  check('1.3: no network requests from the new games', !page.reqs.some((u) => !u.startsWith(base) && !/fonts\.g/.test(u)), page.reqs.filter((u) => !u.startsWith(base)).join(' '));
  check('1.3: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Board #77: Voice switched off asks for no voice files; the map covers every file on disk; time's up wording.
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.voice', 'false'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-share:not(.hidden)'); await page.waitForTimeout(300);
  await page.click('#sharestage .sh-lv[data-lv="0"]'); await page.waitForTimeout(1200);
  check('#77 voice: Voice off asks for no voice files', !page.reqs.some((u) => /\/audio\//.test(u)), page.reqs.filter((u) => /audio/.test(u)).join(' '));
  check('#77 voice: no CSP violations or errors with Voice off', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
  const vmap = JSON.parse(fs.readFileSync(path.join(site, 'audio', 'voice.json'), 'utf8'));
  const missing = []; let n = 0;
  for (const g of Object.keys(vmap)) for (const t of Object.keys(vmap[g])) { n++; if (!fs.existsSync(path.join(site, 'audio', g, vmap[g][t] + '.m4a'))) missing.push(g + ': ' + t); }
  check('#77 voice: voice.json maps 561 lines and every file exists', n === 561 && missing.length === 0, n + ' ' + missing.join(' | '));
  const pt = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8');
  check('#77 time\'s up: the new kind wording, with its voice file', /<small>All done for now!<\/small>Can you please find a grown-up\?/.test(pt) && !/Go get a grown-up/.test(pt) && !!(vmap.core && vmap.core['All done for now! Can you please find a grown-up?']));
}
// Board #77 (Danny, November 19 and December 10): Voice is on by default; every game plays our own voice files; no device voice anywhere.
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); window.__spoke = []; try { speechSynthesis.speak = (u) => { window.__spoke.push(u && u.text); }; } catch (e) {} });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  check('#77 default: the Voice switch shows on for a new device', (await page.getAttribute('#swVoice', 'aria-checked')) === 'true');
  check('#77 default: the Voice row says On by default', /Reads game lines out loud\. On by default\./.test(await page.textContent('#swVoice').catch(() => '') + await page.evaluate(() => document.querySelector('#swVoice').parentElement.textContent)));
  await page.click('#hfeat .hfeat'); await page.waitForSelector('#s-share:not(.hidden)'); await page.waitForTimeout(300);
  await page.click('#sharestage .sh-lv[data-lv="0"]'); await page.waitForTimeout(1200);
  check('#77 default: a new device plays our voice in Share Party', page.reqs.includes(base + '/audio/share/share-the-pizza-with-two-friends-cut-on-the-dott.m4a'));
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(200); await page.click('#s-share [data-go="home"]').catch(() => {}); await page.waitForTimeout(300);
  await page.click('#tray .tile >> nth=1'); await page.waitForTimeout(200);
  check('#77 home: a tray tile stays quiet (Danny, December 11: voice only in the learning games)', !page.reqs.some((u) => /\/audio\/core\/[a-z0-9-]+\.m4a$/.test(u) && !/all-done-for-now/.test(u)), page.reqs.filter((u) => /audio/.test(u)).join(' '));
  await page.evaluate(() => { localStorage.setItem('mojia.voice', 'true'); }); await page.click('#tray .tile >> nth=2'); await page.waitForTimeout(200);
  check('#77 older games: no device voice anywhere, even after a grown-up turns Voice on (the silent unlock blank aside)', (await page.evaluate(() => window.__spoke.filter((x) => x && x.trim()))).length === 0, JSON.stringify(await page.evaluate(() => window.__spoke)));
  await page.click('[data-go="pattern"]').catch(() => {}); await page.waitForSelector('#s-pattern:not(.hidden)'); await page.waitForTimeout(300);
  { const before = page.reqs.length; await page.click('#psay'); await page.waitForTimeout(500);
    const got = page.reqs.slice(before).filter((u) => /\/audio\/core\//.test(u));
    check('#77 older games: Pattern Say it joins name files and asks the gap question (Danny, December 11)', got.some((u) => /\/audio\/core\/what-friend-(comes-next|goes-in-the-blank)\.m4a$/.test(u)), got.join(' ')); }
  await page.click('#s-pattern [data-go="home"]'); await page.waitForTimeout(300);
  await page.click('#hgrid [data-go="match"]'); await page.waitForSelector('#s-match:not(.hidden)'); await page.waitForTimeout(300);
  if (await page.isVisible('#gGo')) { await page.click('#gGo'); await page.waitForTimeout(300); }
  { const before = page.reqs.length; await page.click('#mgrid > * >> nth=0'); await page.waitForTimeout(400);
    check('#77 Match: a card flip stays quiet (Danny, December 11: rewards only)', !page.reqs.slice(before).some((u) => /\/audio\/core\//.test(u)), page.reqs.slice(before).join(' ')); }
  check('#77 default: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// 12d. Release 1.3 how-to cards: no Watch how button for games without a demo
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.removeItem('mojia.demos'); localStorage.removeItem('mojia.demoDone'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  for (const g of ['share', 'feelings']) {
    await page.evaluate((id) => document.querySelector('[data-go="' + id + '"]').click(), g);
    await page.waitForSelector('#glass:not(.hidden)', { timeout: 3000 });
    check('1.3 how-to card: ' + g + ' has 3 steps, Play, and no Watch how', (await page.locator('#gcard .gstep').count()) === 3 && await page.isVisible('#gGo') && (await page.locator('#gWatch').count()) === 0);
    await page.click('#gGo'); await page.waitForTimeout(200);
    await page.click('#s-' + g + ' [data-go="home"]'); await page.waitForTimeout(300);
  }
  check('1.3 how-to cards: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// 12e. Release 1.3 layouts: phone, upright iPad, sideways iPad, reduced motion
for (const [w, h, name, rm] of [[390, 844, '390', false], [375, 667, 'se', true], [820, 1180, 'ipad', false], [1180, 820, 'ipad-side', false]]) {
  const { ctx, page } = await newPage({ viewport: { width: w, height: h }, reducedMotion: rm ? 'reduce' : 'no-preference' });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('[data-go="share"]').click()); await page.waitForTimeout(500);
  const sm = await page.evaluate(() => { const st = document.querySelector('#sharestage').getBoundingClientRect(); const lv = [...document.querySelectorAll('#sharestage .sh-lv')].map((b) => b.getBoundingClientRect()); return { inside: lv.every((r) => r.left >= st.left - 1 && r.right <= st.right + 1 && r.top >= st.top - 1 && r.bottom <= st.bottom + 1), small: lv.filter((r) => r.width < 56).length, hscroll: document.documentElement.scrollWidth > innerWidth }; });
  check('1.3 layout ' + name + ': Share Party level badges fit, 56 px or bigger, no sideways scroll', sm.inside && sm.small === 0 && !sm.hscroll, JSON.stringify(sm));
  await page.screenshot({ path: path.join(SHOTS, 'share-map-' + name + '.png') });
  await page.click('#sharestage .sh-lv[data-lv="3"]'); await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(SHOTS, 'share-break-' + name + '.png') });
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(300);
  check('1.3 layout ' + name + ': back from a level lands on the Share Party map', (await page.locator('#sharestage .sh-root.map').count()) === 1);
  await page.click('#s-share [data-go="home"]'); await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('[data-go="feelings"]').click());
  await page.waitForSelector('#feelingsstage .pick', { timeout: 12000 }); await page.waitForTimeout(800);
  const fm = await page.evaluate(() => { const st = document.querySelector('#feelingsstage').getBoundingClientRect(); const els = [...document.querySelectorAll('#feelingsstage .pick, #feelingsstage .panel, #feelingsstage .scn')].map((e) => e.getBoundingClientRect()); return { inside: els.every((r) => r.top >= st.top - 1 && r.bottom <= st.bottom + 1 && r.left >= st.left - 1 && r.right <= st.right + 1), small: [...document.querySelectorAll('#feelingsstage .pick, #feelingsstage .replay')].filter((e) => e.getBoundingClientRect().width < 44).length, hscroll: document.documentElement.scrollWidth > innerWidth }; });
  check('1.3 layout ' + name + ': Feelings Faces scene, strip, and faces fit; tap targets 44 px or bigger', fm.inside && fm.small === 0 && !fm.hscroll, JSON.stringify(fm));
  await page.screenshot({ path: path.join(SHOTS, 'feelings-pick-' + name + '.png') });
  await page.click('#s-feelings [data-go="home"]'); await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'home-games-' + name + '.png'), fullPage: false });
  check('1.3 layout ' + name + ': no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// 12f. Feelings Faces finale: 20 friends in 2 rows that do not overlap
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.feelRound', '19'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('[data-go="feelings"]').click());
  await page.waitForSelector('#feelingsstage .pick', { timeout: 12000 });
  const ok = await page.evaluate(() => document.querySelector('#feelingsstage .pick[data-feel="lonely"]') !== null);
  check('1.3 feelings: scene 20 is Octopus (lonely)', ok);
  await page.click('#feelingsstage .pick[data-feel="lonely"]');
  await page.waitForSelector('#feelingsstage .ffhelp', { timeout: 6000 }); await page.click('#feelingsstage .ffhelp');
  await page.waitForSelector('#feelingsstage .nextbtn', { timeout: 8000 });
  // The Next button pulses and moves on by itself after 6 seconds, so tap it with a pointer event instead of a stable-element click.
  await page.evaluate(() => { const b = document.querySelector('#feelingsstage .nextbtn'); if (b) b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); });
  await page.waitForSelector('#feelingsstage .again', { timeout: 8000 }); await page.waitForTimeout(800);
  const fin = await page.evaluate(() => { const t = [...document.querySelectorAll('#feelingsstage .hopper text')].map((e) => e.getBoundingClientRect()); let overlap = 0; for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) { const a = t[i], b = t[j]; const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left), oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); if (ox > a.width * 0.2 && oy > a.height * 0.2) overlap++; } const sc = document.querySelector('#feelingsstage .scn').getBoundingClientRect(); const cut = t.filter((r) => r.left < sc.left - 1 || r.right > sc.right + 1).length; return { n: t.length, overlap, cut, saved: localStorage.getItem('mojia.feelRound') }; });
  check('1.3 feelings finale: 20 friends, none overlapping or cut off, progress resets to scene 1', fin.n === 20 && fin.overlap === 0 && fin.cut === 0 && fin.saved === '0', JSON.stringify(fin));
  await page.screenshot({ path: path.join(SHOTS, 'feelings-finale-390.png') });
  // Shuffle A (Danny, October 7): after the first finale the next run mixes the 7 easy scenes, then the 13 harder ones.
  const EASY = ['A', 'B', 'C', 'E', 'D', 'G', 'F'];
  const run = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.feelOrder') || 'null'));
  check('1.3 feelings shuffle: the finale saves a new run of all 20 scenes, easy 7 first, not opening on the first scene', Array.isArray(run) && run.length === 20 && new Set(run).size === 20 && run.slice(0, 7).every((k) => EASY.includes(k)) && run[0] !== 'A', JSON.stringify(run));
  check('1.3 feelings shuffle: the finale counts one full run', (await page.evaluate(() => localStorage.getItem('mojia.feelRuns'))) === '1');
  await page.dispatchEvent('#feelingsstage .again', 'pointerdown'); await page.waitForTimeout(400);
  const first = await page.evaluate(() => document.querySelector('#feelingsstage .panel[data-b="1"]').textContent);
  const STRIP1 = { A: '🐶🎈', B: '🦄🎉', C: '🦈🛏️', E: '🐱🎁', D: '🐵🧱', G: '🐰☀️', F: '🐻🍦' };
  check('1.3 feelings shuffle: Play again opens the first scene of the new run', first === STRIP1[run[0]], first + ' vs ' + run[0]);
  await page.click('#s-feelings [data-go="home"]'); await page.waitForTimeout(300);
  await page.evaluate(() => { localStorage.setItem('mojia.feelOrder', JSON.stringify(['A', 'A'])); });
  await page.reload(); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('[data-go="feelings"]').click()); await page.waitForTimeout(400);
  // This page always opens on scene 20 (feelRound 19). In the first-play order, scene 20 is Octopus.
  check('1.3 feelings shuffle: a broken saved run falls back to the first-play order', (await page.evaluate(() => document.querySelector('#feelingsstage .panel[data-b="1"]').textContent)) === '🐙🛝', await page.evaluate(() => (document.querySelector('#feelingsstage .panel[data-b="1"]') || {}).textContent + ' glass:' + !document.querySelector('#glass').classList.contains('hidden')));
  check('1.3 feelings finale: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// 12g. Same-color rule (Danny, October 7): cards with the same color never touch, in any layout, even with 4 more games.
for (const [w, h, name] of [[390, 844, 'phone'], [820, 1180, 'ipad'], [1180, 820, 'ipad-side']]) {
  const { ctx, page } = await newPage({ viewport: { width: w, height: h } });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.played', JSON.stringify({ share: 1, feelings: 1 })); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  const touching = () => page.evaluate(() => {
    const col = (e) => getComputedStyle(e).backgroundColor;
    const feat = document.querySelector('#hfeat .hfeat'), fr = feat.getBoundingClientRect();
    const cells = [...document.querySelectorAll('#hgrid .hcell')].map((e) => ({ id: e.dataset.go, c: col(e), r: e.getBoundingClientRect() }));
    const bad = [];
    const near = (a, b) => Math.max(a.left - b.right, b.left - a.right) < 30 && Math.max(a.top - b.bottom, b.top - a.bottom) < 30;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].c === col(feat) && near(cells[i].r, fr)) bad.push('featured+' + cells[i].id);
      for (let j = i + 1; j < cells.length; j++) if (cells[i].c === cells[j].c && near(cells[i].r, cells[j].r)) bad.push(cells[i].id + '+' + cells[j].id);
    }
    return { n: cells.length, bad };
  });
  const now = await touching();
  check('same-color rule ' + name + ': today\'s 6 grid cards, no matching colors touch', now.n === 6 && now.bad.length === 0, JSON.stringify(now));
  await page.evaluate(() => document.querySelector('#s-home').scrollTop = 9999); await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS, 'home-same-color-' + name + '.png') });
  check('same-color rule ' + name + ': no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Same-color rule with 4 more games: run the page's own ordering code here and check every layout with a separate checker.
{
  const src = fs.readFileSync(path.join(ROOT, 'site/play/index.html'), 'utf8');
  const grab = (name) => { const i = src.indexOf('function ' + name + '('); let d = 0, j = src.indexOf('{', i); for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); };
  const mod = new Function('cols', grab('homeColor') + grab('homeTouch') + grab('homeOrder') + 'function homeCols(){ return cols; } return homeOrder;');
  const G = (id, fill) => ({ id, fill });
  const today = [G('pattern', '#FF5FA2'), G('bounce', '#4DBCEC'), G('match', '#FFC83D'), G('parade', '#72D69A'), G('share', '#5122A5'), G('feelings', '#EDE6FB')];
  const future = today.concat([G('x1', '#FF5FA2'), G('x2', '#FF5FA2'), G('x3', '#4DBCEC'), G('x4', '#5122A5')]);
  const touches = (list, cols, feat) => { const bad = []; const c = (x) => x.fill.toUpperCase();
    list.forEach((x, k) => { const r = Math.floor(k / cols), q = k % cols; if (r === 0 && c(x) === feat) bad.push('featured+' + x.id);
      list.forEach((y, m) => { if (m <= k) return; const r2 = Math.floor(m / cols), q2 = m % cols; if (Math.abs(r - r2) <= 1 && Math.abs(q - q2) <= 1 && c(x) === c(y)) bad.push(x.id + '+' + y.id); }); });
    return bad; };
  check('same-color rule: the plain order of 10 future cards would break the rule (test is real)', touches(future, 2, '#7138D1').length > 0);
  for (const cols of [2, 3]) {
    const order = mod(cols)(future, '#7138D1');
    check('same-color rule: 10 cards in ' + cols + ' columns, no matching colors touch', order.length === 10 && new Set(order.map((x) => x.id)).size === 10 && touches(order, 2, '#7138D1').length === 0 && touches(order, 3, '#7138D1').length === 0, order.map((x) => x.id).join(','));
    check('same-color rule: today\'s 6 cards keep their order in ' + cols + ' columns', mod(cols)(today, '#7138D1').map((x) => x.id).join(',') === today.map((x) => x.id).join(','));
  }
}
// Option B (Danny, October 7): Feelings Faces in Light Purple with Ink text and a white window. Share Party gets a white play button.
{
  const { ctx, page } = await newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.played', JSON.stringify({ share: 1, feelings: 1 })); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  const t = await page.evaluate(() => { const f = document.querySelector('#hgrid [data-go="feelings"]'), s = document.querySelector('#hgrid [data-go="share"]'); return { fbg: getComputedStyle(f).backgroundColor, fwin: getComputedStyle(f.querySelector('.win')).backgroundColor, fname: getComputedStyle(f.querySelector('.nm b')).color, sbtn: getComputedStyle(s.querySelector('.hplay')).backgroundColor, sarrow: s.querySelector('.hplay path').getAttribute('fill') }; });
  check('Option B: Feelings Faces card is Light Purple with a white window and Ink name', t.fbg === 'rgb(237, 230, 251)' && t.fwin === 'rgb(255, 255, 255)' && t.fname === 'rgb(48, 37, 74)', JSON.stringify(t));
  check('Option B: Share Party play button is white with a Deep Purple arrow', t.sbtn === 'rgb(255, 255, 255)' && t.sarrow === '#5122A5', JSON.stringify(t));
  await ctx.close();
}

// Release 1.1 #10: how-to card. Play is the big glowing button, Watch how is a small pill without a play arrow.
{
  const { ctx, page } = await newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.removeItem('mojia.demos'); localStorage.removeItem('mojia.demoDone'); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('#s-home [data-go="pattern"]').click()); await page.waitForTimeout(900);
  const h = await page.evaluate(() => { const go = document.querySelector('#gGo'), w = document.querySelector('#gWatch'); if (!go || !w) return null; const a = go.getBoundingClientRect(), b = w.getBoundingClientRect(), cs = getComputedStyle(go); return { goH: a.height, goW: a.width, wH: b.height, wW: b.width, anim: cs.animationName, goText: go.textContent, wText: w.textContent }; });
  check('how-to card: Play is the big glowing button', !!h && h.goH >= 80 && h.goW > h.wW && h.goH > h.wH && h.wH >= 44 && h.anim === 'gglow' && /Play/.test(h.goText), JSON.stringify(h));
  check('how-to card: Watch how has no play arrow', !!h && !/▶/.test(h.wText) && /Watch how/.test(h.wText), JSON.stringify(h));
  await page.screenshot({ path: path.join(SHOTS, 'howto-card-390.png') });
  await page.click('#gGo'); await page.waitForTimeout(300);
  check('how-to card: Play closes the card', await page.evaluate(() => document.querySelector('#glass').classList.contains('hidden')));
  await ctx.close();
}

// Release 1.1.1 #48 on an iPad (landscape): All set names the iPad; home game cards fill their width (iPadOS 16 fix, October 5)
{
  const ipadUA = 'Mozilla/5.0 (iPad; CPU OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
  const { ctx, page } = await newPage({ viewport: { width: 1080, height: 810 }, deviceScaleFactor: 1, userAgent: ipadUA });
  const { token, payload } = tokenFor('48h', Date.now() + 48 * 3600e3);
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-TEST-CODE-2345', kind: '48h', ends_at: payload.e, token, email_masked: 'p•••@example.com', plan: 'pass' }) }));
  await page.route('**/.netlify/functions/friend-code', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-ABCD-EFGH-JKMN', link: base + '/g/GIFTABCDEFGHJKMN', use_by: new Date(Date.now() + 30 * 86400e3).toISOString(), state: 'ready' }) }));
  await page.goto(base + '/pass/done/?session_id=cs_test_ipad');
  await page.waitForSelector('#s-allset:not(.hidden)', { timeout: 15000 });
  await page.waitForSelector('#pwOkGift:not([hidden])');
  check('iPad All set: Home Screen link offers the iPad video in Safari, names the iPad elsewhere', ['Watch how: Mojialand on your Home Screen', "Put Mojialand on this iPad's Home Screen"].includes(await page.textContent('#pwOkHSt')) && await page.isVisible('#pwOkHS'), await page.textContent('#pwOkHSt'));
  await page.screenshot({ path: path.join(SHOTS, 'allset-ipad-1080.png') });
  await page.click('#pwOkBack');
  await page.waitForSelector('#s-home:not(.hidden)');
  await page.waitForTimeout(300);
  check('iPad home: each game card preview and name row span the card width', await page.evaluate(() => [...document.querySelectorAll('.hcell')].every((c) => { const cw = c.clientWidth - 20; return ['.win', '.hrow'].every((s) => Math.abs(c.querySelector(s).getBoundingClientRect().width - cw) < 2); })));
  await page.screenshot({ path: path.join(SHOTS, 'home-ipad-1080.png') });
  await ctx.close();
}

// Release 1.1 #3: friend pass on All set and in Grown-ups; /g/ link page with a preview card
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 48 * 3600e3);
  const useBy = new Date(Date.now() + 30 * 86400e3).toISOString();
  let fcalls = [];
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'MOJI-TEST-CODE-2345', kind: '48h', ends_at: payload.e, token, email_masked: 'p•••@example.com', plan: 'pass' }) }));
  await page.route('**/.netlify/functions/friend-code', (r) => { fcalls.push(r.request().postDataJSON()); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-ABCD-EFGH-JKMN', link: base + '/g/GIFTABCDEFGHJKMN', use_by: useBy, state: 'ready' }) }); });
  await page.goto(base + '/pass/done/?session_id=cs_test_gift');
  await page.waitForSelector('#s-allset:not(.hidden)', { timeout: 15000 });
  await page.waitForSelector('#pwOkGift:not([hidden])');
  check('friend pass: All set shows one plain line, no buttons, no link (Release 1.1.1 #48)', (await page.textContent('#pwOkGift')) === '🎁 Your pass includes 48 free hours for a friend. Find the link in Grown-ups or your email.' && (await page.locator('#pwOkGift button, #pwOkGift a').count()) === 0);
  check('friend pass: asks the server with the pass token', fcalls.length === 1 && fcalls[0].token === token);
  await page.screenshot({ path: path.join(SHOTS, 'allset-friend-390.png'), fullPage: true });
  await page.click('#pwOkBack');
  await page.waitForSelector('#s-home:not(.hidden)');
  await page.click('#lockBtn');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#s-gate:not(.hidden)');
  check('friend pass: Grown-ups row', await page.isVisible('.pw-gurow[data-a="gift"]'));
  await page.click('.pw-gurow[data-a="gift"]');
  await page.waitForSelector('#pwOvGift:not(.hidden) [data-gift="share"]');
  check('friend pass: Grown-ups sheet shows the card', /use|30|Give a friend/.test(await page.textContent('#pwGuGift')));
  await page.screenshot({ path: path.join(SHOTS, 'gu-friend-390.png') });
  check('friend pass: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Release 1.1.1 #39: the website carries the pass into a Home Screen app added from it
{
  const { token, payload } = tokenFor('48h', Date.now() + 30 * 3600e3);
  const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' };
  {
    const { ctx, page } = await newPage(iphone);
    await page.addInitScript(([tok, e]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-WEBS-PASS-2345', kind: '48h', ends_at: e, token: tok })), [token, payload.e]);
    await page.goto(base + '/'); await page.waitForTimeout(500);
    const q = new URL(page.url()).searchParams;
    check('website in Safari: the address carries the pass token only, never the pass code (Security R1)', q.get('restore') === token && q.get('code') === null && !/MOJI/.test(page.url()));
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await page.addInitScript(([tok, e]) => localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-WEBS-PASS-2345', kind: '48h', ends_at: e, token: tok })), [token, payload.e]);
    await page.goto(base + '/'); await page.waitForTimeout(500);
    check('website on non-Apple devices: the address stays clean', !/restore=/.test(page.url()));
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage(iphone);
    await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { get: () => true }); });
    await page.goto(base + '/?restore=' + encodeURIComponent(token) + '&code=MOJI-WEBS-PASS-2345'); await page.waitForTimeout(400);
    const nav = page.waitForURL('**/play/**', { timeout: 8000 }).catch(() => null);
    await page.evaluate(() => { const b = [...document.querySelectorAll('a,button')].find((x) => /try a game|play/i.test(x.textContent || '')); if (b) b.click(); });
    await nav; await page.waitForTimeout(1200);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass') || 'null'));
    check('website Home Screen app: Play brings the pass into the game', !!saved && saved.token === token, page.url());
    check('website: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
    await ctx.close();
  }
}
// Release 1.1.1 #48: one friend pass reminder in Grown-ups when a 48-hour pass has 6 hours left; how-to sheet shows the pairing number
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 5 * 3600e3);
  await page.addInitScript(([tok, e]) => { if (!sessionStorage.getItem('s')) { sessionStorage.setItem('s', '1'); localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-NUDG-PASS-2345', kind: '48h', ends_at: e, token: tok })); } }, [token, payload.e]);
  await page.route('**/.netlify/functions/pass-check', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: '48h', ends_at: payload.e, token }) }));
  await page.route('**/.netlify/functions/friend-code', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-ABCD-EFGH-JKMN', link: base + '/g/GIFTABCDEFGHJKMN', use_by: new Date(Date.now() + 9 * 86400e3).toISOString(), state: 'ready' }) }));
  const gu = async () => { if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); } await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)'); const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(600); };
  await page.goto(base + '/play/'); await page.waitForTimeout(800);
  await gu();
  check('reminder: 5 hours left shows one friend pass reminder in Grown-ups', /Your pass ends soon\. Know a family/.test(await page.textContent('#pwGuList')) && await page.isVisible('.pw-gurow[data-a="gift"]'));
  await page.screenshot({ path: path.join(SHOTS, 'gu-friend-reminder-390.png') });
  await page.click('#s-gate [data-go="home"]'); await gu();
  check('reminder: shows once, not on the next visit', !/Your pass ends soon/.test(await page.textContent('#pwGuList')));
  await page.click('#pwHSbtn'); await page.waitForSelector('#pwOvHS:not(.hidden)'); await page.waitForTimeout(400);
  check('how-to sheet: shows no pairing number', !/pairing/i.test(await page.textContent('#pwOvHS')));
  check('reminder and sheet: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Release 1.3 #54: the /g/ tap flag holds the last 4 characters only
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/g/GIFTABCDEFGHJKMN'); await page.waitForTimeout(300);
  await page.evaluate(() => document.addEventListener('click', (e) => e.preventDefault(), true));
  await page.click('#go');
  const flag = await page.evaluate(() => sessionStorage.getItem('mojia.tap'));
  check('#54 /g/ tap flag holds only the last 4 characters, never the full code', !!flag && !/ABCDEFGH|GIFT/.test(flag) && JSON.parse(flag).l === 'JKMN', flag);
  await ctx.close();
}
// Release 1.3 #21 and #22: wording
{
  const pages = ['index.html', 'play/index.html', 'g/index.html', 'r/index.html', 'pass/index.html', 'pass/done/index.html'];
  const hits = pages.filter((f) => /no tracking/i.test(fs.readFileSync(path.join(site, f), 'utf8')));
  check('#21 no page says "No tracking"', hits.length === 0, hits.join(' '));
  const home = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
  check('#21 the safety line sits in the website lede', home.includes('No accounts. No ads. No chat. Nothing collected from your child.</p>'));
  check('#22 FAQ refund sentence', home.includes('Something went wrong? Tell us within 7 days of buying what happened, with the email you used at checkout, and we fix it or refund it.') && !home.includes('we refund the full amount'));
}
// Release 1.3 #16: lost gift code, Cancel and replace from Passes, Gifts
{
  const { ctx, page } = await newPage({ viewport: { width: 390, height: 844 } });
  page.on('dialog', (d) => d.accept());
  await page.route('**/.netlify/functions/admin-login', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"signed_in":true}' }));
  const now = new Date().toISOString(), useBy = new Date(Date.now() + 60 * 864e5).toISOString();
  const gift = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', code_last4: 'QR7T', prefix: 'GIFT', kind: 'forever', source: 'gift', email: null, created_at: now, use_by: useBy, device_limit: 5, status: 'unused', note: 'Aunt Jo', batch: null, devices: 0 };
  const used = { ...gift, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', code_last4: 'ZZ22', status: 'active' };
  const friend = { ...gift, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', code_last4: 'FR13', batch: 'FRIEND', note: null };
  const calls = [];
  await page.route('**/.netlify/functions/admin-api', (r) => { const b = r.request().postDataJSON(); calls.push(b);
    const o = { 'passes.list': { passes: [gift, used, friend] }, 'codes.labels': { labels: [] }, 'codes.replace': { code: 'GIFT-NEWC-ODEA-BC34', pass: { ...gift, id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', code_last4: 'BC34' }, old: { ...gift, status: 'ended', note: 'Aunt Jo · cancelled, replaced by BC34' } } }[b.action] || {};
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) }); });
  await page.goto(base + '/admin/'); await page.waitForSelector('#pList .item');
  check('#16 admin: Cancel and replace shows on an unused gift code only, never on a friend pass (Security R1)', (await page.locator('#pList [data-act="codes.replace"]').count()) === 1 && (await page.locator('.item[data-id="' + gift.id + '"] [data-act="codes.replace"]').count()) === 1);
  await page.click('#pList [data-act="codes.replace"]');
  await page.waitForSelector('#cOut:not([hidden])');
  check('#16 admin: replace sends the old id; the new code shows once with the same settings', calls.some((c) => c.action === 'codes.replace' && c.id === gift.id) && (await page.textContent('#cCode')) === 'GIFT-NEWC-ODEA-BC34' && /Forever · Gift · Note: Aunt Jo/.test(await page.textContent('#cMeta')) && /Replacement code/.test(await page.textContent('#cHead')));
  check('#16 admin: the message names a Forever pass', /free Forever pass/.test(decodeURIComponent(await page.getAttribute('#cSms', 'href'))));
  await page.screenshot({ path: path.join(SHOTS, 'admin-code-replace-390.png'), fullPage: true });
  check('#16 admin: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Release 1.3 #49: a new release reloads the Home Screen app once, only on the home screen
{
  const html = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8');
  const id = (/<meta name="mojia-build" content="([0-9a-f]{16})">/.exec(html) || [])[1];
  const bj = JSON.parse(fs.readFileSync(path.join(site, 'play', 'build.json'), 'utf8'));
  check('#49 the build writes a build id into the game and build.json', !!id && bj.b === id, String(id) + ' ' + JSON.stringify(bj));
  check('#49 build.json is never cached', /\/play\/build\.json\n  Cache-Control: no-store/.test(fs.readFileSync(path.join(site, '_headers'), 'utf8')));
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.demos', 'false'); window.__loads = (Number(sessionStorage.getItem('loads')) || 0) + 1; sessionStorage.setItem('loads', String(window.__loads)); });
  let served = id;
  await page.route('**/play/build.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ b: served }) }));
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => new Promise((res) => { const r = indexedDB.open('mojia-t49', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put('my drawing', 'k'); tx.oncomplete = res; }; }));
  await page.evaluate(() => localStorage.setItem('mojia.t49', 'kept'));
  const show = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  served = 'abcdef0123456789';
  await page.evaluate(() => document.querySelector('[data-go="pattern"]').click()); await page.waitForTimeout(500);
  await page.evaluate(() => { const g = document.querySelector('#glass'); if (g && !g.classList.contains('hidden')) document.querySelector('#gGo').click(); });
  await page.evaluate(() => localStorage.setItem('mojia.x', '1'));
  await show(); await page.waitForTimeout(800);
  check('#49 new build while in a game: no reload yet', (await page.evaluate(() => window.__loads)) === 1 && (await page.evaluate(() => !document.querySelector('#s-pattern').classList.contains('hidden'))));
  const nav = page.waitForEvent('load', { timeout: 6000 }).then(() => true).catch(() => false);
  await page.click('#s-pattern [data-go="home"]');
  check('#49 back on the home screen, the game reloads to the new build', await nav);
  await page.waitForTimeout(500);
  check('#49 reloads once (no loop while the server still says the same new build)', (await page.evaluate(() => window.__loads)) === 2);
  const kept = await page.evaluate(() => new Promise((res) => { const r = indexedDB.open('mojia-t49', 1); r.onsuccess = () => { const q = r.result.transaction('s').objectStore('s').get('k'); q.onsuccess = () => res([q.result, localStorage.getItem('mojia.t49')]); }; }));
  check('#49 drawings (IndexedDB) and saved settings (localStorage) stay through the reload', kept[0] === 'my drawing' && kept[1] === 'kept', JSON.stringify(kept));
  check('#49 no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { window.__loads = (Number(sessionStorage.getItem('loads')) || 0) + 1; sessionStorage.setItem('loads', String(window.__loads)); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  const asked = page.waitForRequest('**/play/build.json', { timeout: 3000 }).then(() => true).catch(() => false);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('#49 returning to the front asks for build.json; same build: no reload', await asked && (await page.waitForTimeout(800), await page.evaluate(() => window.__loads)) === 1);
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.demos', 'false'); window.__loads = (Number(sessionStorage.getItem('loads')) || 0) + 1; sessionStorage.setItem('loads', String(window.__loads)); });
  const html49 = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8'), id49 = (/<meta name="mojia-build" content="([0-9a-f]{16})">/.exec(html49) || [])[1];
  let served49 = id49;
  await page.route('**/play/build.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ b: served49 }) }));
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(800);
  const cv = await page.locator('#canvas').boundingBox(); await page.mouse.click(cv.x + 60, cv.y + 60); await page.waitForTimeout(200);
  served49 = 'abcdef0123456789';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(800);
  check('#49 stamps on the home canvas: no reload until the kid clears them', (await page.evaluate(() => window.__loads)) === 1);
  const nav = page.waitForEvent('load', { timeout: 6000 }).then(() => true).catch(() => false);
  await page.click('#clearHome');
  check('#49 after Clear, the game reloads to the new build', await nav);
  await ctx.close();
}
// Release 1.6 #75 (Brand section 10): "emoji" never in a page title, meta or og/twitter text, manifest, share text lead line or the friend page lead line.
{
  const rd = (f) => fs.readFileSync(path.join(site, f), 'utf8');
  const hits = [];
  const pages = ['index.html', 'play/index.html', 'g/index.html', 'r/index.html', 'pass/index.html', 'pass/done/index.html', 'home-screen/index.html'];
  for (const f of pages) {
    if (!fs.existsSync(path.join(site, f))) continue;
    const h = rd(f);
    const bits = [...h.matchAll(/<title>([^<]*)<\/title>/gi)].map((m) => m[1])
      .concat([...h.matchAll(/<meta\s+(?:name|property)="(?:description|og:[a-z_:]+|twitter:[a-z_:]+)"\s+content="([^"]*)"/gi)].map((m) => m[1]))
      .concat([...h.matchAll(/<p class="eyebrow">([^<]*)<\/p>/gi)].map((m) => m[1]));
    for (const b of bits) if (/emoji/i.test(b)) hits.push(f + ': ' + b);
  }
  for (const f of ['manifest.webmanifest', 'manifest-install.webmanifest']) { const j = JSON.parse(rd(f)); for (const k of ['name', 'short_name', 'description']) if (/emoji/i.test(j[k] || '')) hits.push(f + ' ' + k); }
  const game = rd('play/index.html');
  for (const k of ['GIFT_MSG', 'GIFT7_MSG']) { const m = new RegExp('const ' + k + "='([^']*)'").exec(game); if (!m) hits.push(k + ' missing'); else if (/emoji/i.test(m[1])) hits.push(k); }
  const friend = /<p>([^<]*)<\/p>/.exec(rd('g/index.html'));
  if (!friend || /emoji/i.test(friend[1])) hits.push('g lead line');
  const mail = fs.readFileSync(path.join(ROOT, 'netlify/functions/_lib/email.mjs'), 'utf8');
  const fm = /const fMsg = '([^']*)'/.exec(mail);
  if (!fm || /emoji/i.test(fm[1])) hits.push('email friend message');
  check('1.6 #75 copy sweep: no "emoji" in titles, meta, og, manifests, share text or the friend page lead line', hits.length === 0, hits.join(' | '));
  check('1.6 #75 copy sweep: share text and friend page lead with the brand line', /Picture games for kids 3 and up\. No accounts\. No ads\. No chat\./.test(game) && /<p>Picture games for kids 3 and up\. No accounts\. No ads\. No chat\.<\/p>/.test(rd('g/index.html')));
}
// Release 1.6 #76 (Danny, October 23 and 27; layout November 9): Grown-ups shows less, one price, settings folded.
{
  const guState = (page) => page.evaluate(() => {
    const vis = (e) => !!e && !e.hidden && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const ids = (sel) => [...document.querySelectorAll(sel)].filter(vis).map((e) => e.classList.contains('pw-offer') ? 'offer' : e.dataset.a || 'nudge');
    const txt = document.getElementById('s-gate').innerText;
    return { top: ids('#pwGuList .pw-gutop > *'), mid: ids('#pwGuList .pw-gumid > *'), hs: vis(document.getElementById('pwHS')), sets: vis(document.getElementById('guSetBtn')), setsOpen: vis(document.getElementById('guSets')),
      prices: (txt.match(/\$\d+\.\d\d/g) || []), paidAlready: /Paid already\?/.test(document.getElementById('pwStatus').textContent), footer: /No accounts · No ads · No chat/.test(txt),
      lock: /Grown-ups only/.test(txt), voice: /Voice: /.test(txt), blocks: [...document.querySelectorAll('#s-gate > *')].filter(vis).length };
  });
  const run = async (name, { standalone, day, forever }) => {
    const { ctx, page } = await newPage();
    const { token } = tokenFor('forever');
    if (forever) await page.route('**/.netlify/functions/pass-check', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: 'forever', ends_at: null, token }) }));
    await page.addInitScript(([sa, d, fv, tok]) => {
      if (sa) Object.defineProperty(navigator, 'standalone', { get: () => true });
      if (sessionStorage.getItem('s76')) return; sessionStorage.setItem('s76', '1');
      localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true');
      localStorage.setItem('mojia.freeStart', String(Date.now() - (d - 1) * 864e5 - 60e3)); localStorage.setItem('mojia.a2hsVid', 'true'); localStorage.setItem('mojia.playDays', JSON.stringify(Array.from({ length: d }, (_, i) => 'test-' + (i + 1)))); /* Release 1.7 #82: day d = d play days */
      if (fv) localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-FORE-VERR-2345', kind: 'forever', ends_at: null, token: tok }));
    }, [!!standalone, day, !!forever, token]);
    await page.goto(base + '/play/'); await page.waitForTimeout(600);
    if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); }
    await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)');
    { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
    await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(400);
    const s = await guState(page);
    await page.screenshot({ path: path.join(SHOTS, 'gu-1.6-' + name + '.png'), fullPage: true });
    return { ctx, page, s };
  };
  const common = (s) => s.sets && !s.setsOpen && s.footer && !s.lock && !s.voice;
  let r = await run('safari-day1', { day: 1 });
  check('1.6 #76 Safari day 1: Have a code, Get a pass from $4.99 only, then Photos and Contact us, Home Screen card, Settings closed', JSON.stringify(r.s.top) === '["code","buy"]' && JSON.stringify(r.s.mid) === '["photos","help"]' && r.s.hs && JSON.stringify(r.s.prices) === '["$4.99"]' && common(r.s), JSON.stringify(r.s))
  check('1.6 Legal: the days 1 to 4 row reads Get a pass, from $4.99', /^Get a pass\s*from \$4\.99$/.test((await r.page.textContent('#pwGuList [data-a="buy"]')).trim()));
  // Settings opens the five rows; every switch still works
  await r.page.click('#guSetBtn'); await r.page.waitForTimeout(150);
  const sets = await r.page.evaluate(() => [...document.querySelectorAll('#guSets .row .l')].map((e) => e.textContent));
  check('1.6 #76 Settings opens Voice, Sounds, How-to-play cards, Sound check, Show cards again', JSON.stringify(sets) === '["Voice","Sounds","How-to-play cards","Sound check","Show cards again"]' && (await r.page.getAttribute('#guSetBtn', 'aria-expanded')) === 'true', JSON.stringify(sets));
  const flip = async (id) => { const a = await r.page.getAttribute(id, 'aria-checked'); await r.page.click(id); await r.page.waitForTimeout(100); const b = await r.page.getAttribute(id, 'aria-checked'); await r.page.click(id); await r.page.waitForTimeout(100); return a !== b && (await r.page.getAttribute(id, 'aria-checked')) === a; };
  check('1.6 #76 Settings switches flip: Voice, Sounds, How-to-play cards', (await flip('#swVoice')) && (await flip('#swSound')) && (await flip('#swDemos')));
  await r.page.click('#sndTest'); await r.page.click('#resetDemos');
  check('1.6 #76 Sound check and Show cards again still run', r.page.errors.length === 0, r.page.errors.join(' | '));
  await r.page.click('#s-gate [data-go="home"]'); await r.page.waitForTimeout(300);
  await r.page.click('#lockBtn'); await r.page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await r.page.getAttribute('#pwChoices', 'data-a'); await r.page.click('#pwChoices [data-n="' + ans + '"]'); }
  await r.page.waitForSelector('#s-gate:not(.hidden)');
  check('1.6 #76 Settings is closed again on the next visit', !(await r.page.isVisible('#guSets')));
  await r.ctx.close();
  r = await run('safari-day5', { day: 5 });
  check('1.6 #76 Safari day 5: the offer is the one action with 30 days for $4.99, no Get a pass row, Have a code in the middle', JSON.stringify(r.s.top) === '["offer"]' && JSON.stringify(r.s.mid) === '["gifts","photos","code","help"]' && JSON.stringify(r.s.prices) === '["$4.99"]' && /^30 days for \$4\.99\. Never renews by itself\./.test(await r.page.textContent('#pwGuList .pw-offer')) && r.s.hs && common(r.s), JSON.stringify(r.s));
  await r.page.click('#pwGuList .pw-offerbtn'); await r.page.waitForSelector('#s-ngate:not(.hidden),#s-plans:not(.hidden)');
  if (await r.page.isVisible('#s-ngate')) { const ans = await r.page.getAttribute('#pwChoices', 'data-a'); await r.page.click('#pwChoices [data-n="' + ans + '"]'); await r.page.waitForSelector('#s-plans:not(.hidden)'); }
  const plans = await r.page.evaluate(() => [...document.querySelectorAll('#pwCards .pw-plan')].map((b) => b.dataset.plan + ' ' + b.querySelector('.price').textContent));
  check('1.6 #76 See passes opens the pay screen with Forever $14.99 first', plans[0] === 'life $14.99' && plans[1] === 'pass $4.99', JSON.stringify(plans));
  await r.ctx.close();
  r = await run('safari-forever', { day: 9, forever: true });
  check('1.6 #76 Safari Forever: no price at all, Have a code and Send code on top', JSON.stringify(r.s.top) === '["code","share"]' && r.s.prices.length === 0 && r.s.hs && common(r.s), JSON.stringify(r.s));
  await r.ctx.close();
  r = await run('app-day1', { standalone: true, day: 1 });
  check('1.6 #76 Home Screen app day 1: no Home Screen card, no Paid already line (Have a code sits under the status)', !r.s.hs && !r.s.paidAlready && r.s.top[0] === 'code' && common(r.s), JSON.stringify(r.s));
  const b1 = r.s.blocks; await r.ctx.close();
  r = await run('app-day5', { standalone: true, day: 5 });
  check('1.6 #76 Home Screen app day 5: no Home Screen card, Paid already line back (the offer sits under the status)', !r.s.hs && r.s.paidAlready && r.s.top[0] === 'offer' && JSON.stringify(r.s.prices) === '["$4.99"]' && common(r.s), JSON.stringify(r.s));
  await r.ctx.close();
  r = await run('app-forever', { standalone: true, day: 9, forever: true });
  check('1.6 #76 Home Screen app Forever: no card, no price', !r.s.hs && r.s.prices.length === 0 && common(r.s), JSON.stringify(r.s));
  check('1.6 #76 block count: the Home Screen app shows 5 parts (bar, status, rows, Settings, footer)', b1 === 5 && r.s.blocks === 5, b1 + ' ' + r.s.blocks);
  await r.ctx.close();
}
// Release 1.6 #68 (Danny, October 15; tiers November 9): Match keeps its level on the device, Start over, two harder tiers.
{
  const LOOK = ['😺','😸','😹','😻','😼','😽','🙀','😿','😾','🙈','🙉','🙊','🐵','🐶','🐕','🐩','😀','😃','😄','😁','😆'];
  const mprog = (pg) => pg.evaluate(() => ({ on: document.querySelectorAll('#mprog span.on').length, all: document.querySelectorAll('#mprog span').length, medal: (document.querySelector('#mprog b') || {}).textContent || '', label: document.querySelector('#mprog').getAttribute('aria-label') }));
  const openMatch = async (page) => {
    if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); }
    await page.click('#hgrid [data-go="match"], [data-go="match"]'); await page.waitForSelector('#s-match:not(.hidden)'); await page.waitForTimeout(300);
  };
  const clearBoard = async (page) => {
    const faces = await page.evaluate(() => [...document.querySelectorAll('#mgrid .mt .f')].map((f) => f.textContent));
    const by = {}; faces.forEach((f, i) => (by[f] = by[f] || []).push(i));
    for (const [a, b] of Object.values(by)) { await page.click('#mgrid .mt[data-i="' + a + '"]'); await page.click('#mgrid .mt[data-i="' + b + '"]'); await page.waitForTimeout(760); }
    await page.waitForFunction(() => !document.querySelector('#mgrid .mt.done') && document.querySelector('#mreward').classList.contains('hidden'), null, { timeout: 15000 });
    return faces;
  };
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { if (!sessionStorage.getItem('s68')) { sessionStorage.setItem('s68', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); } });
  await page.goto(base + '/play/'); await page.waitForTimeout(600);
  await openMatch(page);
  check('1.6 #68 a new device starts Match at level 1 with no Start over', (await page.evaluate(() => Number(document.querySelector('#mgrid').dataset.lv))) === 0 && await page.isHidden('#mrestart'));
  await clearBoard(page); await clearBoard(page);
  const saved = await page.evaluate(() => [localStorage.getItem('mojia.matchLv'), JSON.parse(localStorage.getItem('mojia.homeProg') || '{}').match]);
  check('1.6 #68 two cleared boards save level 3 on the device, and the home tile progress updates', saved[0] === '2' && saved[1] && Math.abs(saved[1].frac - 2 / 3) < 0.01, JSON.stringify(saved));
  await page.reload(); await page.waitForTimeout(600);
  await openMatch(page);
  check('1.6 #68 after closing and reopening, Match opens on the same level', (await page.evaluate(() => Number(document.querySelector('#mgrid').dataset.lv))) === 2 && await page.isVisible('#mrestart'));
  { const m = await mprog(page); check('1.6 #68 level marker on level 3: 2 of 3 stars, no medal yet, read as Level 3', m.on === 2 && m.all === 3 && m.medal === '' && m.label === 'Level 3', JSON.stringify(m)); }
  await page.click('#mrestart'); await page.waitForTimeout(200);
  check('1.6 #68 one tap on Start over only asks (a stray tap keeps the level)', (await page.evaluate(() => Number(document.querySelector('#mgrid').dataset.lv))) === 2 && /armed/.test(await page.getAttribute('#mrestart', 'class')));
  await page.click('#mrestart'); await page.waitForTimeout(300);
  check('1.6 #68 a second tap starts over at level 1 and saves it', (await page.evaluate(() => [Number(document.querySelector('#mgrid').dataset.lv), localStorage.getItem('mojia.matchLv')].join())) === '0,0' && await page.isHidden('#mrestart') && (await page.locator('#mgrid .mt').count()) === 6);
  { const m = await mprog(page); check('1.6 #68 level marker after Start over: no stars', m.on === 0 && m.label === 'Level 1', JSON.stringify(m)); }
  // the top level: look-alike faces on a 6x6 board, loops without breaking, Rocket on the home tile
  await page.evaluate(() => localStorage.setItem('mojia.matchLv', '23'));
  await page.reload(); await page.waitForTimeout(600);
  await openMatch(page);
  const faces = await page.evaluate(() => [...document.querySelectorAll('#mgrid .mt .f')].map((f) => f.textContent));
  check('1.6 #68 tier 8: 36 cards, all look-alike faces', faces.length === 36 && faces.every((f) => LOOK.includes(f)), faces.join(''));
  const size = await page.evaluate(() => { const r = document.querySelector('#mgrid .mt').getBoundingClientRect(); return Math.min(r.width, r.height); });
  check('1.6 #68 6x6 cards stay big enough to tap on a phone 390 wide (44 px or more)', size >= 44, String(size));
  await page.screenshot({ path: path.join(SHOTS, 'match-1.6-look-390.png') });
  await clearBoard(page);
  const top = await page.evaluate(() => [Number(document.querySelector('#mgrid').dataset.lv), document.querySelectorAll('#mgrid .mt').length, JSON.parse(localStorage.getItem('mojia.homeProg')).match.medal]);
  check('1.6 #68 the highest level loops: still level 24 with a fresh 6x6 board, Rocket on the home tile', top[0] === 23 && top[1] === 36 && top[2] === 7, JSON.stringify(top));
  { const m = await mprog(page); check('1.6 #68 level marker at the top: the Rocket medal shows', m.medal === '🚀' && m.on === 2, JSON.stringify(m)); }
  await page.click('#s-match [data-go="home"]'); await page.waitForTimeout(400);
  check('1.6 #68 home Match tile names the Rocket', /🚀 Rocket/.test(await page.textContent('#hgrid [data-go="match"]').catch(() => '')) || /🚀/.test(await page.textContent('#home, #s-home').catch(() => '')));
  check('1.6 #68 no page errors', page.errors.length === 0, page.errors.join(' | '));
  await ctx.close();
  // tier 7 (6x6) on an iPad
  const { ctx: c2, page: p2 } = await newPage({ viewport: { width: 820, height: 1180 }, isMobile: false });
  await p2.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.matchLv', '18'); });
  await p2.goto(base + '/play/'); await p2.waitForTimeout(600);
  await openMatch(p2);
  const ip = await p2.evaluate(() => { const r = document.querySelector('#mgrid .mt').getBoundingClientRect(); return [document.querySelectorAll('#mgrid .mt').length, Math.round(Math.min(r.width, r.height))]; });
  check('1.6 #68 tier 7 on an iPad: 36 cards, each 44 px or more', ip[0] === 36 && ip[1] >= 44, JSON.stringify(ip));
  await p2.screenshot({ path: path.join(SHOTS, 'match-1.6-6x6-ipad.png') });
  await c2.close();
}
// Release 1.3: the website and game descriptions count 7 games; the website shows a card for each
{
  const home = fs.readFileSync(path.join(site, 'index.html'), 'utf8'), game = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8');
  check('1.3 wording: no page says five or four games', !/five (emoji )?games|four little/i.test(home + game));
  check('1.3 wording: website and game say seven games', /Seven games\. One happy place\./.test(home) && /seven picture games/.test(game));
  const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base + '/'); await page.waitForTimeout(400);
  const t = await page.evaluate(() => { const cells = [...document.querySelectorAll('.tiles .gcell')]; const names = cells.map((c) => c.querySelector('.gname').textContent); const bg = cells.map((c) => getComputedStyle(c).backgroundColor); const r = cells.map((c) => c.getBoundingClientRect()); let touch = 0; for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) { const near = Math.max(r[i].left - r[j].right, r[j].left - r[i].right) < 30 && Math.max(r[i].top - r[j].bottom, r[j].top - r[i].bottom) < 30; if (near && bg[i] === bg[j]) touch++; } return { names: names.join(','), touch, white: getComputedStyle(cells[4].querySelector('.gname')).color }; });
  check('1.3 website: game cards for all 6 grid games, Share Party and Feelings Faces included', t.names === 'Pattern,Bounce,Match,Parade,Share Party,Feelings Faces', t.names);
  check('1.3 website: same-color rule holds and Share Party text is white', t.touch === 0 && t.white === 'rgb(255, 255, 255)', JSON.stringify(t));
  await page.locator('.tiles').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(SHOTS, 'website-games-1280.png') });
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(200);
  const ov = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  check('1.3 website: no sideways scroll at 390 px', !ov);
  check('1.3 website: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Release 1.3 #49, sturdier check (Danny, October 10): a failed ask on return tries again after 3 seconds;
// a return to the home screen from a game also asks.
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.demos', 'false'); window.__loads = (Number(sessionStorage.getItem('loads')) || 0) + 1; sessionStorage.setItem('loads', String(window.__loads)); });
  let fails = 1, asks = 0;
  await page.route('**/play/build.json', (r) => { asks++; if (fails > 0) { fails--; return r.abort(); } r.fulfill({ status: 200, contentType: 'application/json', body: '{"b":"abcdef0123456789"}' }); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  const nav = page.waitForEvent('load', { timeout: 8000 }).then(() => true).catch(() => false);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('#49 sturdier: the first ask fails (no connection yet), the retry 3 seconds later finds the new build and reloads', await nav && asks === 2, 'asks ' + asks);
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.demos', 'false'); window.__loads = (Number(sessionStorage.getItem('loads')) || 0) + 1; sessionStorage.setItem('loads', String(window.__loads)); });
  const html = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8'), id = (/<meta name="mojia-build" content="([0-9a-f]{16})">/.exec(html) || [])[1];
  let served = id;
  await page.route('**/play/build.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ b: served }) }));
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('[data-go="bounce"]').click()); await page.waitForTimeout(500);
  await page.evaluate(() => { const g = document.querySelector('#glass'); if (g && !g.classList.contains('hidden')) document.querySelector('#gGo').click(); });
  served = 'abcdef0123456789';
  // The home-screen ask runs at most once a minute; move the page clock past the minute since the first ask.
  await page.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 61000; });
  const nav = page.waitForEvent('load', { timeout: 6000 }).then(() => true).catch(() => false);
  await page.click('#s-bounce [data-go="home"]');
  check('#49 sturdier: back on the home screen from a game, the game asks and reloads to the new build (no background trip needed)', await nav && (await page.evaluate(() => window.__loads)) === 2);
  await ctx.close();
}
// Release 1.3 Legal review (October 10): 3 wording changes
{
  const home = fs.readFileSync(path.join(site, 'index.html'), 'utf8'), game = fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8');
  check('1.3 Legal 1: Grown-ups no longer says nothing leaves the phone; the safety line stays', !/leaves your phone/.test(game) && /Nothing collected from your child\.<\/b> Ever\. No names, no photos, no voice\./.test(game));
  check('1.3 Legal 2: FAQ refund sentence ends "we fix it or refund it."', home.includes('and we fix it or refund it.') && !home.includes('make it right'));
  check('1.3 Legal 3: privacy lists game settings and progress, stars and the last scene', home.includes('game settings and progress (sound, voice, how-to cards, stars, the last scene)'));
}
// Release 1.3 #51: a Forever pass from before 1.1.1 (no x) works 30 days from the first 1.3 open, then the pass check renews it
{
  const old = makeTokenPayload({ id: crypto.randomUUID(), kind: 'forever', ends_at: null }, 'staging'); delete old.x;
  const oldTok = signToken(old, PEM), fresh = tokenFor('forever', 0);
  const seed = { code: 'MOJI-OLDF-PASS-2345', kind: 'forever', ends_at: 0, token: oldTok, email_masked: 'p•••@example.com', device_id: 'b'.repeat(32) };
  const { ctx, page } = await newPage();
  await page.addInitScript((s) => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('mojia.pass', JSON.stringify(s)); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.demos', 'false'); } }, seed);
  let online = false;
  await page.route('**/.netlify/functions/pass-check', (r) => online ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: 'forever', ends_at: 0, token: fresh.token }) }) : r.abort());
  const chip = async () => (await page.locator('#s-home [data-chip]').textContent()) || '';
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(900);
  const end = await page.evaluate(() => Number(localStorage.getItem('mojia.oldFvEnd')));
  check('#51 old Forever pass stays on offline and gets a 30-day end on this device', !/\d+:\d\d/.test(await chip()) && Math.abs(end - (Date.now() + 30 * 864e5)) < 60e3, String(end));
  await page.evaluate(() => { localStorage.setItem('mojia.oldFvEnd', String(Date.now() - 1000)); localStorage.setItem('mojia.passCheckAt', String(Date.now())); });
  await page.reload(); await page.click('#splash').catch(() => {}); await page.waitForTimeout(900);
  check('#51 offline past the end date, the old Forever pass turns off (free play)', FREE_CHIP.test((await chip()).trim()), await chip());
  online = true;
  await page.evaluate(() => localStorage.setItem('mojia.passCheckAt', '0'));
  await page.reload(); await page.click('#splash').catch(() => {}); await page.waitForTimeout(1500);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass') || 'null'));
  check('#51 back online, the pass check renews it and Forever turns back on', !!saved && saved.token === fresh.token && !/\d+:\d\d/.test(await chip()), await chip());
  check('#51 no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
// Release 1.1.1 #28 with #42: the game re-checks its saved pass, at most once an hour
{
  const t1 = tokenFor('48h', Date.now() + 2 * 3600e3), t2 = tokenFor('48h', Date.now() + 50 * 3600e3);
  const seed = (tok, kind, e) => ({ code: 'MOJI-CHEK-PASS-2345', kind, ends_at: e, token: tok, email_masked: 'p•••@example.com', device_id: 'a'.repeat(32) });
  const seedInit = (s) => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('mojia.pass', JSON.stringify(s)); } };
  const openGU = async (page) => { if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); } await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)'); const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); await page.waitForSelector('#s-gate:not(.hidden)'); };
  {
    const { ctx, page } = await newPage(); const calls = [];
    await page.addInitScript(seedInit, seed(t1.token, '48h', t1.payload.e));
    await page.route('**/.netlify/functions/pass-check', (r) => { calls.push(r.request().postDataJSON()); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: '48h', ends_at: t2.payload.e, token: t2.token }) }); });
    await page.goto(base + '/play/'); await page.waitForTimeout(1200);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass')));
    check('pass check: sends only the pass token and a device id', calls.length === 1 && Object.keys(calls[0]).sort().join() === 'device_id,token' && calls[0].token === t1.token && /^[0-9a-f]{32}$/.test(calls[0].device_id), JSON.stringify(calls).slice(0, 120));
    check('pass check: Add 48 hours reaches the device; code and email kept', saved.ends_at === t2.payload.e && saved.token === t2.token && saved.code === 'MOJI-CHEK-PASS-2345' && saved.email_masked === 'p•••@example.com');
    await page.reload(); await page.waitForTimeout(900);
    check('pass check: at most once an hour', calls.length === 1);
    await page.evaluate(() => localStorage.setItem('mojia.passCheckAt', String(Date.now() - 2 * 60e3)));
    await openGU(page); await page.waitForTimeout(600);
    check('pass check: opening Grown-ups checks again (once a minute at most)', calls.length === 2);
    check('pass check: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await page.addInitScript(seedInit, seed(t1.token, '48h', t1.payload.e));
    await page.route('**/.netlify/functions/pass-check', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'off', reason: 'refunded' }) }));
    await page.goto(base + '/play/'); await page.waitForTimeout(1200);
    check('pass check: a refund turns the pass off on the device', (await page.evaluate(() => localStorage.getItem('mojia.pass'))) === null);
    check('pass check: the kid sees free play, no error screen', FREE_CHIP.test((await page.locator('#s-home [data-chip]').textContent()).trim()) && page.errors.length === 0);
    await openGU(page);
    check('pass check: Grown-ups says why the pass turned off', /turned off\. It was refunded\./.test(await page.textContent('#pwStatus')));
    await page.screenshot({ path: path.join(SHOTS, 'gu-pass-refunded-390.png') });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage();
    await page.addInitScript(seedInit, seed(t1.token, '48h', t1.payload.e));
    await page.route('**/.netlify/functions/pass-check', (r) => r.abort());
    await page.goto(base + '/play/'); await page.waitForTimeout(1200);
    check('pass check: offline keeps the saved pass', JSON.parse(await page.evaluate(() => localStorage.getItem('mojia.pass'))).token === t1.token && page.errors.length === 0);
    await ctx.close();
  }
  {
    const old = signToken(makeTokenPayload({ id: crypto.randomUUID(), kind: 'forever', ends_at: null }, 'staging', Date.now() - 40 * 86400e3), PEM);
    const fresh = tokenFor('forever');
    for (const online of [false, true]) {
      const { ctx, page } = await newPage();
      await page.addInitScript(seedInit, seed(old, 'forever', 0));
      await page.route('**/.netlify/functions/pass-check', (r) => online ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'on', kind: 'forever', ends_at: 0, token: fresh.token }) }) : r.abort());
      await page.goto(base + '/play/'); await page.waitForTimeout(1500);
      const chip = await page.locator('#s-home [data-chip]').textContent();
      if (online) check('Forever: an expired 30-day token renews on the next check', chip.includes('Forever'), chip);
      else check('Forever: a token past its 30 days stops working offline', !chip.includes('Forever'), chip);
      await ctx.close();
    }
  }
}
// Release 1.1.1 #40: device limit and old links show a clear message with Contact us, never a dead end
for (const [st, title] of [[403, 'This pass is on 5 devices'], [410, 'This link is more than 7 days old']]) {
  const { ctx, page } = await newPage();
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: st, contentType: 'application/json', body: JSON.stringify({ error: 'x' }) }));
  await page.goto(base + '/pass/done/?session_id=cs_test_lim' + st);
  await page.waitForSelector('#dErr:not([hidden])', { timeout: 15000 });
  check('done ' + st + ': ' + title + ', with Contact us', (await page.textContent('#dErrTitle')) === title && await page.isVisible('#dErr [data-contact]'));
  check('done ' + st + ': no grace minutes', (await page.evaluate(() => localStorage.getItem('mojia.grace'))) === null);
  await ctx.close();
}
// Release 1.1.1 #37: a friend pass (or support pass) has no friend pass: no card, no Grown-ups row
{
  const { ctx, page } = await newPage();
  const { token, payload } = tokenFor('48h', Date.now() + 48 * 3600e3);
  let fcalls = 0;
  await page.route('**/.netlify/functions/confirm-session', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-FRND-PASS-2345', kind: '48h', ends_at: payload.e, token, email_masked: '', plan: 'pass' }) }));
  await page.route('**/.netlify/functions/friend-code', (r) => { fcalls++; r.fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ error: 'This pass has no friend pass to give.' }) }); });
  await page.goto(base + '/pass/done/?session_id=cs_test_nofriend');
  await page.waitForSelector('#s-allset:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(600);
  check('no friend pass: All set shows no Give a friend card', fcalls >= 1 && await page.isHidden('#pwOkGift'));
  await page.click('#pwOkBack');
  await page.waitForSelector('#s-home:not(.hidden)');
  await page.click('#lockBtn');
  await page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#s-gate:not(.hidden)');
  await page.waitForTimeout(400);
  check('no friend pass: Grown-ups has no Give a friend row', (await page.locator('.pw-gurow[data-a="gift"]').count()) === 0);
  check('no friend pass: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await newPage();
  const gBodies = [];
  await page.route('**/.netlify/functions/redeem-code', (r) => { gBodies.push(r.request().postDataJSON()); r.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"x"}' }); });
  await page.goto(base + '/g/GIFTABCDEFGHJKMN?c=fair'); await page.waitForTimeout(1500);
  check('/g/ waits for a tap (link previews never turn the pass on)', /\/g\/GIFTABCDEFGHJKMN/.test(page.url()) && !page.reqs.some((u) => u.includes('/r/GIFT')));
  const hop = page.waitForRequest((q) => /\/r\/GIFTABCDEFGHJKMN\?c=fair$/.test(q.url()), { timeout: 5000 });
  await page.click('#go');
  check('/g/ tap opens /r/ with the code and campaign', !!(await hop.catch(() => null)));
  await page.waitForSelector('#rStop:not([hidden])', { timeout: 8000 }).catch(() => null);
  check('#33 /g/ tap counts: /r/ redeems the gift code without a second tap', gBodies.length >= 1 && gBodies[0].code === 'GIFT-ABCD-EFGH-JKMN', JSON.stringify(gBodies));
  const html = fs.readFileSync(path.join(site, 'g', 'index.html'), 'utf8');
  check('/g/ has the preview card tags', /og:image" content="https:\/\/[a-z.]+\/img\/friend-pass-card\.jpg"/.test(html) && /og:title" content="Free days of Mojialand"/.test(html) && fs.existsSync(path.join(site, 'img', 'friend-pass-card.jpg')));
  check('/g/ no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// Release 1.4 #32: free week, gifts from day 3, the day 5 offer, staging test days, redeem carries the free week end
{
  const openGU2 = async (page) => { if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); } await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)'); const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); await page.waitForSelector('#s-gate:not(.hidden)'); };
  const holderEnd = Date.now() + 4 * 864e5;
  const ht = tokenFor('holder', holderEnd);
  const giftBodies = [];
  const { ctx, page } = await newPage();
  await page.addInitScript(() => { if (sessionStorage.getItem('s14')) return; sessionStorage.setItem('s14', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.route('**/.netlify/functions/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"free_days":7,"daily_minutes":3,"new_free_paused":0}' }));
  await page.route('**/.netlify/functions/gifts', (r) => { const b = r.request().postDataJSON(); giftBodies.push(b); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ kind: 'holder', reward_days: 7, cap: 21, token: ht.token, ends_at: ht.payload.e, gifts: [
    { code: 'GIFT-AAAA-BBBB-CCCC', link: base + '/g/GIFTAAAABBBBCCCC', state: 'ready', use_by: new Date(Date.now() + 30 * 864e5).toISOString() },
    { code: 'GIFT-DDDD-EEEE-FFFF', link: base + '/g/GIFTDDDDEEEEFFFF', state: 'used', use_by: new Date(Date.now() + 30 * 864e5).toISOString() },
    { code: 'GIFT-GGGG-HHHH-JJJJ', link: base + '/g/GIFTGGGGHHHHJJJJ', state: 'ready', use_by: new Date(Date.now() + 30 * 864e5).toISOString() }] }) }); });
  await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(500);
  check('1.4 free week: a new device shows 7 free days on the chip and plays with no timer', (await page.locator('#s-home [data-chip]').textContent()).trim() === '⏳ 7d free');
  await page.waitForFunction(() => Number(localStorage.getItem('mojia.freeStart')) > 0, null, { timeout: 5000 }).catch(() => null);
  const fs0 = await page.evaluate(() => Number(localStorage.getItem('mojia.freeStart')));
  check('1.4 free week: the first open time is saved on the device', Math.abs(fs0 - Date.now()) < 60e3);
  await openGU2(page);
  check('1.4 free week: Grown-ups says Free week with the end time and 3 minutes a day after', /Free week/.test(await page.textContent('#pwStatus')) && /3 minutes a day/.test(await page.textContent('#pwStatus')));
  check('1.4 free week: on day 1 the end time 7 days out names the month and day', /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d/.test(await page.textContent('#pwStatus')), (await page.textContent('#pwStatus')).slice(0, 100));
  check('1.4 gifts: no gift row before day 3', (await page.locator('#pwGuList [data-a="gifts"]').count()) === 0);
  check('1.4 staging: test date buttons show on staging hosts', (await page.locator('#pwStatus [data-day]').count()) === 4);
  await page.click('#pwStatus [data-day="3"]'); await page.waitForTimeout(300);
  check('1.4 gifts: day 3 adds Give 3 friends 7 free days to Grown-ups', (await page.locator('#pwGuList [data-a="gifts"]').count()) === 1 && (await page.locator('#pwGuList .pw-offer').count()) === 0);
  await page.click('#pwGuList [data-a="gifts"]'); await page.waitForSelector('#pwGuGift .pw-gift1');
  await page.waitForTimeout(700); await page.screenshot({ path: path.join(SHOTS, 'gifts-sheet-390.png') });
  const sheet = await page.textContent('#pwGuGift');
  check('1.4 gifts: the sheet lists 3 gifts, rewards earned, and never a name', (await page.locator('#pwGuGift .pw-gift1').count()) === 3 && /Bonus days earned: 7 of 21/.test(sheet) && /A friend turned this one on/.test(sheet) && (await page.locator('#pwGuGift [data-g="share"]').count()) === 2, sheet.slice(0, 200));
  check('1.4 gifts: a free-week device asks with no token and sends its free week end', giftBodies.length === 1 && giftBodies[0].token === undefined && typeof giftBodies[0].fv_end === 'number' && /^[0-9a-f]{32}$/.test(giftBodies[0].device_id));
  await page.waitForTimeout(400);
  const sp = await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.pass') || 'null'));
  check('1.4 gifts: the gift holder token from the server is saved on the device', sp && sp.kind === 'holder' && sp.token === ht.token);
  await page.click('#pwOvGift [data-pw-close]');
  await page.click('#pwStatus [data-day="5"]').catch(() => {}); await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'gu-offer-390.png') });
  check('1.4 offer (1.6 #76 one price): day 5 shows the offer in Grown-ups, 30 days for $4.99', /30 days for \$4\.99\. Never renews by itself\./.test(await page.textContent('#pwGuList .pw-offer')) && !/14\.99/.test(await page.textContent('#pwGuList')));
  await page.click('#pwGuList .pw-offerbtn'); await page.waitForSelector('#s-ngate:not(.hidden),#s-plans:not(.hidden)');
  check('1.4 offer: See passes opens the grown-up check, then the pass screen', true);
  await ctx.close();
  // day 8 with no holder: daily minutes
  const { ctx: c2, page: p2 } = await newPage();
  await p2.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.freeStart', String(Date.now() - 7 * 864e5 - 60e3)); });
  let rb = null;
  await p2.route('**/.netlify/functions/redeem-code', (r) => { rb = r.request().postDataJSON(); r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"We could not find that code."}' }); });
  await p2.goto(base + '/play/'); await p2.click('#splash'); await p2.waitForTimeout(500);
  check('1.4 free week: day 8 drops to the daily minutes', /^\d+:\d\d$/.test((await p2.locator('#s-home [data-chip]').textContent()).trim()));
  await openGU2(p2); await p2.click('#pwGuList [data-a="code"]'); await p2.fill('#pwCodeIn', 'GIFT-AAAA-BBBB-CCCC'); await p2.click('#pwCodeGo'); await p2.waitForTimeout(400);
  check('1.4 gifts: Have a code? sends the free week end (a gift adds 7 days after it)', rb && typeof rb.fv_end === 'number' && Math.abs(rb.fv_end - (Date.now() - 60e3)) < 120e3);
  check('1.4: no CSP violations or errors', p2.csp.length === 0 && p2.errors.length === 0, p2.csp.concat(p2.errors).join(' | '));
  await c2.close();
}

// Release 1.7 #82 (Danny, December 11): the free week counts play days: 7 play days within 60 calendar days.
{
  const openGU = async (page) => { if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); } await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)'); const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); await page.waitForSelector('#s-gate:not(.hidden)'); };
  const chip = async (page) => (await page.locator('#s-home [data-chip]').textContent()).trim();
  const giftB = [];
  const dev = async ({ start, days, settings }) => {
    const { ctx, page } = await newPage();
    await page.route('**/.netlify/functions/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(settings || { free_days: 7, free_window_days: 60, daily_minutes: 3, new_free_paused: 0 }) }));
    await page.route('**/.netlify/functions/gifts', (r) => { giftB.push(r.request().postDataJSON()); r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' }); });
    await page.addInitScript(([st, dl]) => { if (sessionStorage.getItem('s82')) return; sessionStorage.setItem('s82', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true');
      if (st != null) localStorage.setItem('mojia.freeStart', String(Date.now() - st * 864e5 - 60e3)); if (dl) localStorage.setItem('mojia.playDays', JSON.stringify(dl)); }, [start, days || null]);
    await page.goto(base + '/play/'); await page.click('#splash'); await page.waitForTimeout(500);
    return { ctx, page };
  };
  const pd = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('mojia.playDays') || 'null'));
  const playGame = async (page) => { await page.evaluate(() => document.querySelector('#s-home [data-go="bounce"]').click()); await page.waitForTimeout(300); await page.evaluate(() => document.querySelector('#s-bounce [data-go="home"]').click()); await page.waitForTimeout(300); };
  // a new device: home alone counts no day; the first game counts today
  let { ctx, page } = await dev({});
  await page.waitForFunction(() => Number(localStorage.getItem('mojia.freeStart')) > 0, null, { timeout: 5000 }).catch(() => null);
  check('1.7 #82 new device: 7 free days on the chip, no play day before a game opens', (await chip(page)) === '⏳ 7d free' && JSON.stringify(await pd(page)) === '[]', JSON.stringify(await pd(page)));
  await playGame(page);
  let L = await pd(page);
  check('1.7 #82 the first game opens today as play day 1; the chip still counts today', Array.isArray(L) && L.length === 1 && (await chip(page)) === '⏳ 7d free', JSON.stringify(L));
  await playGame(page);
  check('1.7 #82 a second game the same day adds nothing', (await pd(page)).length === 1);
  await openGU(page);
  let st = await page.textContent('#pwStatus');
  check('1.7 #82 Grown-ups: Free week, 6 play days left, every game, no limits, the window date, then 3 minutes a day', /Free week6 play days left\. Every game, no limits\./.test(st) && /Unused free days end (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d+\. Then 3 minutes a day\./.test(st), st.slice(0, 160));
  await page.screenshot({ path: path.join(SHOTS, 'gu-1.7-play-days.png') });
  await ctx.close();
  // open on day 1, skip 10 days, open again: 6 play days left
  ({ ctx, page } = await dev({ start: 10, days: ['2026-1-1'] }));
  await openGU(page);
  check('1.7 #82 day 1 then 10 days away: still free, 6 play days left', /6 play days left/.test(await page.textContent('#pwStatus')));
  await page.click('#s-gate [data-go="home"]'); await page.waitForTimeout(300);
  check('1.7 #82 day 1 then 10 days away: the chip shows 6 days before today\'s game', (await chip(page)) === '⏳ 6d free');
  await playGame(page);
  check('1.7 #82 a game on the return day counts it: 2 play days, the chip shows 6 with today', (await pd(page)).length === 2 && (await chip(page)) === '⏳ 6d free');
  await ctx.close();
  // 7 opens on 7 days end the week; the 7th play day stays free all day
  ({ ctx, page } = await dev({ start: 9, days: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }));
  check('1.7 #82 7 play days used: the free week is over, the daily minutes show', /^\d+:\d\d$/.test(await chip(page)));
  await playGame(page);
  check('1.7 #82 a full list never grows', (await pd(page)).length === 7);
  await ctx.close();
  ({ ctx, page } = await dev({ start: 9, days: ['a', 'b', 'c', 'd', 'e', 'f'] }));
  await playGame(page);
  check('1.7 #82 the 7th play day counts in full: still free after the game opens it', (await pd(page)).length === 7 && (await chip(page)) === '⏳ 1d free');
  await openGU(page);
  check('1.7 #82 Grown-ups on the last play day says so', /Today is the last free play day\./.test(await page.textContent('#pwStatus')));
  await ctx.close();
  // 61 calendar days with 3 play days: the window is over
  ({ ctx, page } = await dev({ start: 61, days: ['a', 'b', 'c'] }));
  check('1.7 #82 61 calendar days with 3 play days: the free week is over', /^\d+:\d\d$/.test(await chip(page)));
  await playGame(page);
  check('1.7 #82 after the window no play day is added', (await pd(page)).length === 3);
  await ctx.close();
  // the admin window setting applies
  ({ ctx, page } = await dev({ start: 25, days: ['a', 'b'], settings: { free_days: 7, free_window_days: 20, daily_minutes: 3, new_free_paused: 0 } }));
  await page.reload(); await page.click('#splash'); await page.waitForTimeout(500);
  check('1.7 #82 free_window_days from the admin: 20 days, 25 days in, the free week is over', /^\d+:\d\d$/.test(await chip(page)));
  await ctx.close();
  // devices from before 1.7: mid free week starts with today only; past the old free week stays past it
  ({ ctx, page } = await dev({ start: 3 }));
  L = await pd(page);
  check('1.7 #82 a mid-trial device keeps its days: the list starts with today only', Array.isArray(L) && L.length === 1 && !/^before/.test(L[0]) && (await chip(page)) === '⏳ 7d free', JSON.stringify(L));
  await openGU(page);
  check('1.7 #82 the mid-trial device shows 6 play days left (it had 4 calendar days left before)', /6 play days left/.test(await page.textContent('#pwStatus')));
  await ctx.close();
  ({ ctx, page } = await dev({ start: 8 }));
  L = await pd(page);
  check('1.7 #82 a device past its old free week stays past it (list seeded full)', Array.isArray(L) && L.length === 7 && L.every((x) => /^before-1\.7-/.test(x)) && /^\d+:\d\d$/.test(await chip(page)), JSON.stringify(L));
  await ctx.close();
  // the offer: 5 play days, or 30 calendar days, whichever comes first
  const offer = async (start, days) => { const r = await dev({ start, days }); await openGU(r.page); const n = await r.page.locator('#pwGuList .pw-offer').count(); await r.ctx.close(); return n === 1; };
  check('1.7 #82 offer: 4 play days on calendar day 10, no offer', !(await offer(9, ['a', 'b', 'c', 'd'])));
  check('1.7 #82 offer: 5 play days on calendar day 6, the offer shows', await offer(5, ['a', 'b', 'c', 'd', 'e']));
  check('1.7 #82 offer: 2 play days on calendar day 31, the offer shows', await offer(30, ['a', 'b']));
  // fv_end: an estimate of the day the list fills, one play day per calendar day from today, never past the window
  ({ ctx, page } = await dev({ start: 3, days: ['a', 'b'] }));
  await openGU(page);
  const fv = await page.evaluate(() => { const t = new Date(); t.setHours(0, 0, 0, 0); return t.getTime(); });
  giftB.length = 0;
  await page.evaluate(() => { const b = document.querySelector('#pwGuList [data-a="gifts"]'); if (b) b.click(); }); await page.waitForTimeout(600);
  check('1.7 #82 gifts get fv_end = start of today + 5 play days left', giftB.length === 1 && Math.abs(giftB[0].fv_end - (fv + 5 * 864e5)) < 2 * 3600e3, JSON.stringify(giftB[0] && giftB[0].fv_end) + ' vs ' + (fv + 5 * 864e5));
  check('1.7 #82: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
}

// Release 1.7 #81 (Danny, December 11): after a sign scan, a calm home strip leads grown-ups to the Home Screen card.
{
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  const DESK = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
  const shares = [];
  const open81 = async ({ ua, url, standalone, desk, day }) => {
    const { ctx, page } = await newPage(desk ? { userAgent: ua, isMobile: false, hasTouch: false, viewport: { width: 1280, height: 900 } } : { userAgent: ua });
    await page.addInitScript(([sa, d]) => { if (sa) Object.defineProperty(navigator, 'standalone', { get: () => true });
      navigator.share = (o) => { window.__shared = (window.__shared || []).concat([o]); return Promise.resolve(); };
      if (sessionStorage.getItem('s81')) return; sessionStorage.setItem('s81', '1'); localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); if (d) localStorage.setItem('mojia.signHSday', JSON.stringify(d)); }, [!!standalone, day || '']);
    await page.goto(base + (url || '/play/?c=spot07')); await page.click('#splash'); await page.waitForTimeout(400);
    return { ctx, page };
  };
  const game = async (page) => { await page.evaluate(() => document.querySelector('#s-home [data-go="bounce"]').click()); await page.waitForTimeout(300); };
  const home = async (page) => { await page.evaluate(() => document.querySelector('#s-bounce [data-go="home"]').click()); await page.waitForTimeout(300); };
  const strip = (page) => page.isVisible('#pwSignHS');
  let { ctx, page } = await open81({ ua: UA });
  check('1.7 #81 sign scan: the label leaves the address; no strip before a game', !/c=spot07/.test(page.url()) && !(await strip(page)));
  await game(page);
  check('1.7 #81 never inside a game', !(await page.isVisible('#pwSignHS')));
  await home(page);
  check('1.7 #81 iPhone Safari after a game on a sign session: the strip shows on home', await strip(page) && /Grown-ups: take Mojialand home/.test(await page.textContent('#pwSignHS')));
  const st81 = await page.textContent('#pwSignHS');
  check('1.7 #81 the strip shows no price and no outside link', !/\$|\d+\.\d\d/.test(st81) && (await page.locator('#pwSignHS a').count()) === 0);
  await page.screenshot({ path: path.join(SHOTS, 'sign-strip-390.png') });
  await page.click('#pwSignGo'); await page.waitForSelector('#s-ngate:not(.hidden)');
  check('1.7 #81 Grown-ups opens the number question first, the card stays hidden', await page.isHidden('#pwOvSign'));
  const wrong = await page.evaluate(() => { const a = document.querySelector('#pwChoices').dataset.a; return [...document.querySelectorAll('#pwChoices .pw-choice')].find((b) => b.dataset.n !== a).dataset.n; });
  await page.click('#pwChoices [data-n="' + wrong + '"]'); await page.waitForTimeout(600);
  check('1.7 #81 the gate holds on a wrong answer', await page.isVisible('#s-ngate') && await page.isHidden('#pwOvSign'));
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#pwOvSign:not(.hidden)');
  const card = await page.textContent('#pwOvSign');
  check('1.7 #81 card: Take Mojialand home, the line, the iPhone video, 4 steps, Send the link to myself, Not now; no price', /Take Mojialand home/.test(card) && /Add it to your Home Screen\. Free days you have not used wait for you, up to 60 days from the first game\./.test(card) && await page.isVisible('#pwSignVidWrap') && /a2hs-iphone\.mp4/.test(await page.getAttribute('#pwSignVid source', 'src')) && (await page.locator('#pwOvSign .pw-steps > div').count()) === 4 && await page.isVisible('#pwSignSend') && /Not now/.test(card) && !/\$/.test(card));
  await page.waitForTimeout(500); await page.screenshot({ path: path.join(SHOTS, 'sign-card-390.png') });
  await page.click('#pwSignSend'); await page.waitForTimeout(200);
  const sh = await page.evaluate(() => window.__shared || []);
  check('1.7 #81 Send the link to myself shares the plain /play/ address: no token, no label, no code', sh.length === 1 && sh[0].url === base + '/play/' && !/restore|c=|code|spot/i.test(JSON.stringify(sh[0])), JSON.stringify(sh));
  await page.click('#pwSignNo'); await page.waitForTimeout(300);
  check('1.7 #81 Not now closes the card and returns home; the strip is gone for the day', await page.isVisible('#s-home') && await page.isHidden('#pwOvSign') && !(await strip(page)));
  await game(page); await home(page);
  check('1.7 #81 once per scan: no strip after the next game', !(await strip(page)));
  await page.evaluate(() => document.querySelector('#lockBtn').click()); await page.waitForSelector('#s-ngate:not(.hidden)');
  { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); }
  await page.waitForSelector('#s-gate:not(.hidden)'); await page.waitForTimeout(300);
  check('1.7 #81 the regular Grown-ups gear never opens the sign card', await page.isHidden('#pwOvSign'));
  check('1.7 #81: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  await ctx.close();
  // a new scan the same day: at most once a day
  const today = await (async () => { const r = await open81({ ua: UA, url: '/play/' }); const d = await r.page.evaluate(() => { const t = new Date(); if (t.getHours() < 4) t.setDate(t.getDate() - 1); return t.getFullYear() + '-' + (t.getMonth() + 1) + '-' + t.getDate(); }); await r.ctx.close(); return d; })();
  ({ ctx, page } = await open81({ ua: UA, day: today }));
  await game(page); await home(page);
  check('1.7 #81 at most once a day: a second scan the same day shows no strip', !(await strip(page)));
  await ctx.close();
  ({ ctx, page } = await open81({ ua: UA, day: '2020-1-1' }));
  await game(page); await home(page);
  check('1.7 #81 a scan on a later day shows the strip again', await strip(page));
  await page.click('#pwSignX'); await page.waitForTimeout(200);
  check('1.7 #81 the X closes the strip for the day', !(await strip(page)) && (await page.evaluate(() => JSON.parse(localStorage.getItem('mojia.signHSday')))) === today);
  await ctx.close();
  // never on a plain visit, a campaign that is not a sign, the Home Screen app, or a computer
  for (const [name, o] of [['a plain visit', { ua: UA, url: '/play/' }], ['a campaign label that is not a sign', { ua: UA, url: '/play/?c=mi-troy-lib-sep' }], ['the Home Screen app', { ua: UA, standalone: true }], ['a desktop browser', { ua: DESK, desk: true }]]) {
    ({ ctx, page } = await open81(o));
    await game(page); await home(page);
    check('1.7 #81 no strip on ' + name, !(await strip(page)));
    await ctx.close();
  }
}

// Release 1.4 #32 (Danny's staging test, Oct 12): an ended 48-hour pass gets the 3 gifts, not the old friend row
{
  const openGU3 = async (page) => { if (await page.isVisible('#splash')) { await page.click('#splash'); await page.waitForTimeout(400); } await page.click('#lockBtn'); await page.waitForSelector('#s-ngate:not(.hidden)'); const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); await page.waitForSelector('#s-gate:not(.hidden)'); };
  const old = tokenFor('48h', Date.now() - 2 * 864e5);
  const run = tokenFor('48h', Date.now() + 20 * 3600e3);
  for (const [label, t] of [['ended', old], ['running', run]]) {
    const { ctx, page } = await newPage();
    const gb = [];
    await page.addInitScript(([tok, e]) => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); localStorage.setItem('mojia.pass', JSON.stringify({ code: 'MOJI-OLDP-ASSX-2345', kind: '48h', ends_at: e, token: tok })); localStorage.setItem('mojia.freeStart', String(Date.now() - 2 * 864e5 - 60e3)); }, [t.token, t.payload.e]);
    await page.route('**/.netlify/functions/friend-code', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 'GIFT-FRND-AAAA-BBBB', link: base + '/r/X', state: 'ready', use_by: new Date(Date.now() + 9 * 864e5).toISOString() }) }));
    await page.route('**/.netlify/functions/pass-check', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
    await page.route('**/.netlify/functions/gifts', (r) => { gb.push(r.request().postDataJSON()); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ kind: '48h', reward_days: 0, cap: 21, gifts: [] }) }); });
    await page.goto(base + '/play/');
    await openGU3(page); await page.waitForTimeout(700);
    const gifts = await page.locator('#pwGuList [data-a="gifts"]').count(), oldRow = await page.locator('#pwGuList [data-a="gift"]').count();
    if (label === 'ended') {
      check('1.4 gifts: an ended 48-hour pass on day 3 shows Give 3 friends, not the old 48-hour row', gifts === 1 && oldRow === 0, gifts + '/' + oldRow);
      await page.click('#pwGuList [data-a="gifts"]'); await page.waitForTimeout(500);
      check('1.4 gifts: an ended 48-hour pass asks for gifts with its own token', gb.length === 1 && gb[0].token === t.token);
      await page.click('#pwOvGift [data-pw-close]').catch(() => null); await page.waitForTimeout(300);
      await page.click('#pwGuList [data-a="buy"]'); await page.waitForSelector('#s-ngate:not(.hidden)'); { const ans = await page.getAttribute('#pwChoices', 'data-a'); await page.click('#pwChoices [data-n="' + ans + '"]'); } await page.waitForSelector('#s-plans:not(.hidden)');
      const up = await page.textContent('#s-plans [data-plan="up"]');
      check('1.4 (Danny Oct 12, B): Forever after an ended 48-hour pass shows $13.49', /\$13\.49/.test(up) && !/\$10\.00/.test(up), up);
    } else {
      check('1.4 gifts: a running 48-hour pass keeps its old friend row only', gifts === 0 && oldRow === 1, gifts + '/' + oldRow);
      const row = await page.textContent('#pwGuList [data-a="up"]');
      check('1.4 (Danny Oct 12, B): Upgrade to Forever on a running 48-hour pass shows $13.49', /\$13\.49/.test(row), row);
    }
    await ctx.close();
  }
}

// Release 1.4 (Legal M5): during a pause, a new device saves no free week start; the week starts after the pause
{
  const { ctx, page } = await newPage();
  let paused = 1;
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.route('**/.netlify/functions/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ free_days: 7, daily_minutes: 3, new_free_paused: paused }) }));
  await page.goto(base + '/play/'); await page.waitForTimeout(2000);
  const during = await page.evaluate(() => localStorage.getItem('mojia.freeStart'));
  paused = 0;
  await page.reload(); await page.waitForTimeout(2500);
  const after = await page.evaluate(() => Number(localStorage.getItem('mojia.freeStart')));
  check('1.4 Legal M5: no free week start saved during a pause; the week starts on the first open after', during === null && Math.abs(after - Date.now()) < 60e3, String(during) + ' / ' + after);
  await ctx.close();
}

// Release 1.4 #14: service worker saves /play/ for offline play; build.json and api calls never saved.
{
  const swSrc = fs.readFileSync(path.join(site, 'play', 'sw.js'), 'utf8');
  const bid = (/mojia-build" content="([0-9a-f]{16})"/.exec(fs.readFileSync(path.join(site, 'play', 'index.html'), 'utf8')) || [])[1];
  check('1.4 #14 sw: build stamps the same build id into the service worker', !!bid && swSrc.includes("'" + bid + "'") && !swSrc.includes('__MOJIA_BUILD__'));
  const hb = parseHeaders(site); const hdr = (p) => { const h = {}; for (const b of hb) if (matches(b.path, p)) Object.assign(h, b.h); return h; };
  check('1.4 #14 headers: sw.js no-cache, build.json no-store, logos a week, admin and /r/ never cached, game CSP allows its worker', hdr('/play/sw.js')['Cache-Control'] === 'no-cache' && hdr('/play/build.json')['Cache-Control'] === 'no-store' && /max-age=604800/.test(hdr('/logo/icon-180.png')['Cache-Control']) && hdr('/admin/')['Cache-Control'] === 'no-store' && hdr('/r/X')['Cache-Control'] === 'no-store' && /worker-src 'self'/.test(hdr('/play/')['Content-Security-Policy']));
  const { ctx, page } = await newPage({ serviceWorkers: 'allow' });
  await page.addInitScript(() => { localStorage.setItem('mojia.demos', 'false'); localStorage.setItem('mojia.welcomed', 'true'); });
  await page.goto(base + '/play/');
  const ready = await page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then((r) => r.scope), new Promise((r) => setTimeout(() => r(''), 8000))]));
  check('1.4 #14 sw: the game registers its worker with scope /play/ only', /\/play\/$/.test(ready), ready);
  await page.waitForTimeout(500);
  const saved = await page.evaluate(async () => { const out = []; for (const k of await caches.keys()) { const c = await caches.open(k); for (const r of await c.keys()) out.push(new URL(r.url).pathname); } return out; });
  check('1.4 #14 sw: saves the game page and fonts, never build.json, api, pass, admin or code links', saved.includes('/play/') && saved.includes('/fonts/nunito-latin.woff2') && !saved.some((u) => /build\.json|^\/api\/|^\/pass\/|^\/admin\/|^\/r\/|^\/g\/|netlify/.test(u)), JSON.stringify(saved));
  await ctx.setOffline(true);
  await page.goto(base + '/play/?restore=abc').catch(() => null);
  const off = await page.evaluate(() => ({ b: (document.querySelector('meta[name="mojia-build"]') || {}).content, ok: !!document.body && document.body.innerHTML.length > 1000 })).catch(() => ({}));
  check('1.4 #14 sw: offline, the game still opens from the saved copy', off.ok && off.b === bid, JSON.stringify(off));
  const bj = await page.evaluate(() => fetch('/play/build.json', { cache: 'no-store' }).then(() => 'answered', () => 'failed'));
  check('1.4 #14 sw: offline, build.json fails (never served from the saved copy)', bj === 'failed');
  await ctx.setOffline(false);
  globalThis.HOST_PAUSED = true;
  await page.goto(base + '/play/').catch(() => null);
  globalThis.HOST_PAUSED = false;
  const paused = await page.evaluate(() => ({ b: (document.querySelector('meta[name="mojia-build"]') || {}).content, txt: /Site not available/.test(document.body.textContent) })).catch(() => ({}));
  check('1.4 #14 sw: host paused (503), the game opens from the saved copy', paused.b === bid && !paused.txt, JSON.stringify(paused));
  // Release 1.5 #66: a family in a blocked country with a saved copy sees the blocked page, never the saved game
  globalThis.GEO_BLOCKED = true;
  await page.goto(base + '/play/').catch(() => null);
  globalThis.GEO_BLOCKED = false;
  const blk = await page.evaluate(() => ({ b: (document.querySelector('meta[name="mojia-build"]') || {}).content || '', t: document.body.textContent })).catch(() => ({}));
  check('1.5 #66 sw: a 451 shows the blocked page, not the saved game', !blk.b && /not available in your country/.test(blk.t || ''), JSON.stringify(blk).slice(0, 160));
  await ctx.close();
}

// Release 1.5 #66: the blocked page in blocked countries and regions
{
  const { ctx, page } = await newPage();
  const pings = [];
  await page.route('**/api/ping', (r) => { pings.push(r.request().postData()); r.fulfill({ status: 204 }); });
  globalThis.GEO_BLOCKED = true;
  const statuses = [];
  for (const p of ['/', '/play/', '/pass/', '/pass/done/', '/r/ABCD', '/g/ABCD']) { const r = await page.goto(base + p).catch(() => null); statuses.push(r ? r.status() : 0); }
  await page.waitForTimeout(300);
  const info = await page.evaluate(() => ({ t: document.body.innerText.trim(), links: document.querySelectorAll('a,button,form,input').length, h: document.documentElement.innerHTML }));
  check('1.5 #66 every page answers 451 with the blocked page', statuses.every((x) => x === 451), statuses.join(','));
  check('1.5 #66 blocked page: the approved line only, no links, buttons or prices', info.t === 'Mojialand is not available in your country.' && info.links === 0 && !/\$|price|pass/i.test(info.t), info.t);
  check('1.5 #66 blocked page: no CSP violations or errors', page.csp.length === 0 && page.errors.length === 0, page.csp.concat(page.errors).join(' | '));
  check('1.5 #66 blocked page: one count per visit, {e:"blocked"} and nothing else', pings.length === 1 && pings[0] === '{"e":"blocked"}', JSON.stringify(pings));
  globalThis.GEO_BLOCKED = false;
  const ok = await page.goto(base + '/play/');
  check('1.5 #66 outside the list the game opens as before', ok.status() === 200);
  const hdrs = fs.readFileSync(path.join(site, '_headers'), 'utf8');
  check('1.5 #66 headers: blocked page never cached, never indexed', /\/blocked\/\*\n  Content-Security-Policy: [^\n]*connect-src 'self'[^\n]*\n  X-Frame-Options: DENY\n  Cache-Control: no-store\n  X-Robots-Tag: noindex/.test(hdrs));
  await ctx.close();
}

await browser.close();
A.srv.close(); B.srv.close();
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' browser checks passed');
process.exit(failed.length ? 1 : 0);
