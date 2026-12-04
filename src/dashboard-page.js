'use strict';
// Login page for JMAG's Operations (the video review page was removed in Dec 2026). No build step.

const WINDOW_ERROR = 'Lampas na sa 24 oras, i-reply sa Business Suite';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function shell({ title, body, refresh }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#1e1a4d">
  ${refresh ? '<meta http-equiv="refresh" content="30">' : ''}
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="JMAG Ops">
  <title>${esc(title)}</title>
  <link rel="manifest" href="/manifest.webmanifest?v=2">
  <link rel="icon" href="/icons/favicon-32.png?v=2" sizes="32x32" type="image/png">
  <link rel="icon" href="/icons/favicon-16.png?v=2" sizes="16x16" type="image/png">
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png?v=2">
  <link rel="stylesheet" href="/dashboard.css">
</head>
<body>
${body}
<script src="/dashboard.js"></script>
<script src="/copy-form-link.js"></script>
</body>
</html>`;
}

function loginPage(error, next) {
  const ops = next === '/ops';
  const msg = error === 'missing'
    ? 'Dashboard password is not set on the server yet.'
    : error === 'bad'
      ? 'Wrong password.'
      : ops
        ? 'Enter the dashboard password to open operations.'
        : 'Enter the dashboard password to see new videos and photos.';
  const nextField = ops ? '<input type="hidden" name="next" value="/ops">' : '';
  return shell({
    title: ops ? "JMAG's Operations" : "JMAG's Video Review",
    refresh: false,
    body: `<header><h1>${ops ? "JMAG's Operations" : "JMAG's Video Review"}</h1><p class="lede">${esc(msg)}</p></header>
<main>
  <form method="post" action="/dashboard/login">
    <label for="password">Password</label>
    <div class="password-field">
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button type="button" class="peek" id="toggle-password" aria-label="Ipakita/Itago ang password" aria-pressed="false">
        <svg class="eye" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path fill="none" stroke="currentColor" stroke-width="2" d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/>
          <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/>
          <path class="slash" fill="none" stroke="currentColor" stroke-width="2" d="M4 20L20 4"/>
        </svg>
      </button>
    </div>
    ${nextField}
    <div class="row"><button type="submit">Log in</button></div>
  </form>
</main>`,
  });
}

module.exports = { loginPage, esc, WINDOW_ERROR };
