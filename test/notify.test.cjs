"use strict";
// The host interface: getAccount, isAdmin, notify (the calendar's contract),
// send by preference, topics, idempotency, scheduled sends, unsubscribe and
// the data files.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startNotify, browser, decrypt, settle, quiet } = require("./helpers.cjs");
const { createNotify } = require("../index");

test("getAccount and isAdmin", async (t) => {
  const hub = await startNotify(t);
  const admin = await hub.signup("ADMIN@example.org", "Avery");
  const member = await hub.signup("sam@example.org", "Sam");
  assert.equal(hub.members.isAdmin(admin), true, "admins are the addresses on the list, any case");
  assert.equal(hub.members.isAdmin(member), false);
  assert.equal(hub.members.isAdmin("no-such-account-id-0000"), false);
  assert.equal(hub.members.isAdmin(undefined), false);
  const a = hub.members.getAccount(member);
  assert.deepEqual(Object.keys(a).sort(), ["admin", "created", "devices", "email", "emailOff", "emailVerified", "name", "prefer", "topics"]);
  assert.equal(a.name, "Sam");
  assert.equal(hub.members.getAccount("../etc/passwd"), null);
  assert.equal(hub.members.getAccount("__proto__"), null);
  assert.equal(hub.members.getAccount("constructor-0000000000"), null);
  // A device-only account has no email field at all.
  const dev = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  const d = hub.members.getAccount(dev);
  assert.equal(d.emailVerified, false);
  assert.equal("email" in d, false);
  assert.equal(d.devices.length, 1);
  // The admin route answers admins only.
  assert.equal((await hub.get("api/admin/overview", { token: member })).status, 403);
  const o = await hub.get("api/admin/overview", { token: admin });
  assert.equal(o.status, 200);
  assert.equal(o.json.accounts, 3);
  assert.equal(o.json.withEmail, 2);
});

test("notify by email: the calendar's contract", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("tess@example.org", "Tess");
  const before = hub.mails().length;
  const ok = await hub.members.notify({
    token: id,
    account: hub.members.getAccount(id),
    channel: "email",
    title: "Book sale on Saturday",
    body: "The library book sale starts at 9.",
    url: hub.base + "/calendar?event=e1",
    unsubscribe: hub.base + "/public/calendar/unsubscribe?token=abc",
  });
  assert.equal(ok, true);
  const mail = hub.mails()[before];
  assert.equal(mail.to, "tess@example.org");
  assert.equal(mail.subject, "Book sale on Saturday");
  assert.ok(mail.text.includes("The library book sale starts at 9."));
  assert.ok(mail.text.includes(hub.base + "/calendar?event=e1"));
  assert.equal(mail.unsubscribe, hub.base + "/public/calendar/unsubscribe?token=abc", "the host's own unsubscribe link is the List-Unsubscribe");
  assert.ok(mail.text.includes("Stop these alerts: " + hub.base + "/public/calendar/unsubscribe?token=abc"));
  assert.ok(mail.html.includes("Book sale on Saturday"));
  assert.ok(!mail.text.includes(id), "the account id never appears in an email");
  assert.ok(!mail.html.includes(id));

  // No verified email, email turned off, unknown channel, unknown account: false.
  const dev = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  assert.equal(await hub.members.notify({ token: dev, channel: "email", title: "x", body: "y", url: hub.base + "/" }), false);
  assert.equal(await hub.members.notify({ token: id, channel: "sms", title: "x", body: "y" }), false);
  assert.equal(await hub.members.notify({ token: "nobody-0000000000000", channel: "email", title: "x", body: "y" }), false);
  await hub.post("api/account", { emailOn: false }, { token: id });
  assert.equal(await hub.members.notify({ token: id, channel: "email", title: "x", body: "y" }), false);
});

test("notify by push: true only when a device took it", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("uma@example.org");
  assert.equal(await hub.members.notify({ token: id, channel: "push", title: "x", body: "y" }), false, "no devices yet");
  const phone = browser();
  await hub.post("api/push", { subscription: phone.subscription }, { token: id });
  await settle();
  const n = hub.pushes().length;
  const ok = await hub.members.notify({ token: id, channel: "push", title: "Parade moved", body: "Now on Elm Street.", url: hub.base + "/calendar?event=p", unsubscribe: hub.base + "/u" });
  assert.equal(ok, true);
  const p = hub.pushes()[n];
  const msg = decrypt(phone, p.body);
  assert.equal(msg.title, "Parade moved");
  assert.equal(msg.url, hub.base + "/calendar?event=p");
  assert.match(msg.tag, /^n-[0-9a-f]{16}$/, "one notification per link; a newer one replaces it");
  assert.equal(p.headers.Topic, msg.tag);
  hub.responses.set(phone.subscription.endpoint, 500);
  assert.equal(await hub.members.notify({ token: id, channel: "push", title: "x", body: "y" }), false);
});

test("send follows the member's preference and reports what went", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("val@example.org");
  // auto with no device: email
  let r = await hub.members.send(id, { title: "Hello", body: "One" });
  assert.deepEqual(r.sent, ["email"]);
  assert.equal(r.push, "unreachable");
  await hub.post("api/push", { subscription: browser().subscription }, { token: id });
  await settle();
  r = await hub.members.send(id, { title: "Hello", body: "Two" });
  assert.deepEqual(r.sent, ["push"], "auto: push when a device takes it, no email then");
  assert.equal(r.email, null);
  await hub.post("api/account", { prefer: "both" }, { token: id });
  r = await hub.members.send(id, { title: "Hello", body: "Three" });
  assert.deepEqual(r.sent, ["push", "email"]);
  await hub.post("api/account", { prefer: "email" }, { token: id });
  r = await hub.members.send(id, { title: "Hello", body: "Four" });
  assert.deepEqual(r.sent, ["email"]);
  r = await hub.members.send("nobody-0000000000000", { title: "x" });
  assert.equal(r.delivered, false);
  // The test button on the account page uses the same path, and is limited.
  for (let i = 0; i < 5; i++) assert.equal((await hub.post("api/test", {}, { token: id })).status, 200);
  assert.equal((await hub.post("api/test", {}, { token: id })).status, 429);
});

test("topics: everyone following gets it by their own preference, logged", async (t) => {
  const hub = await startNotify(t);
  const a = await hub.signup("wes@example.org");
  const b = await hub.signup("xia@example.org");
  await hub.signup("yan@example.org"); // follows nothing
  const phone = browser();
  const c = (await hub.post("api/push", { subscription: phone.subscription, topics: ["agendas"] })).json.accountId;
  await hub.post("api/topics", { topics: ["agendas"] }, { token: a });
  await hub.post("api/topics", { topics: ["agendas", "news"] }, { token: b });
  await settle();
  const mails = hub.mails().length,
    pushes = hub.pushes().length;
  const m = await hub.members.sendToTopic("agendas", { title: "Board meeting agenda", body: "Thursday 7 pm.", url: "/agendas/12" });
  assert.equal(m.status, "sent");
  assert.equal(m.url, hub.base + "/agendas/12", "a site path becomes a full link");
  assert.deepEqual(
    { accounts: m.stats.accounts, delivered: m.stats.delivered, email_sent: m.stats.email_sent, push_accepted: m.stats.push_accepted },
    { accounts: 3, delivered: 3, email_sent: 2, push_accepted: 1 },
  );
  assert.equal(hub.pushes().length - pushes, 1);
  assert.equal(decrypt(phone, hub.pushes()[pushes].body).title, "Board meeting agenda");
  const sent = hub.mails().slice(mails);
  assert.deepEqual(sent.map((x) => x.to).sort(), ["wes@example.org", "xia@example.org"]);
  // Each email has its own one-tap unsubscribe for the topic.
  assert.match(sent[0].unsubscribe, /\/unsubscribe\?u=[A-Za-z0-9_-]+&t=agendas$/);
  assert.ok(sent[0].text.includes('Stop "Meeting agendas" notifications'));
  assert.notEqual(sent[0].unsubscribe, sent[1].unsubscribe);
  assert.equal(hub.members.message(m.id).status, "sent");
  assert.deepEqual(hub.members.subscribers("agendas").sort(), [a, b, c].sort());

  const nobody = await hub.members.sendToTopic("nothing-here", { title: "x" });
  assert.equal(nobody.error, "nobody follows this topic yet");
  await assert.rejects(hub.members.sendToTopic("agendas", { title: "" }), /Add a title or a message/);
  await assert.rejects(hub.members.sendToTopic("agendas", { title: "x", url: "javascript:alert(1)" }), /The link must be a full https:\/\//);
});

test("idempotency keys: a retry inside the window is not sent twice", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("zed@example.org");
  hub.members.subscribe(id, "news");
  const n = hub.mails().length;
  const one = await hub.members.sendToTopic("news", { title: "Storm warning" }, { idempotencyKey: "storm-1" });
  const two = await hub.members.sendToTopic("news", { title: "Storm warning" }, { idempotencyKey: "storm-1" });
  assert.equal(two.duplicate, true);
  assert.equal(two.id, one.id);
  assert.equal(hub.mails().length - n, 1);
  const three = await hub.members.sendToTopic("news", { title: "Storm warning" }, { idempotencyKey: "storm-2" });
  assert.notEqual(three.id, one.id);
  // A short window (a cooldown) ends.
  const w1 = await hub.members.sendToTopic("news", { title: "Ping" }, { idempotencyKey: "ping", window: 1 });
  await settle(1100);
  const w2 = await hub.members.sendToTopic("news", { title: "Ping" }, { idempotencyKey: "ping", window: 1 });
  assert.notEqual(w2.id, w1.id);
});

test("scheduled sends go out when due, and can be cancelled", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("abe@example.org");
  hub.members.subscribe(id, "news");
  const soon = new Date(Date.now() + 1500).toISOString();
  const m = await hub.members.sendToTopic("news", { title: "Polls open" }, { at: soon });
  assert.equal(m.status, "scheduled");
  const later = await hub.members.sendToTopic("news", { title: "Never" }, { at: new Date(Date.now() + 3600e3).toISOString() });
  await assert.rejects(hub.members.sendToTopic("news", { title: "x" }, { at: "2026-12-24 09:00" }), /needs a time zone/);
  await assert.rejects(hub.members.sendToTopic("news", { title: "x" }, { at: "2020-01-01T00:00:00Z" }), /in the past/);
  const n = hub.mails().length;
  assert.equal(await hub.members.tick(), 0, "not due yet");
  await settle(1600);
  assert.equal(await hub.members.tick(), 1);
  assert.equal(hub.members.message(m.id).status, "sent");
  assert.equal(hub.mails().length - n, 1);
  assert.equal(hub.mails()[n].subject, "Polls open");
  assert.equal(hub.members.message(later.id).status, "scheduled");
});

test("unsubscribe links: GET asks, POST acts, one-click works", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("bea@example.org");
  await hub.post("api/topics", { topics: ["news", "agendas"] }, { token: id });
  await hub.members.sendToTopic("news", { title: "Snow day" });
  const mail = hub.mails().at(-1);
  const link = mail.unsubscribe;
  assert.ok(link.startsWith(hub.base + hub.members.prefix + "unsubscribe?u="));
  const page = await hub.get(link.slice(hub.base.length));
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('Stop &quot;Town news&quot; notifications'));
  assert.ok(page.text.includes('<form method="post"'));
  assert.deepEqual(hub.members.getAccount(id).topics.sort(), ["agendas", "news"], "opening the link changes nothing");
  // RFC 8058 one-click: the mail app POSTs a form body.
  const one = await hub.call("POST", link.slice(hub.base.length), "List-Unsubscribe=One-Click", { raw: true, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(one.status, 200);
  assert.ok(one.text.includes("You are unsubscribed"));
  assert.ok(!hub.members.getAccount(id).topics.includes("news"));
  assert.ok(hub.members.getAccount(id).topics.includes("agendas"));
  // "Stop all email" from the same email's footer.
  const all = /Stop all email from Riverton Community: (\S+)/.exec(mail.text)[1];
  const r = await hub.call("POST", all.slice(hub.base.length), "", { raw: true, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 200);
  assert.equal(hub.members.getAccount(id).emailOff, true);
  assert.equal(await hub.members.notify({ token: id, channel: "email", title: "x", body: "y" }), false);
  const badLink = await hub.get(hub.members.prefix + "unsubscribe?u=not-a-real-token");
  assert.equal(badLink.status, 404);
  assert.ok(badLink.text.includes("not valid any more"));
});

test("data files: folder 0700, files 0600, a damaged state file stops the start", async (t) => {
  const hub = await startNotify(t);
  await hub.signup("cal@example.org");
  hub.members.stop();
  const mode = (f) => fs.statSync(f).mode & 0o777;
  assert.equal(mode(hub.dir), 0o700);
  assert.equal(mode(path.join(hub.dir, "notify-state.json")), 0o600);
  assert.equal(mode(path.join(hub.dir, "vapid.json")), 0o600);
  const state = JSON.parse(fs.readFileSync(path.join(hub.dir, "notify-state.json"), "utf8"));
  assert.equal(Object.keys(state.accounts).length, 1);
  assert.equal(Object.values(state.accounts)[0].email, "cal@example.org");

  // A folder with loose permissions is tightened.
  fs.chmodSync(hub.dir, 0o755);
  const m2 = createNotify({ dir: hub.dir, baseUrl: "https://www.example.org", log: quiet });
  m2.stop();
  assert.equal(mode(hub.dir), 0o700);
  // The same VAPID key on the next start.
  assert.equal(m2.publicKey, hub.members.publicKey);

  fs.writeFileSync(path.join(hub.dir, "notify-state.json"), "{ not json");
  assert.throws(() => createNotify({ dir: hub.dir, baseUrl: "https://www.example.org", log: quiet }), /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(hub.dir, "notify-state.json"), "utf8"), "{ not json", "nothing was overwritten");
});

test("options are checked when the module is made", () => {
  assert.throws(() => createNotify({ baseUrl: "https://www.example.org" }), /options.dir/);
  assert.throws(() => createNotify({ dir: "/tmp/x-cn-never", baseUrl: "not a url" }), /baseUrl/);
  assert.throws(() => createNotify({ dir: "/tmp/x-cn-never", baseUrl: "https://www.example.org", prefix: "notify" }), /prefix/);
});

test("host data per account, and the forum-shaped helpers", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("dee@example.org");
  assert.equal(hub.members.setData(id, "forum", { xid: "web:1" }), true);
  assert.deepEqual(hub.members.getData(id, "forum"), { xid: "web:1" });
  const copy = hub.members.getData(id, "forum");
  copy.xid = "changed";
  assert.equal(hub.members.getData(id, "forum").xid, "web:1", "a copy, not the stored object");
  assert.equal(hub.members.setData(id, "Bad Name", 1), false);
  assert.throws(() => hub.members.setData(id, "big", "x".repeat(70000)), /64 KB/);
  assert.equal(hub.members.findAccountByEmail("DEE@example.org"), id);
  assert.equal(await hub.members.pushToAccount(id, { title: "x" }), 0);
  assert.equal(await hub.members.sendEmail({ to: "dee@example.org", subject: "Receipt\r\nBcc: evil@example.org", text: "Thanks" }), true);
  const m = hub.mails().at(-1);
  assert.equal(m.subject, "Receipt Bcc: evil@example.org", "line breaks never reach a header");
  assert.equal(await hub.members.sendEmail({ to: "dee@example.org\nbcc: x@example.org", subject: "x", text: "y" }), false);
  assert.equal(hub.members.unsubscribeAccount(id), true);
  assert.equal(hub.members.getAccount(id).emailOff, true);
});

test("a host unsubscribe link that is not http(s) is replaced by the module's own", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("eli@example.org");
  assert.equal(await hub.members.notify({ token: id, channel: "email", title: "x", body: "y", unsubscribe: "javascript:alert(1)" }), true);
  const mail = hub.mails().at(-1);
  assert.ok(mail.unsubscribe.startsWith(hub.base + hub.members.prefix + "unsubscribe?u="));
  assert.ok(!mail.html.includes("javascript:"));
  assert.ok(!mail.text.includes("javascript:"));
});
