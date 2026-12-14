'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMock } = require('./mock-meta-llm');
const { build } = require('../src/index');
const { withPage } = require('../src/pages');
const { prettyDate } = require('../src/hours');
const bc = require('../src/booking-confirm');

const SECRET = 'test_app_secret';
const HOOK = 'hook-secret';
const PAGE = '102622881557025';
const CAVITE = '1237499962773846';
const FORM = 'https://jmagscutomerform.netlify.app/';
const ORIGIN = 'https://jmagscutomerform.netlify.app';
const cfg = { appSecret: SECRET, bookingFormUrl: FORM, pageId: PAGE };

async function setup(extraEnv = {}) {
  const mock = await startMock({});
  const env = {
    PORT: '0', VERIFY_TOKEN: 'v', APP_SECRET: SECRET, APP_ID: '1', PAGE_ID: PAGE,
    PAGE_ACCESS_TOKEN: 'T', GRAPH_API_BASE: mock.base, LLM_BASE_URL: `${mock.base}/v1`,
    LLM_API_KEY: 'k', LLM_MODEL: 'm', BOT_ENABLED: 'true', BATCH_WINDOW_MS: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'jmags-bk-')), LOG_LEVEL: 'silent',
    NETLIFY_WEBHOOK_SECRET: HOOK, PAGE_SWITCH_CACHE_MS: '0',
    SUPABASE_URL: mock.base, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', ...extraEnv,
  };
  const app = build(env);
  app.llm.sleep = async () => {};
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const webhook = async (payload) => {
    const raw = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
    await fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: raw });
    await new Promise((r) => setImmediate(r));
    await app.bot.idle();
  };
  const submit = (body, origin = ORIGIN) => fetch(`${base}/booking/submitted`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
  const close = async () => { await app.bot.idle(); app.server.close(); await mock.close(); };
  return { app, mock, base, webhook, submit, close };
}

let n = 0;
const text = (psid, t) => ({ object: 'page', entry: [{ id: PAGE, time: Date.now(), messaging: [{ sender: { id: psid }, recipient: { id: PAGE }, timestamp: Date.now(), message: { mid: `bk.${++n}`, text: t } }] }] });
const referral = (psid, ref) => ({ object: 'page', entry: [{ id: PAGE, time: Date.now(), messaging: [{ sender: { id: psid }, recipient: { id: PAGE }, timestamp: Date.now(), referral: { ref, source: 'SHORTLINK', type: 'OPEN_THREAD' } }] }] });
const sentTexts = (mock) => mock.calls.messages.map((m) => m.message && m.message.text).filter(Boolean);

test('ref is signed and cannot be forged', () => {
  const ref = bc.makeRef(cfg, '2468013579');
  assert.equal(bc.readRef(cfg, ref), '2468013579');
  assert.equal(bc.readRef(cfg, ref.replace(/^2/, '3')), '');
  assert.equal(bc.readRef(cfg, '2468013579.AAAAAAAAAAAAAAAA'), '');
  assert.equal(bc.readRef({ ...cfg, appSecret: 'other' }, ref), '');
});

test('booking form links carry a signed psid, page, and token', () => {
  const out = bc.personalizeFormUrls(cfg, `Fill up po dito: ${FORM} salamat`, '111222333', 'sanpablo');
  const link = out.match(/https:\/\/\S+/)[0];
  const u = new URL(link);
  assert.equal(u.searchParams.get('psid'), '111222333');
  assert.equal(u.searchParams.get('page'), 'sanpablo');
  assert.deepEqual(bc.readToken(cfg, u.searchParams.get('token')), { psid: '111222333', page: 'sanpablo' });
  assert.equal(bc.readRef(cfg, u.searchParams.get('ref')), '111222333');
  assert.match(out, / salamat$/);
  assert.equal(bc.personalizeFormUrls(cfg, 'walang link', '111222333'), 'walang link');
  const cav = new URL(bc.personalizeFormUrls(cfg, FORM, '111222333', 'cavite'));
  assert.equal(cav.searchParams.get('page'), 'cavite');
  assert.deepEqual(bc.readToken(cfg, cav.searchParams.get('token')), { psid: '111222333', page: 'cavite' });
});

test('token binds one PSID to one Page and a bare PSID is rejected', () => {
  const token = bc.makeToken(cfg, '2468013579', 'cavite');
  assert.deepEqual(bc.readToken(cfg, token), { psid: '2468013579', page: 'cavite' });
  assert.equal(bc.readToken(cfg, token.replace('cavite', 'sanpablo')), null);
  assert.equal(bc.readToken({ ...cfg, appSecret: 'other' }, token), null);
  assert.equal(bc.identityFrom(cfg, { token, psid: '9999999999', page: 'cavite' }).error, 'bad messenger token');
  assert.equal(bc.identityFrom(cfg, { psid: '2468013579', page: 'cavite' }).error, 'bad messenger token');
  const link = new URL(bc.bookingFormLink(cfg, '2468013579', 'sanpablo'));
  assert.equal(link.searchParams.get('page'), 'sanpablo');
  assert.equal(link.searchParams.get('psid'), '2468013579');
});

test('YES and NO messages name the service, the date, and staff', () => {
  const when = prettyDate('2026-11-12');
  const yes = bc.confirmText('Maria Santos', 'yes', '2026-11-12');
  assert.equal(yes, regularText('Maria Santos', when));
  assert.equal(bc.confirmText('Maria Santos', 'yes', ''), regularText('Maria Santos'));
  assert.match(bc.confirmText('Maria Santos', 'yes', ''), /kayo ng "REGULAR SERVICE"/);
  assert.doesNotMatch(yes, /technician/i);
  const no = bc.confirmText('Maria Santos', 'no', '2026-11-12');
  assert.equal(no, `Salamat po sa booking, Maria Santos! 😊 Priority service po kayo (+P1,000) sa ${when}, mauuna po kayo sa line-up. Paki-reply po ng AGREE para ma-confirm.`);
  assert.doesNotMatch(no, /technician/i);
  assert.equal(bc.confirmText('', 'yes'), regularText(''));
  assert.equal(bc.agreeAckText('no'), 'Salamat po, confirmed na po ang booking ninyo.');
  assert.equal(bc.bookingKind({ willingToWait: 'yes', service: 'PRIORITY' }), 'yes');
  assert.equal(bc.bookingKind({ service: 'PRIORITY (+P1,000)' }), 'no');
  assert.equal(bc.bookingKind({ service: 'REGULAR' }), 'yes');
});

test('AGREE detection', () => {
  for (const ok of ['AGREE', 'agree po', 'Agree!', 'ok agree', 'I agree', 'agreed 👍']) assert.equal(bc.isAgree(ok), true, ok);
  for (const no of ['hindi ako agree', 'agree ba kayo sa presyo?', 'magkano po', '']) assert.equal(bc.isAgree(no), false, no);
});

test('m.me referral round-trip keeps name and choice', () => {
  const ref = bc.referralRef('Juan dela Cruz', 'no');
  assert.ok(ref.length <= 250);
  assert.match(ref, /^BK_N_[A-Za-z0-9_-]+$/);
  assert.deepEqual(bc.parseReferralRef(ref), { wait: 'no', name: 'Juan dela Cruz' });
  assert.equal(bc.parseReferralRef('ADS_123'), null);
});

test('form submit with ref sends the NO message on Messenger, AGREE confirms', async () => {
  const s = await setup();
  try {
    const psid = '5550001111';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const ref = bc.makeRef(s.app.cfg, psid);
    const res = await s.submit({ ref, name: 'Ana Reyes', wait: 'no', bookingId: 'BK-77', pdate: '11/10/26' });
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    const body = await res.json();
    assert.equal(body.sent, true);
    let texts = sentTexts(s.mock);
    assert.equal(texts.length, 1);
    assert.match(texts[0], /Salamat po sa booking, Ana Reyes/);
    assert.match(texts[0], /Priority service po kayo \(\+P1,000\) sa Martes, Nov 10/);
    assert.doesNotMatch(texts[0], /technician/i);
    const t = s.app.bot.store.thread(psid);
    assert.equal(t.awaitingAgree, true);
    assert.equal(t.bookingPriority, true);
    assert.equal(t.bookingDone, true);

    // Duplicate submit within 10 minutes is not sent twice.
    const again = await (await s.submit({ ref, name: 'Ana Reyes', wait: 'no', bookingId: 'BK-77', pdate: '11/10/26' })).json();
    assert.equal(again.sent, false);

    await s.webhook(text(psid, 'AGREE po'));
    texts = sentTexts(s.mock);
    assert.equal(texts.length, 2);
    assert.equal(texts[1], 'Salamat po, confirmed na po ang booking ninyo.');
    assert.equal(t.bookingConfirmed, true);
    assert.equal(t.awaitingAgree, false);
    assert.equal(t.bookingStaffOnly, true);
    assert.equal(s.mock.calls.llm.length, 0, 'AGREE never goes to the AI');
    await s.webhook(text(psid, 'magkano po'));
    assert.equal(sentTexts(s.mock).length, 2, 'staff own the chat after the confirm');
    assert.equal(s.mock.calls.llm.length, 0);
  } finally { await s.close(); }
});

test('a form with no signed ref does not message whoever opens Messenger', async () => {
  const s = await setup();
  try {
    s.app.cfg.botEnabled = true;
    s.mock.state.botSwitches = [
      { page_key: 'sanpablo', enabled: false },
      { page_key: 'cavite', enabled: false },
    ];
    const body = await (await s.submit({ name: 'Pedro', wait: 'yes' })).json();
    assert.equal(body.sent, false);
    assert.equal(body.messengerUrl, '');
    const ref = bc.referralRef('Pedro', 'yes');
    await s.webhook(referral('7770002222', ref));
    await s.webhook(text('7770002222', 'hello po'));
    assert.equal(sentTexts(s.mock).length, 0);
  } finally { await s.close(); }
});

test('form submit rejects a missing answer and a foreign origin', async () => {
  const s = await setup();
  try {
    assert.equal((await s.submit({ name: 'X' })).status, 400);
    assert.equal((await s.submit({ wait: 'yes' }, 'https://evil.example')).status, 403);
    assert.equal(sentTexts(s.mock).length, 0);
  } finally { await s.close(); }
});

test('bot-sent booking form link carries the customer ref', async () => {
  const s = await setup();
  try {
    const psid = '8880003333';
    await s.app.bot.send(psid, `Paki-fill up po: ${FORM}`, { ops: true });
    const [sent] = sentTexts(s.mock);
    const link = sent.match(/https:\/\/\S+/)[0];
    const u = new URL(link);
    assert.equal(bc.readRef(s.app.cfg, u.searchParams.get('ref')), psid);
    assert.equal(u.searchParams.get('psid'), psid);
    assert.equal(u.searchParams.get('page'), 'sanpablo');
    assert.deepEqual(bc.readToken(s.app.cfg, u.searchParams.get('token')), { psid, page: 'sanpablo' });
    assert.equal(s.app.bot.store.thread(psid).bookingFormSent, true);
  } finally { await s.close(); }
});

test('phone match is one stored customer mobile, or nothing', () => {
  const threads = {
    a: { history: [{ role: 'user', content: '09171234567 po' }] },
    b: { history: [{ role: 'assistant', content: '09170000000' }] },
  };
  assert.equal(bc.matchMobile(threads, '0917 123 4567').key, 'a');
  threads.c = { history: [{ role: 'user', content: 'number 09171234567' }] };
  assert.equal(bc.matchMobile(threads, '09171234567').status, 'many');
  assert.equal(bc.matchJobMobile([
    { phone: '09170000000', psid: '55' },
    { phone: '+639170000000', psid: '55' },
  ], '09170000000'), '55');
  assert.equal(bc.matchJobMobile([
    { phone: '09170000000', psid: '55' },
    { mobile: '09170000000', psid: '66' },
  ], '09170000000'), '');
});

test('outside-window Graph errors are recognized and other errors are not', () => {
  assert.equal(bc.outsideWindowError({ message: 'Graph POST failed: 400 (#10) This message is sent outside of allowed window' }), true);
  assert.equal(bc.outsideWindowError({ body: { error: { code: 551, message: 'unavailable' } } }), true);
  assert.equal(bc.outsideWindowError({ body: { error: { error_subcode: 2018278 } } }), true);
  assert.equal(bc.outsideWindowError({ message: 'Graph POST failed: 500 oops' }), false);
});

function jws(raw, secret = HOOK, claims = {}) {
  const body = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'netlify', sha256: hash, ...claims })).toString('base64url');
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function submission(fields, id = 'sub-1') {
  return JSON.stringify({ id, form_name: 'booking', data: fields });
}

async function postHook(s, raw, headers = {}, key = '') {
  const url = key ? `${s.base}/booking/netlify?key=${encodeURIComponent(key)}` : `${s.base}/booking/netlify`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw,
  });
  return { status: res.status, body: await res.json() };
}

test('Netlify webhook rejects a bad signature and a missing secret', async () => {
  const s = await setup();
  try {
    const raw = submission({ name: 'Ana', willingToWait: 'yes', pdate: '2026-11-12' });
    const bad = await postHook(s, raw, { 'X-Webhook-Signature': jws('other-body') });
    assert.equal(bad.status, 401);
    s.app.cfg.netlifyWebhookSecret = '';
    const open = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(open.status, 401);
    assert.equal(sentTexts(s.mock).length, 0);
    const health = await (await fetch(`${s.base}/health`)).json();
    assert.equal(health.bookingWebhook, 'missing');
  } finally { await s.close(); }
});

test('signed webhook sends one Regular message, retries do not, and a later question stays quiet', async () => {
  const s = await setup();
  try {
    const psid = '5551112222';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const token = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const raw = submission({
      name: 'Maria Santos', willingToWait: 'yes', service: 'REGULAR', pdate: '2026-11-12',
      psid, page: 'sanpablo', token,
    }, 'sub-yes');
    const first = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(first.status, 200);
    assert.equal(first.body.sent, true);
    assert.equal(sentTexts(s.mock)[0], regularText('Maria Santos', prettyDate('2026-11-12')));
    const again = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(again.body.sent, false);
    assert.equal(again.body.reason, 'already sent');
    assert.equal(sentTexts(s.mock).length, 1);
    const other = submission({
      name: 'Maria Santos', willingToWait: 'yes', pdate: '2026-11-12', psid, page: 'sanpablo', token,
    }, 'sub-yes-2');
    const resubmit = await postHook(s, other, { Authorization: `Bearer ${HOOK}` });
    assert.equal(resubmit.body.sent, false);
    assert.equal(sentTexts(s.mock).length, 1);
    await s.webhook(text(psid, 'AGREE'));
    assert.equal(sentTexts(s.mock).at(-1), 'Salamat po, confirmed na po ang booking ninyo.');
    await s.webhook(text(psid, 'ano na po'));
    assert.equal(sentTexts(s.mock).length, 2);
    assert.equal(s.mock.calls.llm.length, 0);
    assert.equal(s.app.bot.store.thread(psid).bookingConfirmed, true);
    assert.equal(s.app.bot.store.thread(psid).bookingStaffOnly, true);
  } finally { await s.close(); }
});

test('Botcake "Magpa-Book na" link (ref=bc_<psid>) sends the confirm only to a chat that was sent the form', async () => {
  const s = await setup();
  try {
    assert.equal(bc.readUnsignedRef('bc_5551113333'), '5551113333');
    assert.equal(bc.readUnsignedRef('bc_12'), '');
    assert.equal(bc.refShape(s.app.cfg, 'bc_5551113333'), 'botcake');
    assert.equal(bc.refShape(s.app.cfg, 'junk'), 'unknown');
    const psid = '5551113333';
    const t = s.app.bot.store.thread(psid);
    t.lastUserTs = Date.now();
    t.lastStaffFormEchoAt = Date.now() - 60 * 1000;
    const raw = submission({
      name: 'Rosa Cruz', willingToWait: 'no', service: 'PRIORITY', pdate: '2026-11-12', ref: `bc_${psid}`,
    }, 'sub-bc');
    const ok = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(ok.body.sent, true);
    assert.equal(s.mock.calls.messages.at(-1).recipient.id, psid);
    assert.equal(sentTexts(s.mock).length, 1);

    // A chat the bot never sent the form to: nothing is sent, staff are flagged.
    const stranger = '5551114444';
    s.app.bot.store.thread(stranger).lastUserTs = Date.now();
    const raw2 = submission({ name: 'X', willingToWait: 'yes', pdate: '2026-11-12', ref: `bc_${stranger}` }, 'sub-bc-2');
    const no = await postHook(s, raw2, { 'X-Webhook-Signature': jws(raw2) });
    assert.equal(no.body.sent, false);
    assert.equal(no.body.reason, 'botcake link not matched to a recent chat');

    // Form sent too long ago: not trusted.
    const old = '5551115555';
    const ot = s.app.bot.store.thread(old);
    ot.lastUserTs = Date.now();
    ot.lastBotcakeEchoAt = Date.now() - 8 * 86400 * 1000;
    const raw3 = submission({ name: 'Y', willingToWait: 'yes', pdate: '2026-11-12', ref: `bc_${old}` }, 'sub-bc-3');
    const stale = await postHook(s, raw3, { 'X-Webhook-Signature': jws(raw3) });
    assert.equal(stale.body.sent, false);
    assert.equal(sentTexts(s.mock).length, 1);
  } finally { await s.close(); }
});

test('Botcake bc_ link works on the Cavite Page too, using the Cavite token', async () => {
  const s = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  try {
    const psid = '5551117777';
    const at = Date.now();
    // Customer writes to Cavite, then Botcake sends its "Magpa-Book na" flow there (a Page echo).
    await s.webhook({ object: 'page', entry: [{ id: CAVITE, time: at, messaging: [{ sender: { id: psid }, recipient: { id: CAVITE }, timestamp: at, message: { mid: `bk.${++n}`, text: 'pa book po' } }] }] });
    await s.webhook({ object: 'page', entry: [{ id: CAVITE, time: at + 1000, messaging: [{ sender: { id: CAVITE }, recipient: { id: psid }, timestamp: at + 1000, message: { mid: `bk.${++n}`, is_echo: true, app_id: 556376998159104, text: 'Magpa-Book na' } }] }] });
    const before = s.mock.calls.pages.length;
    const raw = submission({ name: 'Cora', willingToWait: 'yes', service: 'REGULAR', pdate: '2026-11-12', ref: `bc_${psid}` }, 'sub-bc-cav');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    const hit = s.mock.calls.pages.slice(before).find((p) => p.kind === 'message' && p.token === 'CAV-TOKEN');
    assert.ok(hit, 'Cavite Page token was not used');
    assert.match(hit.path, new RegExp(CAVITE));
    assert.equal(s.mock.calls.pages.slice(before).some((p) => p.kind === 'message' && p.token === 'T'), false);
  } finally { await s.close(); }
});

test('webhook still sends when the Page switch and BOT_ENABLED are off', async () => {
  const s = await setup();
  try {
    const psid = '5551113333';
    s.app.cfg.botEnabled = false;
    s.mock.state.switchFail = true;
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const token = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const raw = submission({
      name: 'Liza', willingToWait: 'no', service: 'PRIORITY (+P1,000)', pdate: '2026-11-13',
      psid, page: 'sanpablo', token,
    }, 'sub-off');
    const out = await postHook(s, raw, { 'X-Webhook-Secret': HOOK });
    assert.equal(out.body.sent, true);
    assert.match(sentTexts(s.mock)[0], /Priority service po kayo \(\+P1,000\)/);
    assert.match(sentTexts(s.mock)[0], /staff|mauuna po/i);
    await s.webhook(text(psid, 'AGREE po'));
    assert.equal(sentTexts(s.mock).length, 2);
    assert.equal(s.app.bot.store.thread(psid).bookingConfirmed, true);
    await s.webhook(text(psid, 'hello po'));
    assert.equal(sentTexts(s.mock).length, 2);
  } finally { await s.close(); }
});

test('outside 24h is flagged once and not sent', async () => {
  const s = await setup();
  try {
    const psid = '5551114444';
    const t = s.app.bot.store.thread(psid);
    t.lastUserTs = Date.now() - 48 * 3600 * 1000;
    let notices = 0;
    s.app.bot.notifyStaff = async () => { notices += 1; };
    const token = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const raw = submission({
      name: 'Nestor', willingToWait: 'yes', pdate: '2026-11-12', psid, page: 'sanpablo', token,
    }, 'sub-old');
    const first = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(first.body.sent, false);
    assert.equal(first.body.reason, 'outside 24h window');
    assert.equal(sentTexts(s.mock).length, 0);
    assert.equal(t.bookingNeedsStaff, true);
    assert.equal(notices, 1);
    const second = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(second.body.sent, false);
    assert.equal(notices, 1);
    t.lastUserTs = Date.now();
    const third = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(third.body.sent, true);
    assert.equal(sentTexts(s.mock).length, 1);
  } finally { await s.close(); }
});

test('Cavite token sends with the Cavite Page token, and a missing Cavite token does not borrow San Pablo', async () => {
  const live = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  try {
    const psid = '5551115555';
    const cav = live.app.cfg.pages.find((p) => p.key === 'cavite');
    await withPage(cav, () => { live.app.bot.store.thread(psid).lastUserTs = Date.now(); });
    const token = bc.makeToken(live.app.cfg, psid, 'cavite');
    const raw = submission({
      name: 'Cely', willingToWait: 'yes', pdate: '2026-11-12', psid, page: 'cavite', token,
    }, 'sub-cav');
    const out = await postHook(live, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    const hit = live.mock.calls.pages.find((p) => p.kind === 'message' && p.token === 'CAV-TOKEN');
    assert.ok(hit, 'Cavite Page token was not used');
    assert.match(hit.path, new RegExp(CAVITE));
    assert.equal(live.mock.calls.pages.some((p) => p.kind === 'message' && p.token === 'T'), false);
  } finally { await live.close(); }

  const bare = await setup();
  try {
    const psid = '5551116666';
    const cav = bare.app.cfg.pages.find((p) => p.key === 'cavite');
    await withPage(cav, () => { bare.app.bot.store.thread(psid).lastUserTs = Date.now(); });
    const token = bc.makeToken(bare.app.cfg, psid, 'cavite');
    const raw = submission({
      name: 'Cely', willingToWait: 'yes', pdate: '2026-11-12', psid, page: 'cavite', token,
    }, 'sub-cav-empty');
    const out = await postHook(bare, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, false);
    assert.equal(out.body.reason, 'no page token');
    assert.equal(sentTexts(bare.mock).length, 0);
    cav.token = 'CAV-LATER';
    const later = await postHook(bare, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(later.body.sent, true);
    assert.ok(bare.mock.calls.pages.some((p) => p.kind === 'message' && p.token === 'CAV-LATER'));
  } finally { await bare.close(); }
});

test('a forged token or a matching phone does not get a message', async () => {
  const s = await setup();
  try {
    const psid = '5551117777';
    const t = s.app.bot.store.thread(psid);
    t.lastUserTs = Date.now();
    t.history.push({ role: 'user', content: 'mobile ko 09181234567', ts: Date.now() });
    const good = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const forged = `${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`;
    const bad = submission({
      name: 'Ria', willingToWait: 'yes', pdate: '2026-11-12', mobile: '09181234567',
      psid, page: 'sanpablo', token: forged,
    }, 'sub-forged');
    const rejected = await postHook(s, bad, { 'X-Webhook-Signature': jws(bad) });
    assert.equal(rejected.body.sent, false);
    assert.equal(rejected.body.reason, 'bad messenger token');
    assert.equal(sentTexts(s.mock).length, 0);

    const plain = submission({
      name: 'Ria', willingToWait: 'no', pdate: '2026-11-14', mobile: '09181234567',
    }, 'sub-phone');
    const ok = await postHook(s, plain, {}, HOOK);
    assert.equal(ok.body.sent, false);
    assert.equal(ok.body.reason, 'waiting for messenger identity');
    assert.equal(sentTexts(s.mock).length, 0);
    const settled = await endPairWindow(s);
    assert.match(settled.map((row) => row.reason || '').join(' '), /Booking needs staff/);
    assert.equal(sentTexts(s.mock).length, 0);
    assert.notEqual(s.app.bot.store.thread(psid).bookingSource, 'phone');
  } finally { await s.close(); }
});

test('a stored job phone does not receive the confirm', async () => {
  const s = await setup();
  try {
    const psid = '5551120000';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    s.app.bot.store.data.ops.jobs.push({ id: 'J1', phone: '09175550000', psid, customerName: 'Job Person' });
    const raw = submission({
      name: 'Job Person', willingToWait: 'yes', pdate: '2026-11-12', mobile: '09175550000',
    }, 'sub-job');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, false);
    assert.equal(out.body.reason, 'waiting for messenger identity');
    assert.equal(sentTexts(s.mock).length, 0);
    const settled = await endPairWindow(s);
    assert.match(settled.map((row) => row.reason || '').join(' '), /Booking needs staff/);
    assert.equal(sentTexts(s.mock).length, 0);
  } finally { await s.close(); }
});

test('two chats with the same mobile are not messaged', async () => {
  const s = await setup();
  try {
    for (const id of ['5551118881', '5551118882']) {
      const t = s.app.bot.store.thread(id);
      t.lastUserTs = Date.now();
      t.history.push({ role: 'user', content: '09190001111', ts: Date.now() });
    }
    const raw = submission({ name: 'Duo', willingToWait: 'yes', pdate: '2026-11-12', mobile: '09190001111' }, 'sub-duo');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, false);
    assert.equal(out.body.reason, 'waiting for messenger identity');
    assert.equal(sentTexts(s.mock).length, 0);
    const settled = await endPairWindow(s);
    assert.match(settled.map((row) => row.reason || '').join(' '), /Booking needs staff/);
    assert.equal(sentTexts(s.mock).length, 0);
    const listed = await fetch(`${s.base}/admin/booking-confirms`);
    assert.equal(listed.status, 401);
  } finally { await s.close(); }
});

test('admin booking link is signed and another form name is ignored', async () => {
  const s = await setup();
  try {
    s.app.cfg.adminToken = 'adm';
    const denied = await fetch(`${s.base}/admin/booking-link?psid=2468013579&page=cavite`);
    assert.equal(denied.status, 401);
    const res = await fetch(`${s.base}/admin/booking-link?psid=2468013579&page=cavite`, {
      headers: { Authorization: 'Bearer adm' },
    });
    const body = await res.json();
    assert.equal(body.page, 'cavite');
    assert.deepEqual(bc.readToken(s.app.cfg, new URL(body.url).searchParams.get('token')), { psid: '2468013579', page: 'cavite' });
    const raw = JSON.stringify({ id: 'other', form_name: 'contact', data: { name: 'X', willingToWait: 'yes' } });
    const ignored = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(ignored.body.reason, 'ignored form');
    assert.equal(sentTexts(s.mock).length, 0);
  } finally { await s.close(); }
});

test('the browser confirm and the webhook do not send two messages for one booking', async () => {
  const s = await setup();
  try {
    const psid = '5551119999';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const ref = bc.makeRef(s.app.cfg, psid);
    const token = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const browser = await s.submit({ ref, name: 'Ana Reyes', wait: 'no', bookingId: 'BK-90' });
    assert.equal((await browser.json()).sent, false);
    assert.equal(sentTexts(s.mock).length, 0);
    const raw = submission({
      name: 'Ana Reyes', willingToWait: 'no', pdate: '2026-11-12', psid, page: 'sanpablo', token,
    }, 'sub-both');
    const hook = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(hook.body.sent, true);
    assert.match(sentTexts(s.mock)[0], /sa Huwebes, Nov 12/);
    const again = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(again.body.sent, false);
    assert.equal(sentTexts(s.mock).length, 1);
  } finally { await s.close(); }
});

test('confirm goes only to the submitter and does not turn any switch on', async () => {
  const s = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN', BATCH_WINDOW_MS: '0' });
  try {
    s.app.cfg.botEnabled = false;
    s.mock.state.botSwitches = [
      { page_key: 'sanpablo', enabled: false },
      { page_key: 'cavite', enabled: false },
    ];
    const psid = '5551130001';
    const other = '5551130002';
    const caviteCustomer = '5551130003';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const token = bc.makeToken(s.app.cfg, psid, 'sanpablo');
    const raw = submission({
      name: 'Only One', willingToWait: 'yes', pdate: '2026-11-12',
      psid, page: 'sanpablo', token, mobile: '09170000000',
    }, 'sub-only');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    assert.equal(s.mock.calls.messages[0].recipient.id, psid);
    assert.equal(s.app.cfg.botEnabled, false);
    assert.deepEqual(s.mock.state.botSwitches.map((row) => row.enabled), [false, false]);

    await s.webhook(text(psid, 'AGREE po'));
    assert.equal(sentTexts(s.mock).length, 2);
    assert.equal(s.mock.calls.messages[1].recipient.id, psid);
    const thread = s.app.bot.store.thread(psid);
    assert.equal(thread.bookingConfirmed, true);
    assert.equal(thread.bookingStaffOnly, true);
    assert.equal(s.app.cfg.botEnabled, false);
    assert.deepEqual(s.mock.state.botSwitches.map((row) => row.enabled), [false, false]);

    s.app.cfg.botEnabled = true;
    await s.webhook(text(other, 'magkano po'));
    await s.webhook({
      object: 'page',
      entry: [{
        id: CAVITE,
        time: Date.now(),
        messaging: [{
          sender: { id: caviteCustomer },
          recipient: { id: CAVITE },
          timestamp: Date.now(),
          message: { mid: `bk.cav.${Date.now()}`, text: 'hello po' },
        }],
      }],
    });
    await s.webhook(text(psid, 'ano na po'));
    assert.equal(sentTexts(s.mock).length, 2);
    assert.equal(s.mock.calls.llm.length, 0);
    assert.ok((s.mock.calls.switches || []).length >= 1);
    assert.ok((s.mock.calls.switches || []).every((call) => call.method === 'GET'));

    s.app.bot.switches.cache = null;
    s.app.bot.switches.cacheMs = 0;
    s.mock.state.botSwitches = [
      { page_key: 'sanpablo', enabled: true },
      { page_key: 'cavite', enabled: true },
    ];
    assert.equal(await s.app.bot.send(psid, 'Auto status po', { ops: true }), false);
    assert.equal(sentTexts(s.mock).length, 2);
    await s.webhook(text(other, 'hello po'));
    const replies = s.mock.calls.messages.map((m) => m.recipient.id);
    assert.deepEqual(replies.slice(0, 2), [psid, psid]);
    assert.ok(replies.slice(2).includes(other));
    assert.equal(replies.includes(psid) ? replies.filter((id) => id === psid).length : 0, 2);
    assert.equal(replies.includes(caviteCustomer), false);
  } finally { await s.close(); }
});

function echo(psid, body, pageId = PAGE, appId = '999') {
  return {
    object: 'page',
    entry: [{
      id: pageId,
      time: Date.now(),
      messaging: [{
        sender: { id: pageId },
        recipient: { id: psid },
        timestamp: Date.now(),
        message: { mid: `echo.${++n}`, is_echo: true, app_id: appId, text: body },
      }],
    }],
  };
}
const confirmMsgs = (mock) => mock.calls.messages.filter((m) => m.message && /Salamat po sa (booking|Pag fill up)/.test(m.message.text));
function regularText(name, date) {
  const who = name ? `, ${name}` : '';
  const when = date ? ` sa ${date}` : '';
  return `Salamat po sa Pag fill up ng booking${who}! 😊\n\nNasa line up po kayo${when} ng "REGULAR SERVICE" ibig sabihin available po kayo anytime? Hintayin na lang po tumawag ang staff namin anytime 9AM-5PM sa araw na iyon. Paki-reply po ng AGREE para ma-confirm.\n\nMaraming salamat! HAPPY to SERVE you all 😊`;
}
const SAVED_REPLY = 'Hello Mam/Sir eto po ang schedule form niyo para ma book na po kayo paki click ng link sa ibaba at fill upan para sa details salamat po 😊';
const personalMsgs = (mock) => mock.calls.messages.filter((m) => m.message && String(m.message.text).startsWith('👇 Booking link po ninyo:'));
async function endPairWindow(s) {
  const start = s.app.bot.now();
  s.app.bot.now = () => start + bc.PAIR_WINDOW_MS + 50;
  return s.app.bot.flushBookingPairs();
}
async function shortLinkTarget(shortUrl) {
  const res = await fetch(shortUrl);
  assert.equal(res.status, 200);
  const html = await res.text();
  const found = html.match(/location\.replace\((.*)\)/);
  assert.ok(found, html.slice(0, 200));
  return new URL(JSON.parse(found[1]));
}

test('a form notification and a browser confirm pair in either order', async () => {
  const noticeFirst = await setup();
  const notes = [];
  noticeFirst.app.bot.log.info = (...a) => notes.push(a.map(String).join(' '));
  try {
    const psid = '4882959418499161';
    noticeFirst.app.bot.store.thread(psid).lastUserTs = Date.now();
    const raw = submission({
      name: 'Jhon Michael Angelo Guinto', mobile: '09170009161', willingToWait: 'yes', pdate: '11/11/26',
    }, 'sub-order-notice');
    const held = await postHook(noticeFirst, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(held.body.sent, false);
    assert.equal(held.body.reason, 'waiting for messenger identity');
    assert.equal(confirmMsgs(noticeFirst.mock).length, 0);
    bc.firstSkip(noticeFirst.app.store, 'sub:sub-order-notice', 'Booking needs staff: sanpablo ··9161 Someone', Date.now());
    const ref = bc.makeRef(noticeFirst.app.cfg, psid);
    const browser = await noticeFirst.submit({ ref, name: 'Jhon Michael Angelo Guinto', wait: 'yes', bookingId: 'BK-order' });
    assert.equal((await browser.json()).sent, true);
    assert.equal(confirmMsgs(noticeFirst.mock)[0].message.text, regularText('Jhon Michael Angelo Guinto', prettyDate('2026-11-11')));
    assert.equal(confirmMsgs(noticeFirst.mock)[0].recipient.id, psid);
    assert.ok(notes.some((line) => line.includes('paired with notice') && line.includes('9161') && !line.includes(psid)));
  } finally { await noticeFirst.close(); }

  const identFirst = await setup();
  try {
    const psid = '5550006278';
    identFirst.app.bot.store.thread(psid).lastUserTs = Date.now();
    const ref = bc.makeRef(identFirst.app.cfg, psid);
    const browser = await identFirst.submit({ ref, name: 'Mark Ivan', wait: 'yes', bookingId: 'BK-ident' });
    const waited = await browser.json();
    assert.equal(waited.sent, false);
    assert.equal(waited.reason, 'waiting for form date');
    const raw = submission({
      name: 'Mark Ivan', willingToWait: 'yes', pdate: '11/10/26',
    }, 'sub-order-ident');
    const out = await postHook(identFirst, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    assert.equal(confirmMsgs(identFirst.mock)[0].recipient.id, psid);
    assert.match(confirmMsgs(identFirst.mock)[0].message.text, /sa Martes, Nov 10/);
    const quiet = identFirst.mock.calls.messages.length;
    await endPairWindow(identFirst);
    assert.equal(identFirst.mock.calls.messages.length, quiet);
  } finally { await identFirst.close(); }

  const dateNever = await setup();
  try {
    const psid = '5550004419';
    dateNever.app.bot.store.thread(psid).lastUserTs = Date.now();
    const ref = bc.makeRef(dateNever.app.cfg, psid);
    const browser = await dateNever.submit({ ref, name: 'Liza Ramos', wait: 'yes' });
    assert.equal((await browser.json()).sent, false);
    const settled = await endPairWindow(dateNever);
    assert.equal(settled[0].sent, true);
    assert.equal(confirmMsgs(dateNever.mock)[0].message.text, regularText('Liza Ramos'));
    assert.match(confirmMsgs(dateNever.mock)[0].message.text, /kayo ng "REGULAR SERVICE"/);
  } finally { await dateNever.close(); }
});

test('a short link still confirms the chat when the form notification has no token', async () => {
  const s = await setup();
  const notes = [];
  s.app.bot.log.info = (...a) => notes.push(a.map(String).join(' '));
  try {
    const psid = '4882959418499161';
    s.app.bot.store.thread(psid).lastUserTs = Date.now();
    const ref = bc.makeRef(s.app.cfg, psid);
    const browser = await s.submit({ ref, name: 'Jhon Michael Angelo Guinto', wait: 'yes', bookingId: 'BK-short' });
    assert.equal((await browser.json()).sent, false);
    const raw = submission({
      name: 'Jhon Michael Angelo Guinto', mobile: '09170009161', willingToWait: 'yes', pdate: '11/11/26',
    }, 'sub-short-token');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    const confirm = confirmMsgs(s.mock).at(-1);
    assert.equal(confirm.recipient.id, psid);
    assert.equal(confirm.message.text, regularText('Jhon Michael Angelo Guinto', prettyDate('2026-11-11')));
    assert.ok(notes.some((line) => line.includes('token=absent matched browser confirm') && line.includes('9161') && !line.includes(psid)));
    assert.equal(notes.some((line) => /token=v1|ref=4882959418499161/.test(line)), false);

    const otherRef = bc.makeRef(s.app.cfg, psid);
    await s.submit({ ref: otherRef, name: 'Ana Cruz', wait: 'yes' });
    const before = s.mock.calls.messages.length;
    const rawOther = submission({
      name: 'Pedro Reyes', willingToWait: 'yes', pdate: '11/11/26',
    }, 'sub-short-other');
    const missed = await postHook(s, rawOther, { 'X-Webhook-Signature': jws(rawOther) });
    assert.equal(missed.body.sent, false);
    assert.equal(s.mock.calls.messages.length, before);
  } finally { await s.close(); }
});

test('BOOKING_SHORT_LINK sends /b/<code> and old codes still open', async () => {
  // The Main Page sends the staff link through Botcake (see the Main test below), so the
  // signed-link path is exercised on the Cavite Page.
  const s = await setup({ BOOKING_SHORT_LINK: 'true', CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  try {
    s.app.cfg.publicBaseUrl = s.base;
    const cav = s.app.cfg.pages.find((p) => p.key === 'cavite');
    const psid = '5550004420';
    await withPage(cav, () => s.app.bot.store.addTurn(psid, 'user', 'hello po', Date.now()));
    await s.webhook(echo(psid, SAVED_REPLY, CAVITE));
    const url = personalMsgs(s.mock)[0].message.text.slice('👇 Booking link po ninyo: '.length);
    assert.match(url, /\/b\/[A-Za-z0-9]{8}$/);
    const parsed = await shortLinkTarget(url);
    assert.deepEqual(bc.readToken(s.app.cfg, parsed.searchParams.get('token')), { psid, page: 'cavite' });
  } finally { await s.close(); }
});

test('on the Main Page the staff saved reply goes through Botcake, never the old Meta app', async () => {
  const s = await setup();
  const warns = [];
  s.app.bot.log.warn = (...a) => warns.push(a.map(String).join(' '));
  try {
    const psid = '5550004421';
    s.app.cfg.botEnabled = false;
    s.app.bot.store.addTurn(psid, 'user', 'hello po', Date.now());
    await s.webhook(echo(psid, SAVED_REPLY));
    assert.equal(personalMsgs(s.mock).length, 0, 'no link through the old Meta app');
    assert.ok(warns.some((w) => w.includes('Main staff booking link: authorized integration not configured')));
  } finally { await s.close(); }
});

test('the saved-reply phrase matches after normalizing case, spaces, punctuation, and emoji', () => {
  const phrases = { bookingLinkTriggerPhrases: ['eto po ang schedule form niyo'] };
  assert.equal(bc.textHasFormLink(SAVED_REPLY, cfg), false);
  assert.equal(bc.textHasLinkTrigger(SAVED_REPLY, phrases), true);
  assert.equal(bc.textHasLinkTrigger('ETO   PO ang schedule-form niyo!!!', phrases), true);
  assert.equal(bc.textHasLinkTrigger('thanks po', phrases), false);
  assert.equal(bc.textIsStaffFormSignal(bc.personalFormLinkText(`${FORM}?token=abc`), { ...phrases, bookingFormUrl: FORM }), false);
});

test('Main Page: when Botcake stays silent after the staff draft, the booking flow is sent once', async () => {
  const s = await setup();
  const calls = [];
  let failNext = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/functions/v1/jmags-staff-booking-link')) {
      calls.push(JSON.parse(opts.body));
      if (failNext > 0) { failNext--; return new Response(JSON.stringify({ ok: false, error: 'delivery_not_verified' }), { status: 502 }); }
      return new Response(JSON.stringify({ ok: true, sent: true, format: 'flow' }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  try {
    s.app.cfg.supabaseUrl = 'https://fhjarnogglakehaztbbj.supabase.co';
    s.app.cfg.bookingBotcakeWaitMs = 400;
    s.app.cfg.bookingBotcakeRetryMs = 0;
    s.app.cfg.botEnabled = false;
    const settle = async () => { await Promise.allSettled([...(s.app.bot.botcakeBackups || [])]); };

    // Botcake answered right after the staff message: no backup.
    const answered = '5550004431';
    s.app.bot.store.addTurn(answered, 'user', 'hello po', Date.now());
    await s.webhook(echo(answered, SAVED_REPLY));
    const later = echo(answered, 'Magpa-Book na', PAGE, '556376998159104');
    later.entry[0].messaging[0].timestamp = Date.now() + 1000;
    await s.webhook(later);
    await settle();
    assert.equal(calls.length, 0);

    // Botcake stayed silent: one backup flow, through Botcake, never the old Meta app.
    const silent = '5550004432';
    s.app.bot.store.addTurn(silent, 'user', 'hello po', Date.now());
    await s.webhook(echo(silent, SAVED_REPLY));
    await settle();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { purpose: 'staff_booking_link', page_id: PAGE, psid: silent });
    assert.equal(personalMsgs(s.mock).length, 0);

    // Same chat again within 10 minutes: not sent twice.
    await s.webhook(echo(silent, SAVED_REPLY));
    await settle();
    assert.equal(calls.length, 1);

    // A failed send is retried once.
    const flaky = '5550004434';
    s.app.bot.store.addTurn(flaky, 'user', 'hello po', Date.now());
    failNext = 1;
    await s.webhook(echo(flaky, SAVED_REPLY));
    await settle();
    assert.equal(calls.filter((c) => c.psid === flaky).length, 2);
    assert.equal(s.app.store.data.botcakePending[flaky], undefined);

    // A restart during the wait: the saved check is finished at startup; a stale one is dropped.
    const before = calls.length;
    s.app.store.data.botcakePending = {
      5550004435: { staffAt: Date.now() - 5000, dueAt: Date.now() },
      5550004436: { staffAt: Date.now() - 20 * 60 * 1000, dueAt: Date.now() - 19 * 60 * 1000 },
    };
    s.app.bot.staffBookingLinksInFlight = new Set();
    assert.equal(s.app.bot.resumeBotcakeBackups(), 1);
    await settle();
    assert.deepEqual(calls.slice(before).map((c) => c.psid), ['5550004435']);
    assert.deepEqual(s.app.store.data.botcakePending, {});

    // The switch BOOKING_BOTCAKE_BACKUP=false turns the backup off.
    s.app.cfg.bookingBotcakeBackup = false;
    const off = '5550004433';
    s.app.bot.store.addTurn(off, 'user', 'hello po', Date.now());
    await s.webhook(echo(off, SAVED_REPLY));
    await settle();
    assert.equal(calls.filter((c) => c.psid === off).length, 0);
  } finally { globalThis.fetch = realFetch; await s.close(); }
});

test('a staff saved reply with no URL sends one signed booking link', async () => {
  // Cavite Page: the Main Page uses Botcake for this (tested above).
  const s = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  const cav = s.app.cfg.pages.find((p) => p.key === 'cavite');
  const notes = [];
  s.app.bot.log.info = (...a) => notes.push(a.map(String).join(' '));
  try {
    const psid = '5550004411';
    s.app.cfg.botEnabled = false;
    s.app.cfg.publicBaseUrl = s.base;
    await withPage(cav, () => s.app.bot.store.addTurn(psid, 'user', 'hello po', Date.now()));
    await s.webhook(echo(psid, SAVED_REPLY, CAVITE));
    assert.equal(personalMsgs(s.mock).length, 1);
    assert.equal(personalMsgs(s.mock)[0].recipient.id, psid);
    const url = personalMsgs(s.mock)[0].message.text.slice('👇 Booking link po ninyo: '.length);
    const parsed = new URL(url);
    assert.equal(parsed.host, 'jmagscutomerform.netlify.app');
    assert.equal(parsed.searchParams.get('psid'), psid);
    assert.equal(parsed.searchParams.get('page'), 'cavite');
    assert.deepEqual(bc.readToken(s.app.cfg, parsed.searchParams.get('token')), { psid, page: 'cavite' });
    assert.equal(bc.readRef(s.app.cfg, parsed.searchParams.get('ref')), psid);
    assert.equal(url.includes('/b/'), false);
    const kept = s.app.store.saveShortLink({
      psid, page: 'cavite', token: parsed.searchParams.get('token'), ref: parsed.searchParams.get('ref'),
    }, Date.now());
    const still = await shortLinkTarget(`${s.base}/b/${kept}`);
    assert.equal(still.searchParams.get('psid'), psid);
    const missing = await shortLinkTarget(`${s.base}/b/zzzzzzzz`);
    assert.equal(missing.search, '');
    const staleCode = s.app.store.saveShortLink({ psid, page: 'cavite', token: 'old', ref: 'old' }, Date.now() - 8 * 86400e3);
    const stale = await shortLinkTarget(`${s.base}/b/${staleCode}`);
    assert.equal(stale.search, '');
    assert.equal(s.app.store.data.formLinkSends.filter((row) => row.psid === psid).length, 1);
    assert.equal(s.app.cfg.botEnabled, false);
    assert.equal((s.mock.calls.switches || []).length, 0);
    assert.ok(notes.some((line) => line.includes('personal form link sent cavite') && line.includes('4411') && !line.includes(psid)));

    await s.webhook(echo(psid, 'Eto po ang schedule form niyo!!!', CAVITE));
    assert.equal(personalMsgs(s.mock).length, 1);
    assert.equal(s.app.store.data.formLinkSends.filter((row) => row.psid === psid).length, 2);

    const own = '5550004412';
    await withPage(cav, () => s.app.bot.store.addTurn(own, 'user', 'hi', Date.now()));
    const before = s.mock.calls.messages.length;
    await s.webhook(echo(own, SAVED_REPLY, CAVITE, '1'));
    assert.equal(s.mock.calls.messages.length, before);
    assert.equal(s.app.store.data.formLinkSends.some((row) => row.psid === own), false);

    await s.webhook(echo(psid, personalMsgs(s.mock)[0].message.text, CAVITE));
    assert.equal(personalMsgs(s.mock).length, 1);
    assert.equal(s.app.store.data.formLinkSends.filter((row) => row.psid === psid).length, 2);

    const oldId = '5550004413';
    await withPage(cav, () => s.app.bot.store.addTurn(oldId, 'user', 'hi', Date.now() - 3 * 86400e3));
    await withPage(cav, () => { s.app.bot.store.thread(oldId).lastUserTs = Date.now() - 3 * 86400e3; });
    await s.webhook(echo(oldId, SAVED_REPLY, CAVITE));
    assert.equal(s.mock.calls.messages.some((m) => m.recipient.id === oldId), false);
    assert.equal(s.app.store.data.formLinkSends.some((row) => row.psid === oldId), true);
    assert.ok(notes.some((line) => line.includes('personal form link skipped') && line.includes('4413') && line.includes('outside 24h window') && !line.includes(oldId)));

    const urlPsid = '5550004414';
    await withPage(cav, () => s.app.bot.store.addTurn(urlPsid, 'user', 'hi', Date.now()));
    await s.webhook(echo(urlPsid, 'https://jmagscutomerform.netlify.app', CAVITE));
    assert.equal(personalMsgs(s.mock).filter((m) => m.recipient.id === urlPsid).length, 1);
  } finally { await s.close(); }

  const cavite = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  try {
    const cavPsid = '5550004415';
    const cav = cavite.app.cfg.pages.find((p) => p.key === 'cavite');
    await withPage(cav, () => cavite.app.bot.store.addTurn(cavPsid, 'user', 'hi', Date.now()));
    cavite.app.cfg.botEnabled = false;
    cavite.app.cfg.publicBaseUrl = cavite.base;
    await cavite.webhook(echo(cavPsid, SAVED_REPLY, CAVITE));
    const msg = personalMsgs(cavite.mock)[0];
    assert.equal(msg.recipient.id, cavPsid);
    const cavTarget = new URL(msg.message.text.slice('👇 Booking link po ninyo: '.length));
    assert.equal(cavTarget.searchParams.get('page'), 'cavite');
    assert.equal(cavTarget.host, 'jmagscutomerform.netlify.app');
    assert.ok(cavite.mock.calls.pages.some((p) => p.kind === 'message' && p.token === 'CAV-TOKEN' && p.path.includes(CAVITE)));
    assert.equal(cavite.app.store.data.formLinkSends[0].pageKey, 'cavite');
    assert.equal(cavite.app.cfg.botEnabled, false);
  } finally { await cavite.close(); }
});

test('the live calendar date 11/12/26 is included, including from the details text', () => {
  const fromField = bc.parseNetlifySubmission({
    form_name: 'booking',
    data: { name: 'Ana Cruz', willingToWait: 'yes', pdate: '11/12/26' },
  });
  assert.equal(bc.confirmText(fromField.name, 'yes', fromField.date), regularText('Ana Cruz', 'Huwebes, Nov 12'));
  const fromDetails = bc.parseNetlifySubmission({
    data: { name: 'Ana Cruz', willingToWait: 'yes', details: 'Preferred date: 11/12/26\nService type: REGULAR' },
  });
  assert.equal(bc.prettyBookingDate(fromDetails.date), 'Huwebes, Nov 12');
  assert.equal(bc.confirmText('Ana Cruz', 'no', fromDetails.date), `Salamat po sa booking, Ana Cruz! 😊 Priority service po kayo (+P1,000) sa Huwebes, Nov 12, mauuna po kayo sa line-up. Paki-reply po ng AGREE para ma-confirm.`);
});

test('a unique mobile overrides a name clash, and two mobiles use the name as a tiebreaker', () => {
  const live = [{
    psid: '5550009161', pageKey: 'sanpablo', entryIds: ['a'],
    phones: ['09386369374'], names: ['JM AG'], label: 'JM AG',
  }];
  const hit = bc.pickStaffLink(live, { name: 'Jhon Michael Angelo Guinto', mobile: '09386369374' });
  assert.equal(hit.match.psid, '5550009161');
  assert.equal(hit.decisions[0].why, 'accepted: unique mobile, name does not clash');
  assert.equal(JSON.stringify(hit.decisions).includes('09386369374'), false);
  assert.equal(JSON.stringify(hit.decisions).includes('5550009161'), false);

  const jmag = [{ ...live[0], names: ['JMAG'], label: 'JMAG' }];
  assert.equal(bc.pickStaffLink(jmag, { name: 'Jhon Michael Angelo Guinto', mobile: '09386369374' }).match.psid, '5550009161');

  const only = [{ ...live[0], phones: ['09170000000'] }];
  const anyPhone = bc.pickStaffLink(only, { name: 'Jhon Michael Angelo Guinto', mobile: '09998887777' });
  assert.equal(anyPhone.match.psid, '5550009161');
  assert.equal(anyPhone.decisions[0].why, 'accepted: only open staff link, name does not clash');

  const marvin = [{
    psid: '5550006278', pageKey: 'sanpablo', entryIds: ['m'],
    phones: ['09170006278'], names: ['John Michael Angelo Guinto'], label: 'John Michael Angelo Guinto',
  }];
  const won = bc.pickStaffLink(marvin, { name: 'Marvin', mobile: '09170006278' });
  assert.equal(won.match.psid, '5550006278');
  assert.equal(won.decisions[0].why, 'accepted: unique mobile (name differs)');
  assert.equal(JSON.stringify(won.decisions).includes('09170006278'), false);
  const noMobile = bc.pickStaffLink([{ ...marvin[0], phones: [] }], { name: 'Marvin', mobile: '09170006278' });
  assert.equal(noMobile.match, null);
  assert.equal(noMobile.decisions[0].why, 'rejected: name clash');

  const two = [
    {
      psid: '5550006278', pageKey: 'sanpablo', entryIds: ['m'],
      phones: ['09170006278'], names: ['John Michael Angelo Guinto'], label: 'John Michael Angelo Guinto',
    },
    {
      psid: '5550001002', pageKey: 'sanpablo', entryIds: ['b'],
      phones: ['09170006278'], names: ['Ana Cruz'], label: 'Ana Cruz',
    },
  ];
  const amb = bc.pickStaffLink(two, { name: 'Marvin', mobile: '09170006278' });
  assert.equal(amb.match, null);
  assert.match(amb.reason, /6278/);
  assert.match(amb.reason, /1002/);
  assert.equal(amb.decisions.every((row) => row.why.startsWith('rejected:')), true);
  const tie = bc.pickStaffLink(two, { name: 'Ana Cruz', mobile: '09170006278' });
  assert.equal(tie.match.psid, '5550001002');
  assert.equal(tie.decisions.find((row) => row.last4 === '1002').why, 'accepted: name breaks the mobile tie');
  assert.equal(tie.decisions.find((row) => row.last4 === '6278').why, 'rejected: name does not match');
});

test('a stored name of JM AG still confirms the one chat that has the form phone', async () => {
  const s = await setup();
  const notes = [];
  s.app.bot.log.info = (...a) => notes.push(a.map(String).join(' '));
  try {
    const psid = '5550009161';
    s.app.bot.store.addTurn(psid, 'user', '09386369374', Date.now());
    s.app.bot.store.thread(psid).profileName = 'JM AG';
    await s.webhook(echo(psid, 'https://jmagscutomerform.netlify.app'));
    const raw = submission({
      name: 'Jhon Michael Angelo Guinto', mobile: '09386369374', willingToWait: 'yes', pdate: '11/12/26',
    }, 'sub-jm-ag');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    assert.equal(confirmMsgs(s.mock)[0].recipient.id, psid);
    assert.match(confirmMsgs(s.mock)[0].message.text, /Jhon Michael Angelo Guinto/);
    assert.equal(s.app.store.data.formLinkSends.find((row) => row.psid === psid).consumedAt > 0, true);
    assert.ok(notes.some((line) => line.includes('staff form link recorded sanpablo') && line.includes('9161') && !line.includes(psid)));
    assert.ok(notes.some((line) => line.includes('booking staff-link sanpablo') && line.includes('9161') && line.includes('accepted: unique mobile')));
    assert.equal(notes.some((line) => line.includes('09386369374') || line.includes(psid)), false);

    const clash = await setup();
    const clashNotes = [];
    clash.app.bot.log.info = (...a) => clashNotes.push(a.map(String).join(' '));
    try {
      const other = '5550006278';
      clash.app.bot.store.addTurn(other, 'user', '09170006278', Date.now());
      clash.app.bot.store.thread(other).profileName = 'John Michael Angelo Guinto';
      await clash.webhook(echo(other, 'https://jmagscutomerform.netlify.app'));
      const rawClash = submission({
        name: 'Marvin', mobile: '09170006278', willingToWait: 'yes', pdate: '11/12/26',
      }, 'sub-marvin');
      const blocked = await postHook(clash, rawClash, { 'X-Webhook-Signature': jws(rawClash) });
      assert.equal(blocked.body.sent, true);
      assert.equal(confirmMsgs(clash.mock)[0].recipient.id, other);
      assert.ok(clashNotes.some((line) => line.includes('accepted: unique mobile (name differs)') && line.includes('6278') && !line.includes(other)));
      assert.equal(clashNotes.some((line) => line.includes('09170006278')), false);
      assert.equal(clash.app.store.data.formLinkSends.find((row) => row.psid === other).consumedAt > 0, true);
    } finally { await clash.close(); }
  } finally { await s.close(); }
});

test('a staff form-link echo confirms only that chat, then the chatbot stays silent', async () => {
  const s = await setup({ BATCH_WINDOW_MS: '0' });
  try {
    const psid = '5551150001';
    s.app.bot.store.addTurn(psid, 'user', 'Ako si Ana Cruz, 09181234567', Date.now());
    await s.webhook(echo(psid, 'Paki fill-up po https://jmagscutomerform.netlify.app salamat'));
    const t = s.app.bot.store.thread(psid);
    assert.equal(t.bookingStaffOnly || false, false);
    assert.equal((s.app.store.data.formLinkSends || []).some((row) => row.psid === psid && !row.consumedAt), true);
    const raw = submission({
      name: 'Ana Cruz', mobile: '09181234567', willingToWait: 'yes', pdate: '11/12/26',
    }, 'sub-staff-1');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    assert.equal(confirmMsgs(s.mock)[0].message.text, regularText('Ana Cruz', 'Huwebes, Nov 12'));
    assert.equal(confirmMsgs(s.mock)[0].recipient.id, psid);
    assert.equal(s.app.store.data.formLinkSends.find((row) => row.psid === psid).consumedAt > 0, true);

    t.pausedUntil = 0;
    t.pauseSource = '';
    await s.webhook(text(psid, 'AGREE'));
    const quiet = sentTexts(s.mock).length;
    t.pausedUntil = 0;
    t.pauseSource = '';
    s.app.cfg.botEnabled = true;
    await s.webhook(text(psid, 'magkano po ang repair'));
    assert.equal(sentTexts(s.mock).length, quiet);
    assert.equal(s.mock.calls.llm.length, 0);
    assert.equal(t.bookingStaffOnly, true);
    s.app.cfg.botEnabled = false;
    await s.webhook(text(psid, 'hello po ulit'));
    assert.equal(sentTexts(s.mock).length, quiet);
    assert.equal(s.mock.calls.llm.length, 0);

    const again = submission({
      name: 'Ana Cruz', mobile: '09181234567', willingToWait: 'yes', pdate: '11/13/26',
    }, 'sub-staff-2');
    const second = await postHook(s, again, { 'X-Webhook-Signature': jws(again) });
    assert.equal(second.body.sent, false);
    assert.equal(sentTexts(s.mock).length, quiet);
  } finally { await s.close(); }
});

test('Marvin is not confirmed when that chat never typed the mobile, and two mobiles stay flagged', async () => {
  const s = await setup();
  try {
    const psid = '5550006278';
    s.app.bot.store.addTurn(psid, 'assistant', 'number ninyo po 09170006278', Date.now());
    s.app.bot.store.thread(psid).profileName = 'John Michael Angelo Guinto';
    await s.webhook(echo(psid, 'https://jmagscutomerform.netlify.app'));
    const raw = submission({
      name: 'Marvin', mobile: '09170006278', willingToWait: 'yes', pdate: '11/12/26',
    }, 'sub-marvin-staff-phone');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, false);
    assert.equal(out.body.reason, 'waiting for messenger identity');
    assert.equal(sentTexts(s.mock).length, 0);
    const settled = await endPairWindow(s);
    const why = settled.map((row) => row.reason || '').join(' ');
    assert.match(why, /Booking needs staff/);
    assert.match(why, /6278/);
    assert.equal(sentTexts(s.mock).length, 0);
    assert.equal(s.app.store.data.formLinkSends.every((row) => !row.consumedAt), true);

    const both = await setup();
    try {
      const a = '5550006278';
      const b = '5550001002';
      both.app.bot.store.addTurn(a, 'user', '09170006278', Date.now());
      both.app.bot.store.thread(a).profileName = 'John Michael Angelo Guinto';
      both.app.bot.store.addTurn(b, 'user', '09170006278', Date.now());
      both.app.bot.store.thread(b).profileName = 'Pedro Reyes';
      await both.webhook(echo(a, 'https://jmagscutomerform.netlify.app'));
      await both.webhook(echo(b, 'https://jmagscutomerform.netlify.app'));
      const rawBoth = submission({
        name: 'Marvin', mobile: '09170006278', willingToWait: 'yes', pdate: '11/12/26',
      }, 'sub-marvin-two');
      const flagged = await postHook(both, rawBoth, { 'X-Webhook-Signature': jws(rawBoth) });
      assert.equal(flagged.body.sent, false);
      assert.equal(flagged.body.reason, 'waiting for messenger identity');
      const settledBoth = await endPairWindow(both);
      const bothWhy = settledBoth.map((row) => row.reason || '').join(' ');
      assert.match(bothWhy, /6278/);
      assert.match(bothWhy, /1002/);
      assert.equal(confirmMsgs(both.mock).length, 0);

      const named = await setup();
      try {
        const ana = '5551151001';
        const juan = '5551151002';
        named.app.bot.store.addTurn(ana, 'user', '09170001111', Date.now());
        named.app.bot.store.thread(ana).profileName = 'Ana Cruz';
        named.app.bot.store.addTurn(juan, 'user', '09170001111', Date.now());
        named.app.bot.store.thread(juan).profileName = 'Juan Cruz';
        await named.webhook(echo(ana, 'https://jmagscutomerform.netlify.app'));
        await named.webhook(echo(juan, 'https://jmagscutomerform.netlify.app'));
        const rawNamed = submission({
          name: 'Ana Cruz', mobile: '09170001111', willingToWait: 'yes', pdate: '11/12/26',
        }, 'sub-name-tie');
        const picked = await postHook(named, rawNamed, { 'X-Webhook-Signature': jws(rawNamed) });
        assert.equal(picked.body.sent, true);
        assert.equal(confirmMsgs(named.mock).length, 1);
        assert.equal(confirmMsgs(named.mock)[0].recipient.id, ana);
      } finally { await named.close(); }
    } finally { await both.close(); }
  } finally { await s.close(); }
});

test('two staff-link chats with the same mobile are not messaged, and a chat that never got the link is not either', async () => {
  const s = await setup();
  try {
    const a = '5551151001';
    const b = '5551151002';
    const stranger = '5551151003';
    s.app.bot.store.addTurn(a, 'user', '09170001111 Ana Cruz', Date.now());
    s.app.bot.store.addTurn(b, 'user', '09170001111 Juan Cruz', Date.now());
    s.app.bot.store.addTurn(stranger, 'user', 'number ko 09170001111', Date.now());
    await s.webhook(echo(a, 'https://www.jmagscutomerform.netlify.app/'));
    await s.webhook(echo(b, 'http://jmagscutomerform.netlify.app'));
    const raw = submission({
      name: 'Ana Cruz', mobile: '09170001111', willingToWait: 'no', pdate: '11/12/26',
    }, 'sub-two');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, false);
    assert.equal(out.body.reason, 'waiting for messenger identity');
    const settled = await endPairWindow(s);
    const why = settled.map((row) => row.reason || '').join(' ');
    assert.match(why, /Booking needs staff/);
    assert.match(why, /1001/);
    assert.match(why, /1002/);
    assert.equal(why.includes(a), false);
    assert.equal(confirmMsgs(s.mock).length, 0);
    assert.equal(s.mock.calls.messages.some((m) => m.recipient.id === stranger), false);
    assert.equal(s.app.store.data.formLinkSends.every((row) => !row.consumedAt), true);

    const onlyStranger = await setup();
    try {
      onlyStranger.app.bot.store.addTurn(stranger, 'user', '09175556666', Date.now());
      const lone = submission({
        name: 'Ana Cruz', mobile: '09175556666', willingToWait: 'yes', pdate: '11/12/26',
      }, 'sub-stranger');
      const missed = await postHook(onlyStranger, lone, { 'X-Webhook-Signature': jws(lone) });
      assert.equal(missed.body.sent, false);
      assert.equal(sentTexts(onlyStranger.mock).length, 0);
    } finally { await onlyStranger.close(); }
  } finally { await s.close(); }
});

test('a Cavite staff echo confirms with the Cavite Page token', async () => {
  const s = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN' });
  try {
    const psid = '5551152001';
    const cav = s.app.cfg.pages.find((p) => p.key === 'cavite');
    await withPage(cav, () => s.app.bot.store.addTurn(psid, 'user', 'Cely Ramos 09183334444', Date.now()));
    await s.webhook(echo(psid, 'https://jmagscutomerform.netlify.app', CAVITE));
    assert.equal(s.app.store.data.formLinkSends[0].pageKey, 'cavite');
    const raw = submission({
      name: 'Cely Ramos', mobile: '09183334444', willingToWait: 'yes', service: 'REGULAR', pdate: '11/12/26',
    }, 'sub-cav-staff');
    const out = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(out.body.sent, true);
    assert.ok(s.mock.calls.pages.some((p) => p.kind === 'message' && p.token === 'CAV-TOKEN' && p.path.includes(CAVITE)));
  } finally { await s.close(); }
});

test('the Operations copy-form-link endpoint uses the card id for both Pages and does not touch the chat', async () => {
  const { threadCardId } = require('../src/form-link-card');
  const s = await setup({ CAVITE_PAGE_ACCESS_TOKEN: 'CAV-TOKEN', ADMIN_TOKEN: 'adm' });
  try {
    const denied = await fetch(`${s.base}/dashboard/api/booking-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'aa11bb22cc33dd44' }),
    });
    assert.equal(denied.status, 403);
    const psid = '5551142001';
    const thread = s.app.bot.store.thread(psid);
    thread.lastUserTs = Date.now();
    const before = JSON.stringify(thread);
    const enabledBefore = s.app.cfg.botEnabled;
    s.app.bot.store.data.reviews.push({
      id: 'aa11bb22cc33dd44',
      psid,
      pageId: PAGE,
      threadKey: psid,
      psidLast4: '2001',
      customerName: 'Ana Cruz',
      status: 'new',
      type: 'photo',
      timestamp: new Date().toISOString(),
    });
    const cavitePsid = '5551142002';
    const cavite = s.app.cfg.pages.find((p) => p.key === 'cavite');
    await withPage(cavite, () => { s.app.bot.store.thread(cavitePsid).lastUserTs = Date.now(); });
    const caviteKey = `${CAVITE}:${cavitePsid}`;
    const res = await fetch(`${s.base}/dashboard/api/booking-link`, {
      method: 'POST',
      headers: { Authorization: 'Bearer adm', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'aa11bb22cc33dd44' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['ok', 'page', 'url']);
    assert.equal(body.page, 'sanpablo');
    assert.deepEqual(bc.readToken(s.app.cfg, new URL(body.url).searchParams.get('token')), { psid, page: 'sanpablo' });
    assert.equal(JSON.stringify(s.app.bot.store.thread(psid)), before);
    assert.equal(s.mock.calls.messages.length, 0);
    assert.equal((s.mock.calls.switches || []).length, 0);
    assert.equal(s.app.cfg.botEnabled, enabledBefore);
    const cav = await (await fetch(`${s.base}/dashboard/api/booking-link`, {
      method: 'POST',
      headers: { Authorization: 'Bearer adm', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: threadCardId(caviteKey) }),
    })).json();
    assert.equal(cav.page, 'cavite');
    assert.deepEqual(bc.readToken(s.app.cfg, new URL(cav.url).searchParams.get('token')), { psid: cavitePsid, page: 'cavite' });
    assert.equal(s.mock.calls.messages.length, 0);
    const missing = await fetch(`${s.base}/dashboard/api/booking-link`, {
      method: 'POST',
      headers: { Authorization: 'Bearer adm', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: psid }),
    });
    assert.equal(missing.status, 404);
  } finally { await s.close(); }
});

test('after the form link, submit, and AGREE the chatbot stays silent with the bot on or off', async () => {
  const s = await setup({ BATCH_WINDOW_MS: '0', ADMIN_TOKEN: 'adm' });
  try {
    const psid = '5551143001';
    const other = '5551143099';
    s.app.cfg.botEnabled = true;
    s.mock.state.botSwitches = [
      { page_key: 'sanpablo', enabled: true },
      { page_key: 'cavite', enabled: true },
    ];
    s.app.bot.switches.cache = null;
    s.app.bot.switches.cacheMs = 0;
    const thread = s.app.bot.store.thread(psid);
    thread.lastUserTs = Date.now();
    const reviewId = 'bb22cc33dd44ee55';
    s.app.bot.store.data.reviews.push({
      id: reviewId,
      psid,
      pageId: PAGE,
      threadKey: psid,
      psidLast4: '3001',
      customerName: 'Ana Link',
      status: 'new',
      type: 'photo',
      timestamp: new Date().toISOString(),
    });
    const linked = await (await fetch(`${s.base}/dashboard/api/booking-link`, {
      method: 'POST',
      headers: { Authorization: 'Bearer adm', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: reviewId }),
    })).json();
    assert.equal(s.mock.calls.messages.length, 0);
    assert.equal(thread.bookingStaffOnly || false, false);
    const token = new URL(linked.url).searchParams.get('token');
    const raw = submission({
      name: 'Ana Link', willingToWait: 'yes', pdate: '2026-11-12',
      psid, page: 'sanpablo', token,
    }, 'sub-silence');
    const sent = await postHook(s, raw, { 'X-Webhook-Signature': jws(raw) });
    assert.equal(sent.body.sent, true);
    await s.webhook(text(psid, 'AGREE'));
    assert.equal(thread.bookingConfirmed, true);
    assert.equal(thread.bookingStaffOnly, true);
    const quiet = sentTexts(s.mock).length;

    s.app.cfg.botEnabled = true;
    await s.webhook(text(psid, 'magkano po ang repair'));
    assert.equal(sentTexts(s.mock).length, quiet);
    assert.equal(s.mock.calls.llm.length, 0);
    assert.equal(thread.bookingStaffOnly, true);

    s.app.cfg.botEnabled = false;
    await s.webhook(text(psid, 'hello po nandito pa ako'));
    assert.equal(sentTexts(s.mock).length, quiet);
    assert.equal(s.mock.calls.llm.length, 0);
    assert.equal(thread.bookingStaffOnly, true);

    s.app.cfg.botEnabled = true;
    await s.webhook(text(other, 'hello po'));
    assert.ok(s.mock.calls.messages.some((m) => m.recipient && m.recipient.id === other));
    assert.equal(s.mock.calls.messages.filter((m) => m.recipient && m.recipient.id === psid).length, quiet);
  } finally { await s.close(); }
});

