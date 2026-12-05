'use strict';
const { loadConfig } = require('./config');
const { makeLogger } = require('./log');
const { Store } = require('./store');
const { Graph } = require('./graph');
const { LLM } = require('./llm');
const { buildProviders } = require('./ai-router');
const { Bot } = require('./bot');
const { Push } = require('./push');
const { createServer } = require('./server');
const { withPage } = require('./pages');

function build(env = process.env) {
  const cfg = loadConfig(env);
  const log = makeLogger(cfg.logLevel);
  const store = new Store(cfg.dataDir, { historyTurns: cfg.historyTurns });
  const graph = new Graph(cfg, log);
  const llm = new LLM(cfg);
  const push = new Push(cfg, store, log);
  const bot = new Bot({ cfg, store, graph, llm, log, push });
  const server = createServer({ cfg, bot, log });
  return { cfg, log, store, graph, llm, bot, push, server };
}

if (require.main === module) {
  const app = build();
  const { cfg, log } = app;
  const aiConfigured = cfg.aiRouterEnabled && app.llm.configured();
  const mandatory = ['VERIFY_TOKEN', 'APP_SECRET', 'APP_ID', 'PAGE_ACCESS_TOKEN'];
  const missing = mandatory.filter((k) => !process.env[k]);
  if (!aiConfigured) missing.push(...['LLM_BASE_URL', 'LLM_MODEL'].filter((k) => !process.env[k]));
  if (missing.length) log.warn(`Missing env: ${missing.join(', ')} – bot will not work fully until set.`);
  app.llm.systemPrompt(); // fail fast if prompt file is missing
  const purge = () => { const n = app.store.purge(cfg.dataRetentionDays); if (n) log.info(`purged ${n} inactive chats (> ${cfg.dataRetentionDays} days)`); };
  purge(); setInterval(purge, 24 * 3600e3).unref();
  const unpaused = app.bot.clearAutomatedPauses();
  if (unpaused.length) log.info(`resumed ${unpaused.length} chat(s) paused by automated Page echoes`);
  const resumedBackups = app.bot.resumeBotcakeBackups();
  if (resumedBackups) log.info(`resumed ${resumedBackups} Main booking-form backup check(s) after restart`);
  app.bot.startFollowups();
  // Read-only, privacy-limited diagnostic for missing fixed TV reminders after
  // a restart. No customer message content or full customer identifiers logged.
  const recentReminderCutoff = Date.now() - 30 * 60 * 1000;
  for (const t of Object.values(app.store.data.threads || {})) {
    const startedAt = Number(t.returningTvVideoStartedAt) || 0;
    if (!startedAt || startedAt < recentReminderCutoff || !t.returningTvVideoLatestMid
        || t.returningTvVideoReminderAttemptAt) continue;
    const flags = [
      t.firstInquirySentAt ? 'first-welcome' : '',
      t.optedOut ? 'opt-out' : '',
      t.standby ? 'standby' : '',
      t.handedOff ? (Number(t.handoffAt) >= startedAt ? 'current-handoff' : 'old-handoff') : '',
      t.bookingStaffOnly ? (Number(t.bookingConfirmedAt) >= startedAt ? 'current-booking-staff' : 'old-booking-staff') : '',
      t.bookingDone ? (Number(t.bookingDoneAt) >= startedAt ? 'current-booking-done' : 'old-booking-done') : '',
      t.bookingFormSent ? (Number(t.formSentAt) >= startedAt ? 'current-form' : 'old-form') : '',
      t.gateClosed ? 'closed-quote-gate' : '',
      t.returningTvVideoReceived ? 'video-received' : '',
      Number(t.applianceQuickReplyMutedAt) >= Number(t.lastUserTs) ? 'faq-priority' : '',
    ].filter(Boolean);
    log.info(`pending video reminder diagnostic …${String(t.psid || '').slice(-4)}: ${flags.join(',') || 'no-blocking-flags'}`);
  }
  const livePages = (cfg.pages || []).filter((p) => p.token).map((p) => p.key).join('+') || 'none';
  const heldPages = (cfg.pages || []).filter((p) => p.id && !p.token).map((p) => p.key);
  if (cfg.mainProtected) log.info('Main Branch protection: ON | Main Page ID pinned | Cavite credentials and events ignored');
  log.info(`Main Branch first-inquiry greeting: ${cfg.mainFirstInquiryEnabled && livePages.split('+').includes('main') ? 'enabled' : 'off'}`);
  log.info(`Cavite fixed inquiry greeting: ${cfg.caviteFirstInquiryEnabled
    ? (livePages.split('+').includes('cavite') ? 'enabled' : 'waiting for Cavite Page token')
    : 'off'}`);
  const aiNames = cfg.aiRouterEnabled ? buildProviders(cfg).map((p) => `${p.name}${p.model ? `(${p.model})` : ''}`) : [];
  log.info(`AI providers in order: ${aiNames.length ? aiNames.join(' -> ') : 'none'} (AI_PROVIDER_ORDER=${cfg.aiProviderOrder || ''})`);
  app.server.listen(cfg.port, () => log.info(`JMAG's Messenger bot listening on :${cfg.port} | BOT_ENABLED=${cfg.botEnabled} | allowlist=${cfg.testPsids.length} | hours=${cfg.activeHours || '24/7'} | schedule=${cfg.schedule || 'always'} | pages=${livePages}${heldPages.length ? ` | no-token=${heldPages.join('+')}` : ''}`));
  if (app.bot.dashboardBookings && app.bot.dashboardBookings.enabled()) {
    const mirrorBookings = () => app.bot.dashboardBookings.sync().catch(() => log.warn('booking dashboard sync failed'));
    mirrorBookings();
    setInterval(mirrorBookings, 45000).unref();
  }
  // Read Messenger Page Inbox custom labels back into Desk marks so the inbox stays the
  // source of truth. No-ops without a Page token. Make sure the mark labels exist first.
  if (app.bot.labelSync && app.bot.labelSync.enabled()) {
    const syncLabels = () => app.bot.labelSync.sync().catch(() => log.warn('label sync failed'));
    app.bot.ensureDeskLabels().then(syncLabels).catch(() => { syncLabels(); });
    setInterval(syncLabels, app.bot.labelSync.intervalMs()).unref();
  }
  // Read-only Page token probe every 15 minutes. Do not confuse HTTP /health
  // with Messenger availability: the server can be up while OAuth is expired.
  // No customer messages or credentials are sent to the logs.
  const checkMessengerTokens = async () => {
    for (const page of cfg.pages || []) {
      if (!page.id || !page.token) continue;
      const prev = app.graph.tokenHealth.get(page.id)?.status || 'unchecked';
      try {
        await withPage(page, () => app.graph.call('GET', `${page.id}/conversations`, {
          params: { fields: 'id', limit: '1' },
        }));
        if (prev !== 'valid') log.info(`Messenger token check OK for ${page.key || 'page'}`);
      } catch (e) {
        const expired = Number(e.body?.error?.code) === 190;
        const status = expired ? 'expired' : 'error';
        app.graph.tokenHealth.set(page.id, { status, checkedAt: new Date().toISOString() });
        if (prev !== status) {
          log.warn(`Messenger token check ${status} for ${page.key || 'page'} (HTTP ${Number(e.status) || 'network'})`);
        }
      }
    }
  };
  checkMessengerTokens().catch(() => log.warn('Messenger token health probe unexpected failure'));
  setInterval(() => checkMessengerTokens().catch(() => {}), 15 * 60 * 1000).unref();

  // Operator-only read-only Meta token identity audit; does not alter message handling.
  if (process.env.JMAGS_MAIN_TOKEN_AUDIT === 'true') {
    const { auditMainToken } = require('./main-token-audit');
    auditMainToken(process.env, log).catch(() => log.warn('MAIN_TOKEN_AUDIT=unexpected_failure'));
  }
  if (process.env.AI_SMOKE_TEST_ON_STARTUP === 'true') {
    // Synthetic-only connectivity check. Its own guard refuses to run if
    // customer replies or external customer routing are enabled.
    const { runProviderSmokeTest } = require('./ai-smoke-test');
    runProviderSmokeTest({ cfg, env: process.env, log }).catch(() =>
      log.warn('AI_SMOKE_FAILED: internal error (details suppressed)'));
  }
  const stop = async () => { log.info('shutting down'); app.server.close(); await app.bot.idle(); app.store.flush(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
module.exports = { build };
