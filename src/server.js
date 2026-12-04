'use strict';
// HTTP server: webhook verification (GET), signed event delivery (POST), health, admin, and the video-review PWA.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { passwordOk, readCookie, validSession, sessionCookie, clearCookie } = require('./dash-session');
const { loginPage, listPage, publicReview, threadsPayload } = require('./dashboard-page');
const { parseSignedRequest } = require('./signed-request');
const { buildView, applyAction, exportCsv, importOps, linkReviewToJob } = require('./ops');
const { smsReady, sendJobConfirmation, markJobConfirmed, parseInbound, tokenOk, applyInboundSms } = require('./sms');
const { opsPage } = require('./ops-page');
const { activeNow } = require('./schedule');
const bookingConfirm = require('./booking-confirm');
const { linkForCard } = require('./form-link-card');
const priceCards = require('./price-cards');

const PUBLIC_ORIGIN = 'https://jmags-messenger-bot.onrender.com';

const PUBLIC = path.join(__dirname, '..', 'public');
const FILES = {
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
  '/ops.js': ['ops.js', 'text/javascript; charset=utf-8'],
  '/ops.css': ['ops.css', 'text/css; charset=utf-8'],
  // Loaded by /ops and /dashboard for every "Copy form link" button.
  '/copy-form-link.js': ['copy-form-link.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/icon-1024.png': ['icons/icon-1024.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
  '/icons/favicon-32.png': ['icons/favicon-32.png', 'image/png'],
  '/icons/favicon-16.png': ['icons/favicon-16.png', 'image/png'],
};

function verifySignature(rawBody, header, appSecret) {
  if (!appSecret || !header || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const got = header.slice(7);
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'));
}

function authorized(cfg, rq) {
  const auth = rq.headers.authorization || '';
  return Boolean(cfg.adminToken) && auth === `Bearer ${cfg.adminToken}`;
}

function dashOk(cfg, rq) {
  return authorized(cfg, rq) || validSession(cfg, readCookie(rq));
}

function createServer({ cfg, bot, log }) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, body = '', type = 'text/plain; charset=utf-8') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(body);
    };
    const sendJson = (code, obj) => send(code, JSON.stringify(obj), 'application/json; charset=utf-8');

    if (req.method === 'GET' && url.pathname === '/health') {
      const now = new Date(bot.now());
      const primaryTokenPage = (cfg.pages || []).find(p => p && p.token && p.primary)
        || (cfg.pages || []).find(p => p && p.token);
      const tokenState = primaryTokenPage && bot.graph?.tokenHealth?.get(primaryTokenPage.id);
      return sendJson(200, {
        ok: true,
        botEnabled: cfg.botEnabled,
        testMode: cfg.testPsids.length > 0,
        schedule: cfg.schedule || '',
        activeNow: activeNow(cfg, now),
        llmErrors: bot.llm ? bot.llm.errors : 0,
        llmLastError: bot.llm ? bot.llm.lastError : '',
        // Server health and Messenger authorization are independent. Never
        // expose the Page token, customer IDs or raw Meta error text here.
        messengerAuth: primaryTokenPage ? (tokenState?.status || 'unchecked') : 'missing',
        messengerAuthCheckedAt: tokenState?.checkedAt || null,
        bookingWebhook: cfg.netlifyWebhookSecret ? 'configured' : 'missing',
        bookingDashboard: bot.dashboardBookings && bot.dashboardBookings.enabled() ? 'on' : 'off',
      });
    }

    const shortCode = req.method === 'GET' && /^\/b\/([A-Za-z0-9]{6,8})$/.exec(url.pathname);
    if (shortCode) {
      const row = bot.store.readShortLink(shortCode[1], bot.now(), bookingConfirm.SHORT_LINK_MS);
      const target = row ? bookingConfirm.expandShortLink(cfg, row) : bookingConfirm.plainFormUrl(cfg);
      // An HTML navigation keeps the signed query string in Messenger's in-app browser.
      // A 302 Location to another site was arriving at the form with no psid, token, or ref.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(bookingConfirm.shortLinkHtml(target));
    }

    if (req.method === 'GET' && url.pathname === '/') {
      return sendFile(res, 'index.html', 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && (url.pathname === '/privacy' || url.pathname === '/data-deletion')) {
      const file = url.pathname === '/privacy' ? 'privacy.html' : 'data-deletion.html';
      return send(200, legalHtml(file, url.searchParams.get('code') || ''), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/ops') {
      if (!validSession(cfg, readCookie(req))) return send(200, loginPage('', '/ops'), 'text/html; charset=utf-8');
      return send(200, opsHtml(url), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/ops/export') {
      if (!dashOk(cfg, req)) return send(403, 'Forbidden');
      const kind = url.searchParams.get('kind') || 'jobs';
      if (!['jobs', 'money', 'finance'].includes(kind)) return send(400, 'bad kind');
      const csv = exportCsv(bot.store, kind, viewOpts(url));
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="jmags-${kind}.csv"`,
      });
      res.end(csv);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/dashboard') {
      if (!validSession(cfg, readCookie(req))) return send(200, loginPage(), 'text/html; charset=utf-8');
      bot.hydrateReviewConversations().then(() => {
        send(200, dashboardHtml(), 'text/html; charset=utf-8');
      }, (e) => {
        log.warn('conversation hydrate failed', e.message);
        send(200, dashboardHtml(), 'text/html; charset=utf-8');
      });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/price-cards/')) {
      const name = url.pathname.slice('/price-cards/'.length);
      const onDisk = priceCards.FILE_RE.test(name)
        && fs.existsSync(path.join(PUBLIC, 'price-cards', name));
      if (!onDisk) return send(404, 'Not found');
      return sendFile(res, `price-cards/${name}`, 'image/jpeg', 'public, max-age=86400');
    }
    if (req.method === 'GET' && FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      return sendFile(res, file, type);
    }

    if (req.method === 'GET' && url.pathname === '/admin/inbox-candidates') {
      if (!authorized(cfg, req)) return send(403, 'Forbidden');
      const psid = String(url.searchParams.get('psid') || '').trim();
      if (!psid) return send(400, 'psid required');
      bot.inboxCandidates(psid).then(
        (body) => sendJson(200, body),
        (e) => sendJson(500, { error: e.message }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/admin/booking-confirms') {
      if (!dashOk(cfg, req)) return send(401, 'Unauthorized');
      const rows = Object.entries(bot.store.data.threads || {})
        .filter(([, t]) => t && (t.bookingConfirmSentAt || t.bookingNeedsStaff || t.bookingConfirmed))
        .map(([id, t]) => ({
          psidLast4: String(t.psid || id).slice(-4),
          name: t.bookingName || '',
          wait: t.bookingWait || '',
          date: t.bookingDate || '',
          priority: Boolean(t.bookingPriority),
          bookingId: t.bookingId || '',
          submissionId: t.bookingSubmissionId || '',
          source: t.bookingSource || '',
          page: t.bookingPage || '',
          sentAt: t.bookingConfirmSentAt ? new Date(t.bookingConfirmSentAt).toISOString() : '',
          confirmed: Boolean(t.bookingConfirmed),
          confirmedAt: t.bookingConfirmedAt ? new Date(t.bookingConfirmedAt).toISOString() : '',
          needsStaff: Boolean(t.bookingNeedsStaff),
          reason: t.bookingNeedsStaffReason || '',
        }));
      const alerts = (bot.store.data.bookingAlerts || []).map((a) => ({
        psidLast4: '',
        name: a.name || '',
        wait: '',
        date: '',
        priority: false,
        bookingId: '',
        submissionId: '',
        source: 'unmatched',
        page: a.page || '',
        sentAt: '',
        confirmed: false,
        confirmedAt: '',
        needsStaff: true,
        reason: a.reason || '',
        at: a.at ? new Date(a.at).toISOString() : '',
      }));
      rows.push(...alerts);
      rows.sort((a, b) => String(b.sentAt || b.at || '').localeCompare(String(a.sentAt || a.at || '')));
      return sendJson(200, rows);
    }
    if (req.method === 'GET' && url.pathname === '/admin/booking-link') {
      if (!dashOk(cfg, req)) return send(401, 'Unauthorized');
      const psid = String(url.searchParams.get('psid') || '').trim();
      const page = bookingConfirm.normalizePageKey(url.searchParams.get('page') || 'sanpablo');
      const link = bookingConfirm.bookingFormLink(cfg, psid, page);
      if (!link) return sendJson(400, { ok: false, error: 'psid and page=sanpablo|cavite are required' });
      return sendJson(200, { ok: true, page, url: link });
    }
    if (req.method === 'GET' && url.pathname === '/admin/paused') {
      if (!authorized(cfg, req)) return send(403, 'Forbidden');
      return sendJson(200, bot.pausedThreads());
    }
    if (req.method === 'GET' && url.pathname === '/admin/conversations') {
      if (!authorized(cfg, req)) return send(403, 'Forbidden');
      const since = url.searchParams.get('since');
      if (since && Number.isNaN(Date.parse(since))) return send(400, 'bad since');
      const rows = bot.store.readConversations(since ? Date.parse(since) : null);
      return sendJson(200, rows);
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/api/reviews') {
      if (!dashOk(cfg, req)) return send(403, 'Forbidden');
      return sendJson(200, (bot.store.data.reviews || []).map(publicReview));
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/api/threads') {
      if (!dashOk(cfg, req)) return send(403, 'Forbidden');
      const windowMs = cfg.replyWindowHours * 3600 * 1000;
      return sendJson(200, threadsPayload(bot.store.data.reviews || [], bot.store.data.threads || {}, bot.now(), windowMs));
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/api/push-status') {
      if (!dashOk(cfg, req)) return send(403, 'Forbidden');
      const enabled = Boolean(bot.push && bot.push.configured());
      return sendJson(200, { enabled, publicKey: enabled ? cfg.vapidPublicKey : '' });
    }

    // Netlify form notification. One Messenger confirmation per submission.
    if (url.pathname === '/booking/netlify') {
      if (req.method !== 'POST') return send(405, 'POST only');
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 2e5) req.destroy(); else chunks.push(c); });
      req.on('end', async () => {
        try {
          const result = await bot.ingestNetlifyBooking(Buffer.concat(chunks), req.headers, url.searchParams.get('key') || '');
          return sendJson(result.status, result.body);
        } catch (e) {
          log.warn('booking webhook failed', e.message);
          return sendJson(502, { ok: false, sent: false, reason: 'send failed' });
        }
      });
      return;
    }

    // Legacy browser call from the live form (only when Supabase returns a booking id).
    if (url.pathname === '/booking/submitted') {
      const origin = req.headers.origin || '';
      const cors = bookingConfirm.originAllowed(cfg, origin)
        ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' }
        : {};
      const reply = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      if (req.method !== 'POST') return reply(405, { ok: false, error: 'POST only' });
      if (origin && !cors['Access-Control-Allow-Origin']) return reply(403, { ok: false, error: 'origin not allowed' });
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 2e4) req.destroy(); else chunks.push(c); });
      req.on('end', async () => {
        let body = {};
        const rawText = Buffer.concat(chunks).toString('utf8');
        try { body = JSON.parse(rawText || '{}'); } catch {
          body = Object.fromEntries(new URLSearchParams(rawText));
        }
        // Save the booking on the dashboard even when this call cannot message
        // anyone (no signed ref). This does not send SMS or Messenger.
        if (bot.dashboardBookings) {
          try { await bot.dashboardBookings.sync(); } catch (e) {
            log.warn('booking dashboard mirror failed');
          }
        }
        const wait = bookingConfirm.normalizeWait(body.wait ?? body.willingToWait);
        if (!wait) return reply(400, { ok: false, error: 'wait must be yes or no' });
        const name = bookingConfirm.cleanName(body.name);
        const psid = bookingConfirm.readRef(cfg, body.ref);
        if (!psid) {
          log.info(`booking browser confirm ref=${body.ref ? 'rejected' : 'absent'}`);
          return reply(200, { ok: true, sent: false, reason: body.ref ? 'invalid ref' : 'no ref', messengerUrl: '' });
        }
        try {
          const date = bookingConfirm.submissionDate(body, body);
          const r = await bot.receiveBrowserConfirm({
            psid, name, wait, date,
            bookingId: String(body.bookingId || '').slice(0, 40),
          });
          return reply(200, { ok: true, sent: Boolean(r.sent), reason: r.reason || '', messengerUrl: '' });
        } catch (e) {
          log.warn('booking submitted handler failed', e.message);
          return reply(200, { ok: true, sent: false, reason: 'send failed', messengerUrl: '' });
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/webhook') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode === 'subscribe' && cfg.verifyToken && token === cfg.verifyToken) {
        log.info('WEBHOOK_VERIFIED');
        return send(200, challenge || '');
      }
      return send(403, 'Forbidden');
    }

    const dashPost = req.method === 'POST' && (url.pathname === '/dashboard/login' || url.pathname === '/dashboard/logout' || url.pathname === '/dashboard/reviewed' || url.pathname === '/dashboard/api/reply' || url.pathname === '/dashboard/api/verdict' || url.pathname === '/dashboard/api/booking-link' || url.pathname === '/dashboard/link-job' || url.pathname === '/ops/action');
    if (req.method === 'POST' && (url.pathname === '/webhook' || url.pathname.startsWith('/admin/') || url.pathname === '/dashboard/api/subscribe' || url.pathname === '/data-deletion-callback' || url.pathname === '/sms/inbound' || dashPost)) {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 1e6) req.destroy(); else chunks.push(c); });
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (url.pathname === '/dashboard/login') return dashboardLogin(req, raw);
        if (url.pathname === '/dashboard/logout') return dashboardLogout();
        if (url.pathname === '/dashboard/reviewed') return dashboardReviewed(req, raw);
        if (url.pathname === '/dashboard/api/reply') return dashboardReply(req, raw);
        if (url.pathname === '/dashboard/api/verdict') return dashboardVerdict(req, raw);
        if (url.pathname === '/dashboard/api/booking-link') return dashboardBookingLink(req, raw);
        if (url.pathname === '/dashboard/link-job') return dashboardLinkJob(req, raw);
        if (url.pathname === '/ops/action') return opsAction(req, raw);
        if (url.pathname === '/sms/inbound') return smsInbound(req, raw);
        if (url.pathname === '/dashboard/api/subscribe') return subscribe(req, raw);
        if (url.pathname === '/data-deletion-callback') return dataDeletionCallback(raw);
        if (url.pathname.startsWith('/admin/')) return admin(url, req, raw);
        if (!verifySignature(raw, req.headers['x-hub-signature-256'], cfg.appSecret)) {
          log.warn('Rejected webhook: bad or missing X-Hub-Signature-256');
          return send(401, 'Invalid signature');
        }
        let body;
        try { body = JSON.parse(raw.toString('utf8')); } catch { return send(400, 'Bad JSON'); }
        if (body.object !== 'page') return send(404, 'Not a page event');
        send(200, 'EVENT_RECEIVED'); // answer Meta right away, work continues in background
        setImmediate(() => bot.handleWebhook(body));
      });
      return;
    }
    return send(404, 'Not found');

    function dashboardLogin(rq, raw) {
      const params = new URLSearchParams(raw.toString('utf8'));
      const password = params.get('password') || '';
      const next = params.get('next') === '/ops' ? '/ops' : '/dashboard';
      if (!cfg.dashboardPassword) return send(401, loginPage('missing', next), 'text/html; charset=utf-8');
      if (!passwordOk(cfg, password)) return send(401, loginPage('bad', next), 'text/html; charset=utf-8');
      res.writeHead(303, { Location: next, 'Set-Cookie': sessionCookie(cfg, rq) });
      res.end('');
    }

    function dashboardLogout() {
      res.writeHead(303, { Location: '/dashboard', 'Set-Cookie': clearCookie() });
      res.end('');
    }

    function dashboardHtml() {
      const jobs = (bot.store.data.ops && bot.store.data.ops.jobs) || [];
      return listPage(cfg, bot.store.data.reviews || [], bot.store.data.threads || {}, bot.now(), jobs);
    }

    function viewOpts(u) {
      return {
        tab: u.searchParams.get('tab') || 'today',
        branch: u.searchParams.get('branch') || 'ALL',
        period: u.searchParams.get('period') || 'month',
        status: u.searchParams.get('status') || '',
        edit: u.searchParams.get('edit') || '',
        group: u.searchParams.get('group') || '',
        now: bot.now(),
        tz: cfg.timezone,
        dailyOn: cfg.dailyStatusUpdates,
        deliveryOn: cfg.deliveryNotifications,
        threads: bot.store.data.threads || {},
        reviews: bot.store.data.reviews || [],
        bookingFormUrl: cfg.bookingFormUrl || '',
        smsReady: smsReady(cfg),
        notice: u.searchParams.get('notice') || '',
        cfg,
      };
    }

    function opsHtml(u) {
      return opsPage(buildView(bot.store, viewOpts(u)));
    }

    function redirectOps(params, notice) {
      const tab = params.get('returnTab') || params.get('tab') || 'today';
      const branch = params.get('returnBranch') || params.get('branch') || 'ALL';
      const period = params.get('returnPeriod') || params.get('period') || 'month';
      const group = params.get('returnGroup') || '';
      const groupQuery = group && group !== 'branch' ? `&group=${encodeURIComponent(group)}` : '';
      const noticeQuery = notice ? `&notice=${encodeURIComponent(notice)}` : '';
      res.writeHead(303, { Location: `/ops?tab=${encodeURIComponent(tab)}&branch=${encodeURIComponent(branch)}&period=${encodeURIComponent(period)}${groupQuery}${noticeQuery}` });
      res.end('');
    }

    function smsInbound(rq, raw) {
      const parsed = parseInbound(raw.toString('utf8'), rq.headers['content-type']);
      const token = url.searchParams.get('token') || rq.headers['x-sms-token'] || (parsed && parsed.token) || '';
      if (!tokenOk(cfg, token)) return sendJson(403, { ok: false });
      if (!parsed || !parsed.from) return sendJson(400, { ok: false });
      const result = applyInboundSms({
        store: bot.store, from: parsed.from, text: parsed.text, messageId: parsed.messageId,
        now: bot.now(), tz: cfg.timezone, log,
      });
      return sendJson(200, { ok: true, confirmed: result.confirmed });
    }

    async function opsAction(rq, raw) {
      if (!dashOk(cfg, rq)) return send(403, 'Forbidden');
      const params = new URLSearchParams(raw.toString('utf8'));
      const action = params.get('action') || '';
      if (action === 'send-sms') {
        const result = await sendJobConfirmation({
          store: bot.store, cfg, jobId: params.get('id') || '', now: bot.now(), log, fetchImpl: cfg.smsFetch,
        });
        return redirectOps(params, result.notice);
      }
      if (action === 'mark-sms-confirmed') {
        const result = markJobConfirmed({ store: bot.store, jobId: params.get('id') || '', now: bot.now(), log, source: 'staff' });
        if (!result.ok) return send(400, 'Hindi makita ang job.');
        return redirectOps(params, result.notice);
      }
      const result = applyAction(bot.store, params, bot.now(), cfg.timezone);
      if (!result.ok) return send(400, result.error || 'Bad request');
      if (result.mark && result.psid) {
        // Best-effort Meta label sync; never block the dashboard action on it.
        Promise.resolve(bot.syncMarkLabel(result.psid, result.mark, result.on)).catch(() => {});
      }
      if (result.notifyDelivery) {
        try {
          await bot.notifyForDelivery(result.id);
        } catch (e) {
          log.error('delivery notice failed', e.message);
        }
      }
      return redirectOps(params, '');
    }

    function dashboardLinkJob(rq, raw) {
      if (!dashOk(cfg, rq)) return send(403, 'Forbidden');
      const params = new URLSearchParams(raw.toString('utf8'));
      const result = linkReviewToJob(bot.store, params.get('review') || '', params.get('jobId') || '');
      if (!result.ok) return send(400, result.error || 'Bad request');
      res.writeHead(303, { Location: '/dashboard' });
      res.end('');
    }

    function dashboardBookingLink(rq, raw) {
      if (!dashOk(cfg, rq)) return sendJson(403, { ok: false, error: 'Unauthorized' });
      let body;
      try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(400, { ok: false, error: 'Bad JSON' }); }
      const found = linkForCard(cfg, bot.store, body && body.id);
      if (!found) return sendJson(404, { ok: false, error: 'Hindi makita ang chat.' });
      return sendJson(200, { ok: true, url: found.url, page: found.page });
    }

    function dashboardReply(rq, raw) {
      if (!dashOk(cfg, rq)) return send(403, 'Forbidden');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return sendJson(400, { ok: false, error: 'Bad JSON' }); }
      const id = String((body && body.id) || '').trim();
      if (!id) return sendJson(400, { ok: false, error: 'id required' });
      bot.replyFromDashboard(id, body.text).then(
        (result) => sendJson(result.status || 400, { ok: Boolean(result.ok), error: result.error || '', duplicate: Boolean(result.duplicate) }),
        (e) => {
          log.error('dashboard reply failed', e.message);
          sendJson(502, { ok: false, error: 'Hindi naipadala. Subukan ulit.' });
        },
      );
    }

    function dashboardVerdict(rq, raw) {
      if (!dashOk(cfg, rq)) return send(403, 'Forbidden');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return sendJson(400, { ok: false, error: 'Bad JSON' }); }
      const id = String((body && body.id) || '').trim();
      if (!id) return sendJson(400, { ok: false, error: 'id required' });
      bot.sendVerdict(id, body.verdict, body.price, body.note).then(
        (result) => sendJson(result.status || 400, { ok: Boolean(result.ok), error: result.error || '', duplicate: Boolean(result.duplicate) }),
        (e) => {
          log.error('dashboard verdict failed', e.message);
          sendJson(502, { ok: false, error: 'Hindi naipadala. Subukan ulit.' });
        },
      );
    }

    function dashboardReviewed(rq, raw) {
      if (!validSession(cfg, readCookie(rq))) {
        res.writeHead(303, { Location: '/dashboard' });
        res.end('');
        return;
      }
      const id = new URLSearchParams(raw.toString('utf8')).get('id') || '';
      bot.store.markReviewed(id, bot.now());
      res.writeHead(303, { Location: '/dashboard' });
      res.end('');
    }

    function subscribe(rq, raw) {
      if (!dashOk(cfg, rq)) return send(403, 'Forbidden');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return send(400, 'Bad JSON'); }
      if (!body || !body.endpoint) return send(400, 'endpoint required');
      bot.store.addSubscription(body);
      const enabled = Boolean(bot.push && bot.push.configured());
      return sendJson(200, { ok: true, enabled });
    }

    function admin(u, rq, raw) {
      // POST /admin/resume?psid=...  with header Authorization: Bearer <ADMIN_TOKEN>
      void raw;
      if (!authorized(cfg, rq)) return send(403, 'Forbidden');
      if (u.pathname === '/admin/resume') {
        const psid = u.searchParams.get('psid');
        if (!psid) return send(400, 'psid required');
        bot.resume(psid);
        return send(200, 'resumed');
      }
      if (u.pathname === '/admin/forget') {
        const psid = u.searchParams.get('psid');
        if (!psid) return send(400, 'psid required');
        return sendJson(200, bot.forgetCustomer(psid));
      }
      if (u.pathname === '/admin/ops/import') return importOpsRoute(rq, raw);
      return send(404, 'Not found');
    }

    function importOpsRoute(rq, raw) {
      const type = uType(rq);
      const ctype = String(rq.headers['content-type'] || '');
      let payload;
      if (ctype.includes('text/csv') || ctype.includes('text/plain')) {
        if (!['jobs', 'payments', 'ads'].includes(type)) return send(400, 'type required');
        payload = { csv: raw.toString('utf8'), type };
      } else {
        try { payload = JSON.parse(raw.toString('utf8') || '{}'); } catch { return send(400, 'Bad JSON'); }
      }
      return sendJson(200, { ok: true, ...importOps(bot.store, payload) });
    }

    function uType(rq) {
      const header = rq.url || '';
      const q = header.includes('?') ? header.slice(header.indexOf('?') + 1) : '';
      return new URLSearchParams(q).get('type') || '';
    }

    function legalHtml(file, code) {
      let html = fs.readFileSync(path.join(PUBLIC, file), 'utf8');
      if (file !== 'data-deletion.html') return html;
      let status = '';
      if (code) {
        const row = bot.store.deletionStatus(code);
        if (row) {
          const counts = row.deleted || {};
          status = `<p class="status"><strong>Request ${escHtml(code)}</strong> was received on ${escHtml(row.receivedAt || '')}. We deleted ${Number(counts.threads) || 0} conversation record(s), ${Number(counts.reviews) || 0} photo or video record(s), and ${Number(counts.conversations) || 0} log line(s) from our server.</p>`;
        } else {
          status = `<p class="status">We could not find confirmation code <strong>${escHtml(code)}</strong>. Message the JMAG's Appliances Facebook Page or call/text 09386369374 (Smart) / 09267229506 (Globe).</p>`;
        }
      }
      return html.replace('<!--STATUS-->', status);
    }

    function dataDeletionCallback(raw) {
      const text = raw.toString('utf8');
      let signed = new URLSearchParams(text).get('signed_request') || '';
      if (!signed) {
        try { signed = JSON.parse(text).signed_request || ''; } catch { signed = ''; }
      }
      const data = parseSignedRequest(signed, cfg.appSecret);
      const userId = data && data.user_id ? String(data.user_id) : '';
      if (!userId) return send(400, 'Invalid signed_request');
      const deleted = bot.forgetCustomer(userId);
      const code = crypto.randomBytes(8).toString('hex');
      bot.store.rememberDeletion(code, { receivedAt: new Date().toISOString(), deleted });
      return sendJson(200, {
        url: `${PUBLIC_ORIGIN}/data-deletion?code=${code}`,
        confirmation_code: code,
      });
    }
  });
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function sendFile(res, name, type, cache) {
  const file = path.join(PUBLIC, name);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, cache ? { 'Content-Type': type, 'Cache-Control': cache } : { 'Content-Type': type });
    res.end(buf);
  });
}
module.exports = { createServer, verifySignature };
