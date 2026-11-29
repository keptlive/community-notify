"use strict";
// The server API (API keys) for sites in another process, and the embed
// routes for other origins.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { startNotify, browser, decrypt, settle } = require("./helpers.cjs");
const { addKey, removeKey } = require("../lib/keys");

const NEWS = "https://news.example.org";

test("API keys: none, wrong, from the command line, from the options", async (t) => {
  const configured = "cnk_" + crypto.randomBytes(32).toString("base64url");
  const hub = await startNotify(t, { apiKeys: [{ name: "forum", key: configured }] });
  const none = await hub.get("api/v1/topics");
  assert.equal(none.status, 401);
  assert.match(none.json.error, /needs an API key/);
  assert.equal((await hub.get("api/v1/topics", { token: "cnk_" + "A".repeat(43) })).status, 401);
  assert.equal((await hub.get("api/v1/topics", { token: configured })).status, 200);

  const made = addKey(hub.dir, "news");
  assert.match(made.key, /^cnk_[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.statSync(path.join(hub.dir, "api-keys.json")).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(hub.dir, "api-keys.json"), "utf8").includes(made.key), "only the hash is stored");
  const ok = await hub.get("api/v1/topics", { token: made.key });
  assert.equal(ok.status, 200, "picked up without a restart");
  assert.deepEqual(ok.json.topics.map((x) => x.id), ["news", "agendas", "welcome-desk"]);
  assert.throws(() => addKey(hub.dir, "news"), /already a key named/);
  removeKey(hub.dir, "news");
  // mtime resolution can be coarse: make sure the change is seen.
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(hub.dir, "api-keys.json"), later, later);
  assert.equal((await hub.get("api/v1/topics", { token: made.key })).status, 401, "removed keys stop at once");
  // An account id is not an API key.
  const id = await hub.signup("eve@example.org");
  assert.equal((await hub.get("api/v1/topics", { token: id })).status, 401);
});

test("send to a topic, an account or an address, and read the result", async (t) => {
  const key = "cnk_" + crypto.randomBytes(32).toString("base64url");
  const hub = await startNotify(t, { apiKeys: [{ name: "news", key }] });
  const reader = await hub.signup("fay@example.org");
  await hub.post("api/topics", { topics: ["news"] }, { token: reader });
  const phone = browser();
  const dev = (await hub.post("api/push", { subscription: phone.subscription, topics: ["news"] })).json.accountId;
  await settle();

  const n = hub.mails().length,
    p = hub.pushes().length;
  const r = await hub.post("api/v1/send", { topic: "news", title: "Bridge closed", body: "Main St bridge closed until 6 pm.", url: "https://news.example.org/a/1", idempotency_key: "bridge-1" }, { token: key });
  // A topic send is answered at once and runs in the background.
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.status, "sending");
  assert.equal(r.json.source, "api:news");
  assert.deepEqual(r.json.target, { topic: "news" });
  let done;
  for (let i = 0; i < 50; i++) {
    done = (await hub.get("api/v1/messages/" + r.json.id, { token: key })).json;
    if (done.status !== "sending") break;
    await settle(20);
  }
  assert.equal(done.status, "sent");
  assert.equal(done.stats.accounts, 2);
  assert.equal(done.stats.delivered, 2);
  assert.equal(hub.mails().length - n, 1);
  assert.equal(hub.pushes().length - p, 1);
  assert.equal(decrypt(phone, hub.pushes()[p].body).url, "https://news.example.org/a/1");
  const dup = await hub.post("api/v1/send", { topic: "news", title: "Bridge closed", idempotency_key: "bridge-1" }, { token: key });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.id, r.json.id);

  const got = await hub.get("api/v1/messages/" + r.json.id, { token: key });
  assert.equal(got.json.id, r.json.id);
  assert.equal(got.json.target.account, undefined);

  const byEmail = await hub.post("api/v1/send", { email: "FAY@example.org", title: "Your letter was published", channels: ["email"] }, { token: key });
  assert.equal(byEmail.status, 200);
  assert.match(byEmail.json.target.account, /^[0-9a-f]{12}$/, "the log names a reference, never the account id");
  assert.equal(byEmail.json.stats.email_sent, 1);
  const byId = await hub.post("api/v1/send", { account: dev, title: "Hi", channels: "push" }, { token: key });
  assert.equal(byId.json.stats.push_accepted, 1);

  const two = await hub.post("api/v1/send", { topic: "news", email: "fay@example.org", title: "x" }, { token: key });
  assert.equal(two.status, 400);
  assert.match(two.json.error, /exactly one of/);
  assert.equal((await hub.post("api/v1/send", { email: "nobody@example.org", title: "x" }, { token: key })).status, 404);
  assert.equal((await hub.post("api/v1/send", { topic: "news", title: "x", channels: ["fax"] }, { token: key })).status, 400);
  // A link that grows past what a push can carry once percent-encoded is
  // refused up front, not failed on every device.
  const long = await hub.post("api/v1/send", { topic: "news", title: "\u20ac".repeat(120), body: "\u20ac".repeat(600), url: "https://news.example.org/" + "\u00e9".repeat(330) }, { token: key });
  assert.equal(long.status, 400);
  assert.match(long.json.error, /too long for a push/);

  const sched = await hub.post("api/v1/send", { topic: "news", title: "Agenda posted", at: new Date(Date.now() + 3600e3).toISOString() }, { token: key });
  assert.equal(sched.status, 202);
  assert.equal(sched.json.status, "scheduled");
  const cancel = await hub.call("DELETE", "api/v1/messages/" + sched.json.id, undefined, { token: key });
  assert.equal(cancel.json.status, "cancelled");
  const again = await hub.call("DELETE", "api/v1/messages/" + r.json.id, undefined, { token: key });
  assert.equal(again.status, 409);

  const look = await hub.post("api/v1/account", { token: reader }, { token: key });
  assert.equal(look.json.email, "fay@example.org");
  assert.equal(look.json.accountId, undefined);
  assert.equal((await hub.post("api/v1/account", { token: "x".repeat(32) }, { token: key })).status, 404);
  const sub = await hub.post("api/v1/subscriptions", { account: reader, topic: "forum-abc" }, { token: key });
  assert.equal(sub.json.subscribed, true);
  assert.ok(hub.members.getAccount(reader).topics.includes("forum-abc"));
  await hub.post("api/v1/subscriptions", { account: reader, topic: "forum-abc", subscribed: false }, { token: key });
  assert.ok(!hub.members.getAccount(reader).topics.includes("forum-abc"));
});

test("embed: only listed sites, proof by the subscription's auth secret", async (t) => {
  const hub = await startNotify(t, { embedOrigins: [NEWS] });
  const pre = await hub.call("OPTIONS", "api/embed/subscribe", undefined, { origin: NEWS, headers: { "Access-Control-Request-Method": "POST" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), NEWS);
  const other = await hub.call("OPTIONS", "api/embed/subscribe", undefined, { origin: "https://elsewhere.example" });
  assert.equal(other.status, 403);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  const cfg = await hub.get("api/config", { origin: NEWS });
  assert.equal(cfg.headers.get("access-control-allow-origin"), NEWS);

  const reader = browser();
  const refused = await hub.post("api/embed/subscribe", { subscription: reader.subscription, topics: ["news"] }, { origin: "https://elsewhere.example" });
  assert.equal(refused.status, 403);
  const sub = await hub.post("api/embed/subscribe", { subscription: reader.subscription, topics: ["news", "agendas"] }, { origin: NEWS });
  assert.equal(sub.status, 200, sub.text);
  assert.equal(sub.headers.get("access-control-allow-origin"), NEWS);
  assert.equal(sub.json.accountId, undefined, "the account id is not handed to another site");
  assert.deepEqual(sub.json.topics.sort(), ["agendas", "news"], "only the topics asked for: no site defaults");
  const badTopic = await hub.post("api/embed/subscribe", { subscription: browser().subscription, topics: ["nope"] }, { origin: NEWS });
  assert.equal(badTopic.status, 400);
  assert.equal(badTopic.headers.get("access-control-allow-origin"), NEWS, "errors are readable by the site too");

  const { endpoint, keys } = reader.subscription;
  const st = await hub.post("api/embed/status", { endpoint, auth: keys.auth }, { origin: NEWS });
  assert.equal(st.json.subscribed, true);
  const guess = await hub.post("api/embed/status", { endpoint, auth: browser().subscription.keys.auth }, { origin: NEWS });
  assert.equal(guess.json.subscribed, false, "the endpoint alone proves nothing");
  const noProof = await hub.post("api/embed/unsubscribe", { endpoint, auth: "AAAAAAAAAAAAAAAAAAAAAA", topics: ["news"] }, { origin: NEWS });
  assert.equal(noProof.json.subscribed, false);
  assert.ok(hub.members.subscribers("news").length === 1, "nothing changed without proof");

  const one = await hub.post("api/embed/unsubscribe", { endpoint, auth: keys.auth, topics: ["news"] }, { origin: NEWS });
  assert.deepEqual(one.json.topics.sort(), ["agendas"]);
  assert.equal(one.json.subscribed, true);
  const all = await hub.post("api/embed/unsubscribe", { endpoint, auth: keys.auth }, { origin: NEWS });
  assert.equal(all.json.subscribed, false);
  assert.equal(hub.members.overview().accounts, 0, "a device-only account with nothing left is deleted");

  // A widget for one topic, on a site with a default topic: off is off.
  const solo = browser();
  await hub.post("api/embed/subscribe", { subscription: solo.subscription, topics: ["news"] }, { origin: NEWS });
  const off = await hub.post("api/embed/unsubscribe", { endpoint: solo.subscription.endpoint, auth: solo.subscription.keys.auth, topics: ["news"] }, { origin: NEWS });
  assert.equal(off.json.subscribed, false);
  assert.equal(hub.members.overview().accounts, 0);
  assert.equal(hub.members.subscribers("welcome-desk").length, 0);
});
