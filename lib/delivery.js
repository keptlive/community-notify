"use strict";
// Delivery: turns "tell this member" or "tell everyone following this topic"
// into pushes and emails, by each member's own preference, and keeps a log.
//
// Transports are the seam for new ways to reach people. Each one is
//   { name, reaches(account) => boolean,
//     deliver({ token, account, message, email }) => Promise<{ ok, ... }> }
// Web Push and email are built in. Others (SMS, a chat bridge) are passed as
// options.transports and are used when a send names them in `channels`.
const { randomId, ref, cleanText, headerSafe, safeLink, validTopicId, fail } = require("./util");
const mail = require("./mail");
const { payloadOf, MAX_PAYLOAD } = require("./push");

const MAX_TITLE = 120;
const MAX_BODY = 2000;
const MAX_AHEAD = 366 * 86400e3;
const ACCOUNT_CONCURRENCY = 8;
const PREFERENCES = ["auto", "push", "email", "both"];
// A device whose push service keeps failing (not "gone", which removes it at
// once) is dropped after this many failures in a row spread over this long.
const DROP_AFTER_FAILS = 10;
const DROP_AFTER_MS = 3 * 86400e3;

function createDelivery(ctx) {
  const { store, push, mailer, siteName, baseUrl, accountUrl, topicName, log, newDeviceGrace = 0 } = ctx;
  const extra = new Map((ctx.transports || []).map((t) => [t.name, t]));
  for (const name of extra.keys())
    if (name === "push" || name === "email" || !/^[a-z][a-z0-9_-]{0,31}$/.test(name))
      throw new Error(`transport name "${name}" is not allowed`);

  // --- built-in transports ---
  const pushTransport = {
    name: "push",
    reaches: (a) => !!push && a.devices.length > 0,
    async deliver({ token, message }) {
      const r = await pushToAccount(token, message);
      return { ok: r.accepted > 0, ...r };
    },
  };
  const emailTransport = {
    name: "email",
    reaches: (a) => mailer.enabled && a.emailVerified && !!a.email && !a.emailOff,
    async deliver({ token, account, message, email = {} }) {
      const m = notificationEmail(token, account, message, email);
      const ok = await mailer.send({ to: account.email, ...m });
      store.bump(ok ? "email_ok" : "email_failed");
      return { ok };
    },
  };

  // Sends one push to every device on an account. A device whose push service
  // answers 404/410 is gone (the browser dropped it) and is removed, unless
  // the device was added moments ago: a push service can take some seconds
  // to know a subscription it has just made, and says "gone" until it does.
  async function pushToAccount(token, message) {
    const a = store.get(token);
    const out = { accepted: 0, failed: 0, removed: 0 };
    if (!a || !push || !a.devices.length) return out;
    const devices = a.devices.slice(); // the live list may change while this runs
    const results = await push.fanout(devices, message);
    const gone = new Set();
    const now = Date.now();
    results.forEach((r, i) => {
      const d = devices[i];
      if (r.ok) {
        out.accepted++;
        delete d.failing;
      } else if (r.gone && now - (d.created || 0) >= newDeviceGrace) gone.add(d.endpoint);
      else {
        out.failed++;
        if (r.gone) {
          // Says nothing about the device yet: kept, and not counted against it.
          log.error(`community-notify: push to ${ref(token)} device ${d.id}: the push service answered ${r.status} for a device added ${Math.round((now - d.created) / 1000)} s ago; kept`);
          return;
        }
        log.error(`community-notify: push to ${ref(token)} device ${d.id} failed: ${r.status} ${r.detail || ""}`);
        // A payload this server refused to send says nothing about the device.
        if (r.status === 413) return;
        d.failing = { since: d.failing ? d.failing.since : now, count: (d.failing ? d.failing.count : 0) + 1 };
        if (d.failing.count >= DROP_AFTER_FAILS && now - d.failing.since >= DROP_AFTER_MS) gone.add(d.endpoint);
      }
    });
    store.bump("push_ok", out.accepted);
    store.bump("push_failed", out.failed);
    if (gone.size) {
      out.removed = store.removeDevices(token, (d) => gone.has(d.endpoint));
      store.bump("push_gone", out.removed);
    }
    return out;
  }

  // The email for a notification: the message, a button to its link, and
  // one-tap unsubscribe in the footer (and the List-Unsubscribe header).
  function notificationEmail(token, account, message, { unsubscribe: given, topic } = {}) {
    // The host's own unsubscribe link, when it is a real http(s) link.
    const unsubscribe = given ? safeLink(given, baseUrl) : null;
    const u = store.unsubToken(token);
    const allLink = `${accountUrl}unsubscribe?u=${u}`;
    const topicLink = topic ? `${allLink}&t=${encodeURIComponent(topic)}` : null;
    const stop = unsubscribe || topicLink || allLink;
    const stopLabel = unsubscribe ? "Stop these alerts" : topic ? `Stop "${topicName(topic)}" notifications` : `Stop all email from ${siteName}`;
    const lines = [message.body || ""];
    if (message.url) lines.push(message.url);
    lines.push(`--\n${siteName} · ${baseUrl}\n${stopLabel}: ${stop}${stop !== allLink ? `\nStop all email from ${siteName}: ${allLink}` : ""}\nYour account: ${accountUrl}`);
    const footerLinks = [[stopLabel, stop]];
    if (stop !== allLink) footerLinks.push([`Stop all email from ${siteName}`, allLink]);
    footerLinks.push(["Your account", accountUrl]);
    return {
      subject: message.title || siteName,
      text: lines.filter(Boolean).join("\n\n"),
      html: mail.shell({
        siteName,
        baseUrl,
        heading: message.title,
        bodyHtml: mail.paragraphs(message.body) + (message.url ? mail.button("Open", message.url) : ""),
        footerLinks,
      }),
      unsubscribe: stop,
      oneClick: !unsubscribe, // our own link takes a one-click POST; a host's may not
    };
  }

  // Which transports to use for one account. `channels` is "auto" (the
  // member's preference) or a list of transport names.
  function plan(account, channels) {
    if (Array.isArray(channels)) return { names: channels, fallback: false };
    switch (account.prefer) {
      case "push":
        return { names: ["push"], fallback: false };
      case "email":
        return { names: ["email"], fallback: false };
      case "both":
        return { names: ["push", "email"], fallback: false };
      default:
        // auto: push when a device takes it, email otherwise.
        return { names: ["push", "email"], fallback: true };
    }
  }

  function transport(name) {
    return name === "push" ? pushTransport : name === "email" ? emailTransport : extra.get(name) || null;
  }

  // Delivers to one account. Resolves a report; never throws.
  async function toAccount(token, message, { channels = "auto", email } = {}) {
    const report = { delivered: false, sent: [], push: null, email: null };
    const account = store.get(token);
    if (!account) return { ...report, error: "no such account" };
    const { names, fallback } = plan(account, channels);
    for (const name of names) {
      if (fallback && report.delivered) break;
      const t = transport(name);
      if (!t || !t.reaches(account)) {
        if (name === "push" || name === "email") report[name] = report[name] || "unreachable";
        continue;
      }
      let r;
      try {
        r = await t.deliver({ token, account, message, email });
      } catch (e) {
        log.error(`community-notify: ${name} delivery to ${ref(token)} failed:`, e.message);
        r = { ok: false };
      }
      if (name === "push") report.push = { accepted: r.accepted || 0, failed: r.failed || 0, removed: r.removed || 0 };
      else if (name === "email") report.email = r.ok ? "sent" : "failed";
      else report[name] = r.ok ? "sent" : "failed";
      if (r.ok) {
        report.delivered = true;
        report.sent.push(name);
      }
    }
    return report;
  }

  // --- messages: validation, the log, topics, idempotency, scheduling ---
  function message(input, { strict = true } = {}) {
    const title = cleanText(input.title, strict ? 10000 : MAX_TITLE, true);
    const body = cleanText(input.body, strict ? 100000 : MAX_BODY);
    if (strict && title.length > MAX_TITLE) throw fail(400, `The title is at most ${MAX_TITLE} characters.`);
    if (strict && body.length > MAX_BODY) throw fail(400, `The message is at most ${MAX_BODY} characters.`);
    if (!title && !body) throw fail(400, "Add a title or a message.");
    const m = { title: title || siteName, body };
    if (input.url != null && input.url !== "") {
      const url = safeLink(input.url, baseUrl);
      if (!url) throw fail(400, "The link must be a full https:// (or http://) address, or a path on this site like /events, with no spaces, and at most 2048 characters once encoded.");
      m.url = url;
    }
    if (input.tag != null && input.tag !== "") m.tag = headerSafe(input.tag, 64);
    // A push carries at most about 4 KB. A long link full of non-ASCII
    // characters grows when percent-encoded: refuse it here, with a reason,
    // rather than have every push fail later.
    if (Buffer.byteLength(payloadOf(m)) > MAX_PAYLOAD) throw fail(400, "The message is too long for a push notification: shorten the link or the text.");
    return m;
  }

  function parseChannels(v) {
    if (v == null || v === "" || v === "auto") return "auto";
    const list = Array.isArray(v) ? v : String(v).split(",");
    const names = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
    if (!names.length) return "auto";
    for (const n of names) if (!transport(n)) throw fail(400, `Unknown channel "${n}". Use "auto", "push" or "email".`);
    return names;
  }

  function parseAt(v, now = Date.now()) {
    if (v == null || v === "") return null;
    let t;
    if (typeof v === "number") t = v;
    else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(String(v))) t = Date.parse(v);
    else throw fail(400, `"at" needs a time zone, like 2026-12-24T09:00:00-05:00 or ...Z. Server time is ${new Date(now).toISOString()}.`);
    if (!Number.isFinite(t)) throw fail(400, `"at" is not a real time.`);
    if (t < now - 60e3) throw fail(400, `"at" is in the past (${new Date(t).toISOString()}). Server time is ${new Date(now).toISOString()}.`);
    if (t - now > MAX_AHEAD) throw fail(400, `"at" is more than a year away.`);
    return t;
  }

  const view = (m) => ({
    id: m.id,
    status: m.status,
    source: m.source,
    target: m.target,
    channels: m.channels,
    title: m.title,
    body: m.body,
    url: m.url,
    tag: m.tag,
    created: new Date(m.created).toISOString(),
    at: new Date(m.at).toISOString(),
    sent_at: m.sent_at ? new Date(m.sent_at).toISOString() : null,
    stats: m.stats,
    error: m.error || null,
  });

  // Takes one send request: to { account } or { topic }. Sends now or keeps
  // it for later; answers with the logged message. Used by the server API,
  // the admin page and members.sendToTopic().
  // wait: false answers as soon as the send is logged and lets it run in the
  // background (the server API and the admin page do this for topics, so a
  // big topic never holds a request open); `GET messages/:id` shows the result.
  async function submit({ target, input, channels, at, idempotencyKey, window, source, wait = true }) {
    const m0 = message(input);
    const ch = parseChannels(channels);
    const now = Date.now();
    const when = parseAt(at, now);
    if (target.topic && !validTopicId(target.topic)) throw fail(400, "That is not a valid topic id.");
    if (target.account && !store.get(target.account)) throw fail(404, "No account has that id.");
    let idem = null;
    if (idempotencyKey != null && idempotencyKey !== "") {
      const key = cleanText(idempotencyKey, 200, true);
      const secs = window == null || window === "" ? 86400 : Number(window);
      if (!Number.isFinite(secs) || secs < 1 || secs > 30 * 86400) throw fail(400, "window is a number of seconds from 1 to 2592000 (30 days).");
      const earlier = store.findIdem(source, key, now);
      if (earlier) return { ...view(earlier), duplicate: true };
      idem = { scope: source, key, until: now + secs * 1000 };
    }
    const rec = {
      id: "m_" + randomId(12),
      created: now,
      at: when && when > now ? when : now,
      status: when && when > now ? "scheduled" : "sending",
      source,
      target: target.topic ? { topic: target.topic } : { account: ref(target.account) },
      account: target.account || undefined, // kept for a scheduled send; removed once sent
      channels: ch,
      ...m0,
      idem,
      stats: null,
    };
    store.addMessage(rec);
    store.save();
    if (rec.status === "sending") {
      if (wait) await run(rec);
      else
        setImmediate(() =>
          run(rec).catch((e) => log.error("community-notify: send failed:", e)),
        );
    }
    return view(rec);
  }

  async function run(rec) {
    rec.status = "sending";
    const stats = { accounts: 0, delivered: 0, push_accepted: 0, push_failed: 0, push_removed: 0, email_sent: 0, email_failed: 0, undelivered: 0 };
    const msg = { title: rec.title, body: rec.body, url: rec.url, tag: rec.tag };
    try {
      const tokens = rec.target.topic ? store.subscribers(rec.target.topic) : rec.account && store.get(rec.account) ? [rec.account] : [];
      stats.accounts = tokens.length;
      let next = 0;
      const worker = async () => {
        while (next < tokens.length) {
          const token = tokens[next++];
          const r = await toAccount(token, msg, { channels: rec.channels, email: { topic: rec.target.topic } });
          if (r.delivered) stats.delivered++;
          else stats.undelivered++;
          if (r.push && typeof r.push === "object") {
            stats.push_accepted += r.push.accepted;
            stats.push_failed += r.push.failed;
            stats.push_removed += r.push.removed;
          }
          if (r.email === "sent") stats.email_sent++;
          if (r.email === "failed") stats.email_failed++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, tokens.length) }, worker));
      rec.status = stats.accounts === 0 ? "sent" : stats.delivered ? "sent" : "failed";
      if (stats.accounts === 0) rec.error = rec.target.topic ? "nobody follows this topic yet" : "the account no longer exists";
      else if (!stats.delivered) rec.error = "no transport accepted it";
    } catch (e) {
      log.error("community-notify: send failed:", e);
      rec.status = "failed";
      rec.error = "server error";
    }
    delete rec.account;
    rec.stats = stats;
    rec.sent_at = Date.now();
    store.save();
    return rec;
  }

  let ticking = false;
  async function tick(now = Date.now()) {
    if (ticking) return 0;
    ticking = true;
    let n = 0;
    try {
      for (const rec of store.dueMessages(now)) {
        if (rec.status !== "scheduled") continue;
        rec.status = "sending";
        store.save();
        await run(rec);
        n++;
      }
    } finally {
      ticking = false;
    }
    return n;
  }

  function cancel(id, source) {
    const rec = store.getMessage(id);
    if (!rec || (source && rec.source !== source)) return null;
    if (rec.status === "scheduled") {
      rec.status = "cancelled";
      delete rec.account;
      store.save();
    }
    return view(rec);
  }

  function get(id, source) {
    const rec = store.getMessage(id);
    return rec && (!source || rec.source === source) ? view(rec) : null;
  }

  return {
    toAccount,
    pushToAccount,
    notificationEmail,
    message,
    parseChannels,
    submit,
    tick,
    cancel,
    get,
    view,
    transport,
    PREFERENCES,
  };
}

module.exports = { createDelivery, PREFERENCES };
