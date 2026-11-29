"use strict";
// Notifications on a device: device-only accounts, the first push, who may
// take a subscription, removal, and devices the push service has dropped.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startNotify, browser, decrypt, settle } = require("./helpers.cjs");

test("one tap makes a device-only account, and the first notification arrives", async (t) => {
  const hub = await startNotify(t);
  const cfg = (await hub.get("api/config")).json;
  assert.equal(Buffer.from(cfg.publicKey, "base64url").length, 65);
  assert.equal(cfg.storageKey, "riverton-account");

  const bad = browser("evil.example");
  const r0 = await hub.post("api/push", { subscription: bad.subscription });
  assert.equal(r0.status, 400);
  assert.match(r0.json.error, /cannot receive notifications from this site/);

  const phone = browser();
  const r = await hub.post("api/push", { subscription: phone.subscription, topics: ["news"] }, { headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 15)" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, true);
  assert.equal(r.json.emailVerified, false);
  assert.equal(r.json.devices.length, 1);
  assert.equal(r.json.devices[0].id, r.json.deviceId);
  assert.equal(r.json.devices[0].platform, "android");
  assert.equal(r.json.devices[0].endpoint, undefined, "endpoints never leave the server");
  assert.deepEqual(r.json.topics.sort(), ["news", "welcome-desk"]);

  await settle();
  const [welcome] = hub.pushes();
  assert.equal(welcome.endpoint, phone.subscription.endpoint);
  assert.equal(welcome.headers["Content-Encoding"], "aes128gcm");
  assert.equal(welcome.headers.TTL, "86400");
  const [, jwt, k] = welcome.headers.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, cfg.publicKey);
  assert.equal(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url")).aud, "https://fcm.googleapis.com");
  const msg = decrypt(phone, welcome.body);
  assert.equal(msg.title, "Notifications are on");
  assert.equal(msg.tag, "welcome");
  assert.equal(msg.url, hub.base + hub.members.prefix);

  // The same browser sending again (page load) changes nothing and sends no second welcome.
  const again = await hub.post("api/push", { subscription: phone.subscription, refresh: true }, { token: r.json.accountId });
  assert.equal(again.json.accountId, r.json.accountId);
  await settle();
  assert.equal(hub.pushes().length, 1);
});

test("a subscription moves only with proof that this browser holds it", async (t) => {
  const hub = await startNotify(t);
  const phone = browser();
  const first = (await hub.post("api/push", { subscription: phone.subscription })).json;
  const other = await hub.signup("oz@example.org");

  // Same endpoint, a different auth secret: someone who only saw the endpoint.
  const stolen = { ...phone.subscription, keys: { ...phone.subscription.keys, auth: browser().subscription.keys.auth } };
  const no = await hub.post("api/push", { subscription: stolen }, { token: other });
  assert.equal(no.status, 403);
  assert.match(no.json.error, /belongs to another device/);

  // The browser itself (same auth secret), now signed in to another account: the device moves.
  const yes = await hub.post("api/push", { subscription: phone.subscription }, { token: other });
  assert.equal(yes.status, 200);
  assert.equal(yes.json.devices.length, 1);
  assert.equal(hub.members.getAccount(first.accountId), null, "the device-only account it left is gone");

  // Without a sign-in, a subscription held by an account with an email is
  // never handed back: on a shared browser that is someone else's account.
  const held = await hub.post("api/push", { subscription: phone.subscription });
  assert.equal(held.status, 409);
  assert.equal(held.json.held, true);
  assert.equal(held.json.accountId, undefined);
  assert.match(held.json.error, /Sign in with that address/);

  // A device-only account is handed back to the browser holding its one
  // subscription (it lost its storage): that subscription is all there is to it.
  const tablet = browser();
  const solo = (await hub.post("api/push", { subscription: tablet.subscription })).json.accountId;
  const back = await hub.post("api/push", { subscription: tablet.subscription });
  assert.equal(back.status, 200);
  assert.equal(back.json.accountId, solo);
  assert.equal(back.json.created, false);
});

test("endpoints are stored in one spelling, so a variant cannot pass for another device", async (t) => {
  const hub = await startNotify(t);
  const phone = browser();
  const id = (await hub.post("api/push", { subscription: phone.subscription })).json.accountId;
  const variant = phone.subscription.endpoint.replace("https://fcm.googleapis.com/", "https://FCM.GoogleAPIs.com:443/");
  const other = browser();
  const r = await hub.post("api/push", { subscription: { endpoint: variant, keys: other.subscription.keys } });
  assert.equal(r.status, 403, "the same endpoint, spelled differently, still needs the proof");
  const withHash = await hub.post("api/push", { subscription: { endpoint: phone.subscription.endpoint + "#x", keys: other.subscription.keys } });
  assert.equal(withHash.status, 400);
  assert.equal(hub.members.getAccount(id).devices.length, 1);
});

test("turning a device off, and removing one from the list", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("pia@example.org");
  const phone = browser(),
    laptop = browser("updates.push.services.mozilla.com");
  await hub.post("api/push", { subscription: phone.subscription }, { token: id });
  const r = await hub.post("api/push", { subscription: laptop.subscription }, { token: id });
  assert.equal(r.json.devices.length, 2);
  const laptopId = r.json.deviceId;

  const off = await hub.post("api/push-remove", { endpoint: phone.subscription.endpoint }, { token: id });
  assert.equal(off.json.removed, true);
  assert.equal(off.json.devices.length, 1);

  // Removed from the list on another device: the laptop's quiet re-send
  // doesn't bring it back, a tap on "Turn on" does.
  const rm = await hub.post("api/push-remove", { deviceId: laptopId }, { token: id });
  assert.equal(rm.json.devices.length, 0);
  const quiet = await hub.post("api/push", { subscription: laptop.subscription, refresh: true }, { token: id });
  assert.equal(quiet.status, 410);
  assert.match(quiet.json.error, /turned off for this device/);
  const tap = await hub.post("api/push", { subscription: laptop.subscription }, { token: id });
  assert.equal(tap.status, 200);
  assert.equal(tap.json.devices.length, 1);

  const none = await hub.post("api/push-remove", { deviceId: "nope" }, { token: id });
  assert.equal(none.json.removed, false);
  assert.equal((await hub.post("api/push-remove", { deviceId: laptopId })).status, 401, "signed-in members only");
});

test("a device the push service says is gone is removed", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("quinn@example.org");
  const live = browser(),
    dead = browser();
  await hub.post("api/push", { subscription: live.subscription }, { token: id });
  await hub.post("api/push", { subscription: dead.subscription }, { token: id });
  await settle();
  hub.responses.set(dead.subscription.endpoint, 410);
  const report = await hub.members.send(id, { title: "Library closed", body: "Closed Monday for repairs." });
  assert.equal(report.delivered, true);
  assert.deepEqual(report.push, { accepted: 1, failed: 0, removed: 1 });
  assert.equal(hub.members.getAccount(id).devices.length, 1);

  // A failing (not gone) push service keeps the device and reports the failure.
  hub.responses.set(live.subscription.endpoint, 500);
  const r2 = await hub.members.send(id, { title: "Again", body: "x" });
  assert.deepEqual(r2.push, { accepted: 0, failed: 1, removed: 0 });
  assert.equal(r2.email, "sent", "auto: email when no device took it");
  assert.equal(hub.members.getAccount(id).devices.length, 1);
});

test("an account keeps at most ten devices, newest kept", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("ray@example.org");
  const list = [];
  for (let i = 0; i < 11; i++) {
    const b = browser();
    list.push(b);
    await hub.post("api/push", { subscription: b.subscription }, { token: id });
  }
  const a = hub.members.getAccount(id);
  assert.equal(a.devices.length, 10);
  // The oldest one is free again: it may join another account without proof issues.
  const r = await hub.post("api/push", { subscription: list[0].subscription });
  assert.equal(r.json.created, true);
});

test("too many new device-only accounts from one connection are refused", async (t) => {
  const hub = await startNotify(t);
  let last;
  for (let i = 0; i < 61; i++) last = await hub.post("api/push", { subscription: browser().subscription });
  assert.equal(last.status, 429);
  assert.match(last.json.error, /a lot of new sign-ups from this connection today/);
});
