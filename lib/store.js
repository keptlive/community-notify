"use strict";
// The store: accounts (with their devices and topic subscriptions), the
// delivery log and a few counters, kept in ONE JSON file in the private data
// folder. Small community sites have hundreds or a few thousand members; a
// JSON file is easy to back up, read and repair, and needs nothing installed.
//
// Every other part of the module goes through the methods below, never the
// file. That is the seam for another store (SQLite, Postgres): implement the
// same methods and pass it as options.store.
//
// The file is written whole, to a temporary file first and then renamed over
// the old one, so a crash never leaves half a file. Mode 0600, folder 0700.
// Writes are spaced at least SAVE_GAP_MS apart: save() writes at once when
// the last write is older than that, and otherwise once the gap has passed,
// so a flood of requests cannot turn into a flood of disk writes. flush()
// writes any pending change now (stop() calls it).
const fs = require("node:fs");
const path = require("node:path");
const { randomId, validToken } = require("./util");

const VERSION = 1;
const MAX_DEVICES = 10; // per account; the oldest goes first
const MAX_MESSAGES = 5000; // delivery log rows kept
const KEEP_TEXT_MS = 30 * 86400e3; // message text is forgotten after 30 days; counts stay
const SAVE_GAP_MS = 1000;

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mode = fs.statSync(dir).mode & 0o777;
  if (mode & 0o077) fs.chmodSync(dir, 0o700);
}

function writePrivate(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // in case an older temp file was left with other bits
  fs.renameSync(tmp, file);
}

function createStore(dir, { file: fileName = "notify-state.json", onError = (e) => console.error("community-notify: could not save:", e.message) } = {}) {
  ensurePrivateDir(dir);
  const file = path.join(dir, fileName);
  let state = { version: VERSION, accounts: {}, messages: [], counters: {} };
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8");
    try {
      state = JSON.parse(raw);
    } catch (e) {
      // Never start empty over a damaged file: that would lose every member.
      throw new Error(`${file} is not valid JSON (${e.message}). Restore it from a backup or fix it by hand; nothing was changed.`);
    }
    if ((state.version || 1) > VERSION) throw new Error(`${file} was written by a newer version of community-notify`);
    state.accounts ||= {};
    state.messages ||= [];
    state.counters ||= {};
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  }
  for (const m of state.messages)
    if (m && m.status === "sending") {
      // Never replayed on its own: some members may already have it.
      m.status = "failed";
      m.error = "interrupted by a server restart";
      delete m.account;
    }

  const accounts = new Map(Object.entries(state.accounts));
  const byEmail = new Map();
  const byEndpoint = new Map();
  const byUnsub = new Map();
  const messages = new Map(state.messages.map((m) => [m.id, m]));
  for (const [id, a] of accounts) {
    normalize(a);
    if (a.emailVerified && a.email) byEmail.set(a.email, id);
    for (const d of a.devices) byEndpoint.set(d.endpoint, id);
    if (a.unsub) byUnsub.set(a.unsub, id);
  }

  function normalize(a) {
    a.name ??= "";
    a.email ??= null;
    a.emailVerified = !!(a.emailVerified && a.email);
    a.emailOff = !!a.emailOff;
    a.prefer ??= "auto";
    a.topics = Array.isArray(a.topics) ? a.topics : [];
    a.devices = Array.isArray(a.devices) ? a.devices : [];
    a.removedDevices = Array.isArray(a.removedDevices) ? a.removedDevices : [];
    a.data = a.data && typeof a.data === "object" ? a.data : {};
    a.created ??= Date.now();
    return a;
  }

  const get = (token) => (validToken(token) && accounts.get(token)) || null;

  function create(fields = {}) {
    let token;
    do token = randomId(24);
    while (accounts.has(token));
    const now = Date.now();
    const a = normalize({ ...fields, email: null, emailVerified: false, devices: [], created: now, updated: now });
    accounts.set(token, a);
    if (fields.email && fields.emailVerified) setEmail(token, fields.email);
    return token;
  }

  // Adds an account under a known id (the forum import keeps its ids, so
  // browsers that hold one stay signed in).
  function put(token, a) {
    if (!validToken(token)) throw new Error("not a valid account id");
    if (accounts.has(token)) throw new Error("that account id is taken");
    const devices = a.devices || [];
    accounts.set(token, normalize({ ...a, email: null, emailVerified: false, devices: [] }));
    if (a.email && a.emailVerified) setEmail(token, a.email);
    for (const d of devices) addDevice(token, d);
  }

  // Deletes an account. Sends still scheduled for it are cancelled.
  function remove(token) {
    const a = get(token);
    if (!a) return false;
    for (const m of messages.values())
      if (m.account === token) {
        if (m.status === "scheduled") {
          m.status = "cancelled";
          m.error = "the account was deleted";
        }
        delete m.account;
      }
    if (a.emailVerified && byEmail.get(a.email) === token) byEmail.delete(a.email);
    for (const d of a.devices) if (byEndpoint.get(d.endpoint) === token) byEndpoint.delete(d.endpoint);
    if (a.unsub) byUnsub.delete(a.unsub);
    accounts.delete(token);
    return true;
  }

  // A verified address, or null to remove it.
  function setEmail(token, email) {
    const a = get(token);
    if (!a) return;
    if (a.email && byEmail.get(a.email) === token) byEmail.delete(a.email);
    a.email = email || null;
    a.emailVerified = !!email;
    if (email) byEmail.set(email, token);
    a.updated = Date.now();
  }

  const findByEmail = (email) => (email && byEmail.get(email)) || null;
  const findByEndpoint = (endpoint) => (endpoint && byEndpoint.get(endpoint)) || null;

  // Adds or refreshes a device. A device is one browser's push subscription:
  // { id, endpoint, p256dh, auth, platform, created }.
  function addDevice(token, device) {
    const a = get(token);
    if (!a) return null;
    let d = a.devices.find((x) => x.endpoint === device.endpoint);
    if (!d) {
      d = { id: device.id, endpoint: device.endpoint, created: device.created || Date.now() };
      a.devices.push(d);
      byEndpoint.set(d.endpoint, token);
      while (a.devices.length > MAX_DEVICES) {
        const old = a.devices.shift();
        if (byEndpoint.get(old.endpoint) === token) byEndpoint.delete(old.endpoint);
      }
    }
    d.p256dh = device.p256dh;
    d.auth = device.auth;
    d.platform = device.platform || d.platform || "other";
    a.updated = Date.now();
    return d;
  }

  function removeDevices(token, test) {
    const a = get(token);
    if (!a) return 0;
    const keep = [];
    let n = 0;
    for (const d of a.devices) {
      if (test(d)) {
        n++;
        if (byEndpoint.get(d.endpoint) === token) byEndpoint.delete(d.endpoint);
      } else keep.push(d);
    }
    a.devices = keep;
    if (n) a.updated = Date.now();
    return n;
  }

  // The account's own unsubscribe token, used in email footers instead of
  // the account id (which is the credential and must never be in a link).
  function unsubToken(token) {
    const a = get(token);
    if (!a) return null;
    if (!a.unsub) {
      a.unsub = randomId(18);
      byUnsub.set(a.unsub, token);
    }
    return a.unsub;
  }
  const findByUnsub = (u) => (typeof u === "string" && byUnsub.get(u)) || null;

  // Folds account `drop` into `keep`: devices, topics and app data come
  // along, then `drop` is deleted. Used when a device-only account signs in
  // with an email that already has an account.
  function merge(keep, drop) {
    const k = get(keep),
      d = get(drop);
    if (!k || !d || keep === drop) return false;
    const devices = d.devices.slice();
    if (!k.name && d.name) k.name = d.name;
    k.topics = [...new Set([...k.topics, ...d.topics])];
    for (const [ns, v] of Object.entries(d.data)) if (!(ns in k.data)) k.data[ns] = v;
    for (const m of messages.values()) if (m.account === drop) m.account = keep; // scheduled sends follow
    remove(drop);
    for (const dev of devices) addDevice(keep, dev);
    k.updated = Date.now();
    return true;
  }

  function subscribers(topic) {
    const out = [];
    for (const [id, a] of accounts) if (a.topics.includes(topic)) out.push(id);
    return out;
  }

  // --- delivery log ---
  function addMessage(m) {
    messages.set(m.id, m);
    return m;
  }
  const getMessage = (id) => messages.get(id) || null;
  const recentMessages = (n = 20) => [...messages.values()].slice(-n).reverse();
  function dueMessages(now = Date.now()) {
    const out = [];
    for (const m of messages.values()) if (m.status === "scheduled" && m.at <= now) out.push(m);
    return out.sort((a, b) => a.at - b.at);
  }
  function findIdem(scope, key, since) {
    for (const m of messages.values())
      if (m.idem && m.idem.scope === scope && m.idem.key === key && m.idem.until > since && m.status !== "cancelled") return m;
    return null;
  }
  // Forget old text and keep the log bounded. Rows still scheduled, or
  // whose idempotency window is open (a retry must still find them), go
  // last, and only past twice the limit.
  function sweep(now = Date.now()) {
    for (const m of messages.values()) {
      if (m.status !== "scheduled" && m.created < now - KEEP_TEXT_MS && (m.title || m.body || m.url)) {
        m.title = m.body = m.url = null;
      }
    }
    const needed = (m) => m.status === "scheduled" || (m.idem && m.idem.until > now);
    for (const [id, m] of messages) {
      if (messages.size <= MAX_MESSAGES) break;
      if (!needed(m)) messages.delete(id);
    }
    for (const [id, m] of messages) {
      if (messages.size <= 2 * MAX_MESSAGES) break;
      if (m.status !== "scheduled") messages.delete(id);
    }
  }

  function bump(name, n = 1) {
    state.counters[name] = (state.counters[name] || 0) + n;
  }

  let lastWrite = 0,
    timer = null,
    dirty = false;
  function writeNow() {
    clearTimeout(timer);
    timer = null;
    dirty = false;
    lastWrite = Date.now();
    const out = {
      version: VERSION,
      accounts: Object.fromEntries(accounts),
      messages: [...messages.values()],
      counters: state.counters,
    };
    writePrivate(file, JSON.stringify(out));
  }
  function save() {
    dirty = true;
    const wait = lastWrite + SAVE_GAP_MS - Date.now();
    if (wait <= 0) return writeNow();
    if (!timer) {
      timer = setTimeout(() => {
        try {
          writeNow();
        } catch (e) {
          dirty = true;
          onError(e);
        }
      }, wait);
      timer.unref?.();
    }
  }
  function flush() {
    if (dirty) writeNow();
  }

  return {
    file,
    dir,
    get,
    create,
    put,
    remove,
    setEmail,
    findByEmail,
    findByEndpoint,
    addDevice,
    removeDevices,
    unsubToken,
    findByUnsub,
    merge,
    subscribers,
    entries: () => accounts.entries(),
    size: () => accounts.size,
    addMessage,
    getMessage,
    recentMessages,
    dueMessages,
    findIdem,
    sweep,
    bump,
    counters: () => ({ ...state.counters }),
    save,
    flush,
  };
}

module.exports = { createStore, ensurePrivateDir, writePrivate, MAX_DEVICES };
