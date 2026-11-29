"use strict";
// The cases found in the security review before the first release: each one
// is pinned here so it stays fixed. Strings and numbers only.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { startNotify, browser, settle, quiet } = require("./helpers.cjs");
const { createNotify } = require("../index");
const { createStore } = require("../lib/store");
const { addressKey, createLimiter } = require("../lib/http");
const { safeLink, headerSafe, normalEmail } = require("../lib/util");

test("helpers: links, header values, addresses", () => {
  const base = "https://www.example.org";
  assert.equal(safeLink("/\t/evil.example", base), null, "a tab would be dropped, leaving //evil.example");
  assert.equal(safeLink("/\\evil.example", base), null);
  assert.equal(safeLink("https://news.example.org/a b", base), null);
  assert.equal(safeLink("/events?x=1", base), "https://www.example.org/events?x=1");
  assert.equal(safeLink("https://news.example.org/" + "\u00e9".repeat(400), base), null, "too long once percent-encoded");
  assert.equal(headerSafe("a\u2028b\u0085c\r\nd"), "a b c d");
  assert.equal(normalEmail("a".repeat(250) + "@example.org"), null, "too long is refused, never cut into another address");
});

test("rate limits: an IPv6 /64 is one visitor, and the table has a ceiling", () => {
  assert.equal(addressKey("2001:db8:1:2::9"), addressKey("2001:db8:1:2:ffff:1:2:3"));
  assert.notEqual(addressKey("2001:db8:1:2::9"), addressKey("2001:db8:1:3::9"));
  assert.equal(addressKey("::ffff:192.0.2.7"), "192.0.2.7");
  assert.equal(addressKey("192.0.2.7"), "192.0.2.7");
  const l = createLimiter({ maxKeys: 3 });
  for (const k of ["a", "b", "c", "d", "e"]) l.hit("x", k, 5, 60e3);
  assert.equal(l.size(), 3);
});

test("the router: no decoding tricks, 404 before sign-in, HEAD on config", async (t) => {
  const hub = await startNotify(t);
  const slashes = await hub.get("//" + hub.members.prefix.slice(1) + "api/config");
  assert.equal(slashes.text, "not here");
  const encoded = await hub.get(hub.members.prefix + "api%2Fconfig");
  assert.equal(encoded.status, 404);
  const unknown = await hub.get("api/nothing");
  assert.equal(unknown.status, 404, "an unknown route says so, signed in or not");
  const wrongMethod = await hub.get("api/signin");
  assert.equal(wrongMethod.status, 405);
  const head = await hub.call("HEAD", "api/config");
  assert.equal(head.status, 200);
});

test("client.js follows the settings while the site runs, and keeps $ patterns as text", async (t) => {
  let open = true;
  const hub = await startNotify(t, { signups: () => open, siteName: "Riverton $& Co" });
  const a = await hub.get("client.js");
  assert.ok(a.text.includes('"signups":true'));
  assert.ok(a.text.includes('"siteName":"Riverton $& Co"'), "a $ pattern in a setting stays as written");
  open = false;
  const b = await hub.get("client.js");
  assert.ok(b.text.includes('"signups":false'), "pausing sign-ups reaches the page script");
  assert.notEqual(a.headers.get("etag"), b.headers.get("etag"));
});

test("email: a quoted sender name, and one-click unsubscribe only on our own links", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("ola@example.org");
  assert.equal(hub.mails()[0].from, '"Riverton Community" <notify@mail.example.org>');
  await hub.members.notify({ token: id, channel: "email", title: "Event changed", body: "x", unsubscribe: hub.base + "/public/calendar/unsubscribe?token=abc" });
  await hub.members.send(id, { title: "Hello", body: "y" });
  const [host, own] = hub.mails().slice(-2);
  assert.equal(host.oneClick, false, "the host's link may need more than a POST");
  assert.equal(own.oneClick, true);
  assert.match(own.unsubscribe, /\/public\/notify\/unsubscribe\?u=/);
});

test("admin sends are answered at once and run in the background", async (t) => {
  const hub = await startNotify(t);
  const admin = await hub.signup("admin@example.org");
  const reader = await hub.signup("pat@example.org");
  await hub.post("api/topics", { topics: ["news"] }, { token: reader });
  const r = await hub.post("api/admin/send", { topic: "news", title: "Water main", body: "Fixed.", idempotency_key: "wm-1", window: 60 }, { token: admin });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.status, "sending");
  await settle();
  const m = hub.members.message(r.json.id);
  assert.equal(m.status, "sent");
  assert.equal(m.stats.email_sent, 1);
  const dup = await hub.post("api/admin/send", { topic: "news", title: "Water main", idempotency_key: "wm-1", window: 60 }, { token: admin });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
});

test("host calls: a bad message resolves a report, unsubscribe needs a topic", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("quin@example.org");
  const r = await hub.members.send(id, {});
  assert.equal(r.delivered, false);
  assert.match(r.error, /Add a title or a message/);
  hub.members.subscribe(id, "news");
  assert.equal(hub.members.unsubscribe(id), false);
  assert.ok(hub.members.getAccount(id).topics.includes("news"), "no topic given clears nothing");
  assert.equal(hub.members.unsubscribe(id, "news"), true);
  assert.ok(!hub.members.getAccount(id).topics.includes("news"));
});

test("API key names are unique: a name is a key's scope", () => {
  const k = () => "cnk_" + crypto.randomBytes(32).toString("base64url");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-keys-"));
  try {
    assert.throws(
      () => createNotify({ dir, baseUrl: "https://www.example.org", log: quiet, apiKeys: [{ name: "news", key: k() }, { name: "news", key: k() }] }),
      /names must differ/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting an account cancels its scheduled sends; a restart never keeps an interrupted send's account", async (t) => {
  const key = "cnk_" + crypto.randomBytes(32).toString("base64url");
  const hub = await startNotify(t, { apiKeys: [{ name: "news", key }] });
  const id = await hub.signup("rae@example.org");
  const s = await hub.post("api/v1/send", { account: id, title: "Reminder", at: new Date(Date.now() + 3600e3).toISOString() }, { token: key });
  assert.equal(s.json.status, "scheduled");
  await hub.post("api/delete", { confirm: true }, { token: id });
  const m = (await hub.get("api/v1/messages/" + s.json.id, { token: key })).json;
  assert.equal(m.status, "cancelled");
  assert.equal(m.error, "the account was deleted");
  assert.equal(hub.members.store.getMessage(s.json.id).account, undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { version: 1, accounts: {}, counters: {}, messages: [{ id: "m_cut", status: "sending", account: "A".repeat(32), source: "host", target: { account: "x" }, created: Date.now(), at: Date.now() }] };
  fs.writeFileSync(path.join(dir, "notify-state.json"), JSON.stringify(state), { mode: 0o600 });
  const store = createStore(dir);
  const cut = store.getMessage("m_cut");
  assert.equal(cut.status, "failed");
  assert.equal(cut.error, "interrupted by a server restart");
  assert.equal(cut.account, undefined);
});

test("store: writes are spaced out, flush writes what is pending, the log keeps open idempotency windows", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "notify-state.json");
  const count = () => Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).accounts).length;
  const s = createStore(dir);
  s.create();
  s.save();
  assert.equal(count(), 1, "the first save writes at once");
  s.create();
  s.save();
  assert.equal(count(), 1, "a second save within a second waits");
  s.flush();
  assert.equal(count(), 2);

  const now = Date.now();
  for (let i = 0; i < 5010; i++)
    s.addMessage({ id: "m_" + i, status: "sent", created: now - 1000, at: now, idem: i < 10 ? { scope: "api:x", key: "k" + i, until: now + 3600e3 } : null });
  s.sweep(now);
  assert.equal(s.getMessage("m_0").id, "m_0", "a row whose idempotency window is open stays");
  assert.equal(s.getMessage("m_9").id, "m_9");
  assert.equal(s.getMessage("m_10"), null, "the oldest others go first");
  assert.ok(s.findIdem("api:x", "k3", now));
});

test("a device that keeps failing for days is dropped; one failure is not enough", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("sam@example.org");
  const phone = browser(),
    laptop = browser("updates.push.services.mozilla.com");
  await hub.post("api/push", { subscription: phone.subscription }, { token: id });
  await hub.post("api/push", { subscription: laptop.subscription }, { token: id });
  await settle();
  hub.responses.set(phone.subscription.endpoint, 500);
  hub.responses.set(laptop.subscription.endpoint, 500);
  const devices = hub.members.store.get(id).devices;
  devices.find((d) => d.endpoint === phone.subscription.endpoint).failing = { since: Date.now() - 4 * 86400e3, count: 9 };
  const r = await hub.members.send(id, { title: "Storm warning" });
  assert.equal(r.push.removed, 1);
  const left = hub.members.getAccount(id).devices;
  assert.equal(left.length, 1, "the laptop failed once and stays");
  assert.equal(hub.members.store.get(id).devices[0].failing.count, 1);
});

test("clean-up removes device-only accounts left with nothing; a held subscription is not handed out", async (t) => {
  const hub = await startNotify(t);
  const empty = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  const kept = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  await settle();
  for (const id of [empty, kept]) {
    hub.members.store.removeDevices(id, () => true);
    hub.members.store.get(id).updated = Date.now() - 2 * 86400e3;
  }
  hub.members.setData(kept, "forum", { xid: "web:1" });
  hub.members.store.get(kept).updated = Date.now() - 2 * 86400e3;
  assert.equal(hub.members.cleanUp().accountsRemoved, 1);
  assert.equal(hub.members.getAccount(empty), null);
  assert.ok(hub.members.getAccount(kept), "an account holding the host's data stays");
});

test("a new device-only account whose welcome push is already gone is removed", async (t) => {
  const hub = await startNotify(t);
  const b = browser();
  hub.responses.set(b.subscription.endpoint, 410);
  const r = await hub.post("api/push", { subscription: b.subscription });
  assert.equal(r.status, 200);
  await settle();
  assert.equal(hub.members.getAccount(r.json.accountId), null);
});
