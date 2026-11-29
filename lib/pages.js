"use strict";
// What the module serves besides its JSON API: the account page, its script
// and styles, the client script for other pages, the service worker, the
// embed widget, a web app manifest and the unsubscribe pages.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { escHtml, jsonForHtml } = require("./util");

const WEB = path.join(__dirname, "..", "web");
const TYPES = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; " +
  "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin" };

function createPages(ctx) {
  const { prefix, siteName, baseUrl, publicConfig, manifest, icon } = ctx;
  const CONFIG_MARK = '"__COMMUNITY_NOTIFY_CONFIG__"';

  // Static files, read once. client.js, sw.js and embed.js carry the site's
  // settings, written in where the marker is. The settings are read again
  // on every request (signups may be paused while the site runs); the files
  // are rebuilt only when they changed.
  const templates = new Map();
  function addAsset(name, file, extraHeaders = {}) {
    templates.set(name, {
      text: fs.readFileSync(path.join(WEB, file), "utf8"),
      headers: { "Content-Type": TYPES[path.extname(file)], "Cache-Control": "no-cache", ...extraHeaders },
    });
  }
  const crossOrigin = { "Cross-Origin-Resource-Policy": "cross-origin", "Access-Control-Allow-Origin": "*" };
  addAsset("client.js", "client.js");
  addAsset("account.js", "account.js");
  addAsset("account.css", "account.css");
  // A host page may register the worker with a wider scope (up to "/").
  addAsset("sw.js", "sw.js", { "Service-Worker-Allowed": "/", ...crossOrigin });
  addAsset("embed.js", "embed.js", crossOrigin);

  const assets = new Map();
  let builtFor = null;
  function build() {
    const config = JSON.stringify(publicConfig()).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    if (config === builtFor) return;
    builtFor = config;
    for (const [name, t] of templates) {
      // A function as the replacement: "$&" or "$'" in a setting stays text.
      const body = Buffer.from(t.text.includes(CONFIG_MARK) ? t.text.replace(CONFIG_MARK, () => config) : t.text);
      assets.set(name, {
        body,
        etag: '"' + crypto.createHash("sha256").update(body).digest("base64url").slice(0, 22) + '"',
        headers: t.headers,
      });
    }
  }
  build();

  function serveAsset(req, res, name) {
    build();
    const a = assets.get(name);
    if (!a) return false;
    if (req.headers["if-none-match"] === a.etag) {
      res.writeHead(304, { ...BASE_HEADERS, ETag: a.etag, "Cache-Control": a.headers["Cache-Control"] });
      res.end();
      return true;
    }
    res.writeHead(200, { ...BASE_HEADERS, ...a.headers, ETag: a.etag, "Content-Length": a.body.length });
    res.end(req.method === "HEAD" ? undefined : a.body);
    return true;
  }

  function html(res, status, body, headers = {}) {
    res.writeHead(status, {
      ...BASE_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": PAGE_CSP,
      "X-Frame-Options": "DENY",
      ...headers,
    });
    res.end(body);
    return true;
  }

  const head = (title) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="referrer" content="same-origin"><title>${escHtml(title)}</title>` +
    `<link rel="stylesheet" href="${prefix}account.css">` +
    (manifest ? `<link rel="manifest" href="${escHtml(manifest)}">` : "") +
    (icon ? `<link rel="icon" href="${escHtml(icon)}"><link rel="apple-touch-icon" href="${escHtml(icon)}">` : "") +
    `<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">` +
    `</head>`;

  const top = `<header class="cn-top"><a class="cn-site" href="${escHtml(baseUrl)}/">${escHtml(siteName)}</a></header>`;

  // The account page. Every part is here and hidden; account.js shows the
  // parts that fit and fills in the text (never as HTML).
  function accountPage(res) {
    const body = `${head(`Your account · ${siteName}`)}<body>
<main class="cn" id="cn">
${top}
<h1 id="cn-title">Your account</h1>
<p id="cn-status" class="cn-status" role="status" aria-live="polite" hidden></p>
<noscript><p class="cn-status cn-error">This page needs JavaScript to sign you in.</p></noscript>

<section id="cn-finish" class="cn-card" hidden>
  <h2 id="cn-finish-title">Finish signing in</h2>
  <p id="cn-finish-text">One more tap signs you in on this device.</p>
  <button type="button" id="cn-finish-btn" class="cn-primary">Finish signing in</button>
</section>

<section id="cn-signed-out" class="cn-card" hidden>
  <h2>Sign in or sign up</h2>
  <p>We email you a link and a 6-digit code. No password.</p>
  <form id="cn-signin-form" novalidate>
    <label for="cn-email">Email</label>
    <input id="cn-email" name="email" type="email" autocomplete="email" inputmode="email" required maxlength="254">
    <label for="cn-name">Your name <span class="cn-muted">(for a new account)</span></label>
    <input id="cn-name" name="name" type="text" autocomplete="name" maxlength="60">
    <button type="submit" class="cn-primary">Email me a link</button>
  </form>
  <div id="cn-push-only" hidden>
    <p class="cn-or">Or skip email</p>
    <button type="button" id="cn-push-only-btn">Turn on notifications on this device</button>
    <p class="cn-muted">No email needed. You can add one later.</p>
  </div>
  <div id="cn-push-only-help" class="cn-help" hidden></div>
</section>

<section id="cn-code-step" class="cn-card" hidden>
  <h2>Check your email</h2>
  <p id="cn-sent-to"></p>
  <form id="cn-code-form" novalidate>
    <label for="cn-code">Code from the email</label>
    <input id="cn-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="[0-9 ]*">
    <button type="submit" class="cn-primary">Continue</button>
  </form>
  <p><button type="button" id="cn-different" class="cn-link">Use a different address</button></p>
</section>

<section id="cn-signed-in" hidden>
  <p id="cn-welcome" class="cn-note" hidden></p>

  <div class="cn-card">
    <h2>Notifications on this device</h2>
    <p id="cn-push-state"></p>
    <button type="button" id="cn-push-toggle" class="cn-primary" hidden>Turn on notifications</button>
    <div id="cn-push-help" class="cn-help" hidden></div>
    <button type="button" id="cn-test" hidden>Send me a test notification</button>
  </div>

  <div class="cn-card" id="cn-topics-card" hidden>
    <h2>What to hear about</h2>
    <fieldset id="cn-topics"><legend class="cn-muted">Pick any. Changes save on their own.</legend></fieldset>
  </div>

  <div class="cn-card">
    <h2>Email</h2>
    <p id="cn-email-text"></p>
    <button type="button" id="cn-email-on" hidden>Turn email back on</button>
    <form id="cn-email-form" novalidate>
      <label for="cn-new-email" id="cn-new-email-label">Email address</label>
      <input id="cn-new-email" type="email" autocomplete="email" inputmode="email" maxlength="254">
      <button type="submit" id="cn-email-btn">Send a confirmation link</button>
    </form>
    <div id="cn-email-code" hidden>
      <p id="cn-email-sent"></p>
      <form id="cn-email-code-form" novalidate>
        <label for="cn-email-code-input">Code from the email</label>
        <input id="cn-email-code-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="7">
        <button type="submit">Confirm</button>
      </form>
    </div>
  </div>

  <div class="cn-card">
    <h2>How to reach you</h2>
    <label for="cn-prefer">Send notifications by</label>
    <select id="cn-prefer">
      <option value="auto">Phone or computer, else email</option>
      <option value="push">Phone or computer only</option>
      <option value="email">Email only</option>
      <option value="both">Both</option>
    </select>
    <label for="cn-profile-name">Your name</label>
    <div class="cn-row"><input id="cn-profile-name" type="text" autocomplete="name" maxlength="60"><button type="button" id="cn-name-save">Save</button></div>
  </div>

  <div class="cn-card" id="cn-devices-card" hidden>
    <h2>Your devices</h2>
    <ul id="cn-devices" class="cn-list"></ul>
  </div>

  <div class="cn-card" id="cn-admin" hidden>
    <h2>Admin</h2>
    <p id="cn-admin-counts"></p>
    <form id="cn-admin-form" novalidate>
      <label for="cn-admin-topic">Send to everyone following</label>
      <select id="cn-admin-topic"></select>
      <label for="cn-admin-title">Title</label>
      <input id="cn-admin-title" type="text" maxlength="120">
      <label for="cn-admin-body">Message</label>
      <textarea id="cn-admin-body" rows="3" maxlength="2000"></textarea>
      <label for="cn-admin-url">Link <span class="cn-muted">(optional)</span></label>
      <input id="cn-admin-url" type="url" inputmode="url" maxlength="1024" placeholder="https://">
      <button type="submit" class="cn-primary">Send</button>
    </form>
    <p id="cn-admin-result" class="cn-muted"></p>
  </div>

  <div class="cn-card">
    <button type="button" id="cn-signout">Sign out on this device</button>
    <details class="cn-danger">
      <summary>Delete my account</summary>
      <p>This removes your account, your devices and your choices. It cannot be undone.</p>
      <button type="button" id="cn-delete">Delete my account</button>
    </details>
  </div>
</section>
<p><a id="cn-return" class="cn-link" href="${escHtml(baseUrl)}/" hidden>Back</a></p>
</main>
<script type="application/json" id="cn-config">${jsonForHtml(publicConfig())}</script>
<script src="${prefix}client.js"></script>
<script src="${prefix}account.js"></script>
</body></html>`;
    return html(res, 200, body);
  }

  // A small page with a heading, a paragraph and optional extra HTML.
  function simplePage(res, status, title, text, extraHtml = "") {
    return html(
      res,
      status,
      `${head(`${title} · ${siteName}`)}<body><main class="cn">${top}<div class="cn-card"><h1>${escHtml(title)}</h1><p>${escHtml(text)}</p>${extraHtml}</div></main></body></html>`,
    );
  }

  // The unsubscribe page: a form that POSTs to the same address, so link
  // scanners that open every link in an email never unsubscribe anyone.
  function unsubscribeForm(res, action, what) {
    return simplePage(
      res,
      200,
      "Unsubscribe",
      what,
      `<form method="post" action="${escHtml(action)}"><button type="submit" class="cn-primary">Unsubscribe</button></form>` +
        `<p class="cn-muted"><a href="${prefix}">Manage your account</a></p>`,
    );
  }

  function manifestJson(res) {
    const icons = icon ? [{ src: icon, sizes: "any", purpose: "any" }] : [];
    const body = JSON.stringify({
      name: siteName,
      short_name: siteName.slice(0, 24),
      start_url: prefix,
      scope: prefix,
      display: "standalone",
      background_color: "#ffffff",
      theme_color: "#2f5d8a",
      icons,
    });
    res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(body);
    return true;
  }

  return { serveAsset, accountPage, simplePage, unsubscribeForm, manifestJson, html };
}

module.exports = { createPages, PAGE_CSP };
