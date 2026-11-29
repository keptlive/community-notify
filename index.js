"use strict";
// community-notify: member accounts and notifications for small community
// websites. See README.md and docs/integration.md.
//
//   const { createNotify } = require("community-notify");
//   const members = createNotify({ dir, baseUrl, siteName, admins, mail });
//   if (await members.handle(req, res)) return;   // in your request handler
//   members.start();                               // once, when listening
const path = require("node:path");
const crypto = require("node:crypto");
const { createStore, ensurePrivateDir } = require("./lib/store");
const { createPush } = require("./lib/push");
const { createMailer } = require("./lib/mail");
const { createDelivery } = require("./lib/delivery");
const { createAccounts } = require("./lib/accounts");
const { createKeyring } = require("./lib/keys");
const { createPages } = require("./lib/pages");
const { createRoutes } = require("./lib/routes");
const { json, createLimiter, addressHasher } = require("./lib/http");
const { normalEmail, validToken, validTopicId, cleanText, headerSafe, ref } = require("./lib/util");

const TICK_MS = 15e3;

function createNotify(options = {}) {
  const log = options.log || console;
  if (!options.dir) throw new Error("createNotify: options.dir (a private data folder) is required");
  const dir = path.resolve(options.dir);
  let base;
  try {
    base = new URL(String(options.baseUrl || ""));
  } catch {
    throw new Error("createNotify: options.baseUrl must be the site's public origin, like https://www.example.org");
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("createNotify: baseUrl must be http(s)");
  const baseUrl = base.origin; // no path, no trailing slash
  const siteName = headerSafe(options.siteName || base.hostname, 80);
  let prefix = options.prefix || "/public/notify/";
  if (!/^\/([A-Za-z0-9._~-]+\/)*$/.test(prefix) || prefix === "/") throw new Error('createNotify: prefix looks like "/public/notify/" (starts and ends with "/")');
  const storageKey = String(options.storageKey || "community-notify-account");
  const accountUrl = baseUrl + prefix;
  const admins = new Set((options.admins || []).map(normalEmail).filter(Boolean));

  // Topics members can choose: [{ id, name, description, default }].
  const topics = new Map();
  for (const t of options.topics || []) {
    if (!validTopicId(t.id)) throw new Error(`createNotify: topic id "${t.id}" may use letters, digits and . _ : - (up to 64 characters)`);
    topics.set(t.id, {
      id: t.id,
      name: cleanText(t.name || t.id, 80, true),
      description: cleanText(t.description || "", 300, true),
      default: t.default === true,
    });
  }
  const topicName = (id) => (topics.get(id) || {}).name || id;

  const embedOrigins = new Set(
    (options.embedOrigins || []).map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        throw new Error(`createNotify: embedOrigins entry "${o}" is not an origin like https://news.example.org`);
      }
    }),
  );

  ensurePrivateDir(dir);
  const store = options.store || createStore(dir, { onError: (e) => log.error("community-notify: could not save:", e.message) });
  const outbox = options.outbox || {};
  const mailConfig = options.mail ? { ...options.mail } : outbox.mail || process.env.COMMUNITY_NOTIFY_MAIL_OUTBOX ? {} : null;
  if (outbox.mail || process.env.COMMUNITY_NOTIFY_MAIL_OUTBOX) {
    mailConfig.outbox = outbox.mail || process.env.COMMUNITY_NOTIFY_MAIL_OUTBOX;
  }
  const mailer = createMailer(mailConfig, { siteName, baseUrl, log });
  const pushOn = options.push !== false;
  const push = pushOn
    ? createPush({
        keyFile: path.join(dir, "vapid.json"),
        subject: (options.push && options.push.subject) || baseUrl,
        outbox: outbox.push || process.env.COMMUNITY_NOTIFY_PUSH_OUTBOX || "",
        respond: outbox.pushRespond,
      })
    : null;
  if (push && (outbox.push || process.env.COMMUNITY_NOTIFY_PUSH_OUTBOX)) log.log(`community-notify: push TEST OUTBOX: nothing is sent to push services`);

  const sw = {
    url: (options.serviceWorker && options.serviceWorker.url) || prefix + "sw.js",
    scope: (options.serviceWorker && options.serviceWorker.scope) || prefix,
  };
  const serveManifest = options.manifest === undefined || options.manifest === true;
  const manifest = serveManifest ? prefix + "manifest.webmanifest" : typeof options.manifest === "string" ? options.manifest : null;

  // An absolute icon address, so it also works on other sites (embed, sw.js).
  const icon = options.icon ? new URL(options.icon, baseUrl).href : null;
  const publicConfig = () => ({
    siteName,
    baseUrl,
    prefix,
    storageKey,
    publicKey: push ? push.publicKey : null,
    serviceWorker: sw,
    email: mailer.enabled,
    push: !!push,
    signups: typeof options.signups === "function" ? options.signups() !== false : options.signups !== false,
    topics: [...topics.values()].map(({ id, name, description }) => ({ id, name, description })),
    icon,
  });

  // A push service can take some seconds to know a subscription it has just
  // made: for that long its "gone" answer is not believed, and the first
  // notification is tried more than once (docs/configuration.md, "New
  // devices"). Times in milliseconds since the device was added.
  const pushOptions = options.push && typeof options.push === "object" ? options.push : {};
  const DAY_MS = 24 * 60 * 60e3; // no wait here is longer (and a timer cannot hold much more)
  const newDeviceGrace = Number.isFinite(pushOptions.newDeviceGrace) ? Math.min(DAY_MS, Math.max(0, pushOptions.newDeviceGrace)) : 2 * 60e3;
  const welcomeGiven = Array.isArray(pushOptions.welcomeAfter)
    ? pushOptions.welcomeAfter.filter((n) => Number.isFinite(n) && n >= 0).map((n) => Math.min(DAY_MS, n)).slice(0, 8)
    : [];
  const welcomeAfter = welcomeGiven.length ? welcomeGiven : [2000, 15000, 60000];
  // The last try must come after the grace: only then is "gone" believed,
  // and a subscription that never worked removed with its empty account.
  if (Math.max(...welcomeAfter) < newDeviceGrace) welcomeAfter.push(newDeviceGrace + Math.min(10000, newDeviceGrace));

  const ctx = {
    log,
    options,
    store,
    push,
    newDeviceGrace,
    welcomeAfter,
    mailer,
    siteName,
    baseUrl,
    baseOrigin: baseUrl,
    prefix,
    accountUrl,
    admins,
    topics,
    topicName,
    embedOrigins,
    development: options.development === true,
    limiter: createLimiter(),
    addressOf: addressHasher({ trustProxy: options.trustProxy === true, clientIp: options.clientIp }),
    keyring: createKeyring(dir, options.apiKeys || []),
    publicConfig,
    serveManifest,
    transports: options.transports,
  };
  ctx.delivery = createDelivery(ctx);
  ctx.accounts = createAccounts(ctx);
  ctx.pages = createPages({ prefix, siteName, baseUrl, publicConfig, manifest, icon });
  const routes = createRoutes(ctx);
  const { delivery, accounts } = ctx;

  // --- the HTTP entry point ---
  // Only paths under the prefix, as sent. Nothing is percent-decoded: every
  // route name is plain ASCII, so "%2F" (an encoded "/") or "//host/..."
  // never reaches a route.
  async function handle(req, res) {
    const raw = String(req.url || "");
    if (!raw.startsWith("/") || raw.startsWith("//")) return false;
    let url;
    try {
      url = new URL(raw, "http://localhost");
    } catch {
      return false;
    }
    const rawPath = url.pathname;
    if (rawPath + "/" === prefix && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(308, { Location: prefix + url.search });
      res.end();
      return true;
    }
    if (!rawPath.startsWith(prefix)) return false;
    const route = rawPath.slice(prefix.length);
    try {
      const answered = await routes.handle(req, res, route, url);
      if (answered) return true;
      return json(res, 404, { error: "There is no such route." });
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return true;
      }
      const cors =
        (route.startsWith("api/embed/") || route === "api/config") && embedOrigins.has(req.headers.origin)
          ? { "Access-Control-Allow-Origin": req.headers.origin, Vary: "Origin" }
          : {};
      if (e && e.expose) {
        const body = { error: e.message };
        if (e.report) body.report = e.report;
        if (e.held) body.held = true;
        return json(res, e.status || 400, body, cors);
      }
      log.error("community-notify: request failed:", e);
      return json(res, 500, { error: "Something went wrong on our side. Please try again." }, cors);
    }
  }

  // --- for the host application ---
  const getAccount = (token) => (validToken(token) ? accounts.hostView(token) : null);
  const isAdmin = (token) => validToken(token) && accounts.isAdmin(token);

  // The calendar's notify contract: one channel, true only when the channel
  // reports a delivery.
  async function notify({ token, channel, title, body, url, unsubscribe } = {}) {
    if (!validToken(token) || !store.get(token)) return false;
    if (channel !== "email" && channel !== "push" && !delivery.transport(channel)) return false;
    let message;
    try {
      message = delivery.message({ title, body, url }, { strict: false });
    } catch {
      return false;
    }
    if (channel === "push" && message.url) message.tag = "n-" + crypto.createHash("sha256").update(message.url).digest("hex").slice(0, 16);
    const r = await delivery.toAccount(token, message, { channels: [channel], email: { unsubscribe } });
    store.save();
    return r.delivered === true;
  }

  // General use: deliver by the member's own preference; reports what was sent.
  async function send(token, { title, body, url, tag } = {}) {
    if (!validToken(token) || !store.get(token)) return { delivered: false, sent: [], push: null, email: null, error: "no such account" };
    let message;
    try {
      message = delivery.message({ title, body, url, tag }, { strict: false });
    } catch (e) {
      return { delivered: false, sent: [], push: null, email: null, error: e.message };
    }
    const r = await delivery.toAccount(token, message);
    store.save();
    return r;
  }

  // Everyone following a topic, by their preferences. Logged; with `at`
  // it is kept and sent later (start() must be running).
  // wait: false resolves once the send is logged, and it runs in the background.
  function sendToTopic(topic, message, { channels, at, idempotencyKey, window, wait = true } = {}) {
    return delivery.submit({ target: { topic }, input: message || {}, channels, at, idempotencyKey, window, source: "host", wait });
  }

  // Raw email for the host's own messages (receipts, digests). Same
  // transport and the same header safety as everything else.
  const sendEmail = (m) => mailer.send(m || {});

  // The forum hub's shape: how many devices took the push.
  async function pushToAccount(token, message) {
    if (!validToken(token)) return 0;
    let m;
    try {
      m = delivery.message(message || {}, { strict: false });
    } catch {
      return 0;
    }
    const r = await delivery.pushToAccount(token, m);
    store.save();
    return r.accepted;
  }

  function findAccountByEmail(email) {
    const e = normalEmail(email);
    return e ? store.findByEmail(e) : null;
  }

  // A small namespaced bag per account for the host's own fields (a forum's
  // voting identity, say). JSON values, at most 64 KB per namespace.
  function getData(token, ns) {
    const a = store.get(token);
    return a && Object.hasOwn(a.data, ns) ? structuredClone(a.data[ns]) : undefined;
  }
  function setData(token, ns, value) {
    const a = store.get(token);
    if (!a || typeof ns !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(ns)) return false;
    if (value === undefined) delete a.data[ns];
    else {
      const text = JSON.stringify(value);
      if (text.length > 64 * 1024) throw new Error("setData: at most 64 KB per namespace");
      a.data[ns] = JSON.parse(text);
    }
    a.updated = Date.now();
    store.save();
    return true;
  }

  const subscribers = (topic) => (validTopicId(topic) ? store.subscribers(topic) : []);

  // Stop a member's email (or one topic) from the host's own unsubscribe
  // links, e.g. links a forum hub sent before it moved to this module.
  function unsubscribeAccount(token, topic) {
    const a = store.get(token);
    if (!a) return false;
    if (topic) accounts.unsubscribe(token, topic);
    else {
      a.emailOff = true;
      store.save();
    }
    return true;
  }

  // The hourly clean-up (start() runs it): forgets old rate-limit entries,
  // expired sign-ins and message text, and removes device-only accounts
  // left with no device. A host that never calls start() can call this.
  function cleanUp() {
    ctx.limiter.prune();
    accounts.prune();
    const accountsRemoved = accounts.pruneAccounts();
    store.sweep();
    store.save();
    return { accountsRemoved };
  }

  let timer = null,
    sweeper = null;
  function start() {
    accounts.start();
    if (timer) return;
    const tick = () =>
      delivery.tick().catch((e) => log.error("community-notify: scheduled sends failed:", e));
    timer = setInterval(tick, options.tickMs || TICK_MS);
    timer.unref?.();
    sweeper = setInterval(() => {
      try {
        cleanUp();
      } catch (e) {
        log.error("community-notify: hourly clean-up failed:", e.message);
      }
    }, 3600e3);
    sweeper.unref?.();
    tick();
  }
  function stop() {
    clearInterval(timer);
    clearInterval(sweeper);
    timer = sweeper = null;
    accounts.stop();
    try {
      if (typeof store.flush === "function") {
        store.save();
        store.flush();
      } else store.save();
    } catch (e) {
      log.error("community-notify: could not save on stop:", e.message);
    }
    if (push) push.close();
  }

  return {
    handle,
    getAccount,
    isAdmin,
    notify,
    send,
    start,
    stop,
    // more for hosts
    sendToTopic,
    sendEmail,
    pushToAccount,
    findAccountByEmail,
    subscribe: (token, topic) => accounts.subscribe(token, topic),
    unsubscribe: (token, topic) => accounts.unsubscribe(token, topic),
    subscribers,
    unsubscribeAccount,
    getData,
    setData,
    overview: () => routes.overview(),
    tick: () => delivery.tick(),
    cleanUp,
    message: (id) => delivery.get(id),
    publicKey: push ? push.publicKey : null,
    config: publicConfig,
    prefix,
    storageKey,
    dir,
    store,
    ref,
  };
}

module.exports = { createNotify };
