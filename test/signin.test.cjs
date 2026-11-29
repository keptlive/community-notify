"use strict";
// Sign-up, email confirmation, sign-in by link and by code, wrong-code
// limits, changing the address, and device-only accounts folding in.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startNotify, browser, settle } = require("./helpers.cjs");

test("sign-up: a new address gets an account when the emailed link is used", async (t) => {
  const hub = await startNotify(t);
  const s = await hub.askSignin("Ada@Example.org", { name: "Ada" });
  assert.equal(s.mail.to, "ada@example.org", "addresses are lower-cased");
  assert.equal(s.mail.subject, "Sign in to Riverton Community");
  assert.match(s.mail.text, /This sets up your account/);
  assert.match(s.mail.html, /Sign in/);
  assert.ok(s.mail.text.includes(hub.base + hub.members.prefix + "#signin="), "the link opens the account page, token in the fragment");
  assert.equal(s.kind, "signin");

  // The link is only used by a POST from the page (a tap), never by opening it.
  const page = await hub.get(hub.members.prefix);
  assert.equal(page.status, 200);
  // The page first asks which address the link is for: nothing is used up.
  const peek = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin", peek: true });
  assert.deepEqual(peek.json, { kind: "signin", email: "ada@example.org" });
  // A link is one kind: a sign-in token sent as a change confirmation is refused.
  assert.equal((await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" })).status, 410);
  assert.equal((await hub.post("api/signin-complete", { token: s.linkToken })).status, 410, "the kind is required");
  const done = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin" });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.signedIn, true);
  assert.equal(done.json.isNew, true);
  assert.equal(done.json.name, "Ada");
  assert.equal(done.json.email, "ada@example.org");
  assert.equal(done.json.emailVerified, true);
  assert.match(done.json.accountId, /^[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(done.json.topics, ["welcome-desk"], "default topics are chosen for a new account");

  const again = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin" });
  assert.equal(again.status, 410);
  assert.match(again.json.error, /expired or was already used/);

  // The host sees a verified email.
  const acct = hub.members.getAccount(done.json.accountId);
  assert.equal(acct.emailVerified, true);
  assert.equal(acct.email, "ada@example.org");
  assert.deepEqual(acct.devices, []);
});

test("sign-in again: the same address reaches the same account, by code", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("bo@example.org", "Bo");
  const s = await hub.askSignin("bo@example.org");
  assert.match(s.mail.text, /sign back in/);
  assert.match(s.mail.html, /Welcome back, Bo/);
  const r = await hub.post("api/signin-complete", { id: s.id, code: s.code });
  assert.equal(r.status, 200);
  assert.equal(r.json.accountId, id);
  assert.equal(r.json.isNew, false);
  // The code works once.
  const twice = await hub.post("api/signin-complete", { id: s.id, code: s.code });
  assert.equal(twice.status, 410);
});

test("bad input is refused with a reason", async (t) => {
  const hub = await startNotify(t);
  const bad = await hub.post("api/signin", { email: "not an address" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, "Please enter a valid email address.");
  const two = await hub.post("api/signin", { email: "a@example.org,b@example.org" });
  assert.equal(two.status, 400, "a second recipient can never ride along");
  const form = await hub.post("api/signin", "email=a@example.org", { raw: true, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(form.status, 415);
  assert.match(form.json.error, /JSON/);
  const elsewhere = await hub.post("api/signin", { email: "a@example.org" }, { origin: "https://attacker.example" });
  assert.equal(elsewhere.status, 403);
  assert.match(elsewhere.json.error, /another website/);
  assert.equal(hub.mails().length, 0);
});

test("wrong codes: five per request, then ten per address per day from one connection", async (t) => {
  const hub = await startNotify(t, { clientIp: (req) => req.headers["x-test-ip"] || "192.0.2.1" });
  await hub.signup("cy@example.org");
  const s = await hub.askSignin("cy@example.org");
  const wrong = s.code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    const r = await hub.post("api/signin-complete", { id: s.id, code: wrong });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /code did not work/);
  }
  const sixth = await hub.post("api/signin-complete", { id: s.id, code: s.code });
  assert.equal(sixth.status, 429, "even the right code is refused after five wrong ones");
  assert.match(sixth.json.error, /Too many wrong codes. Ask for a new email/);
  const gone = await hub.post("api/signin-complete", { id: s.id, code: s.code });
  assert.equal(gone.status, 410, "the request is over");

  // Six tries counted so far today (the refused sixth counts too). Three
  // wrong on the next request makes nine; the tenth is the last one this
  // address may get wrong today.
  const s2 = await hub.askSignin("cy@example.org");
  for (let i = 0; i < 3; i++) assert.equal((await hub.post("api/signin-complete", { id: s2.id, code: wrong })).status, 400);
  const s3 = await hub.askSignin("cy@example.org");
  assert.equal((await hub.post("api/signin-complete", { id: s3.id, code: wrong })).status, 400);
  const over = await hub.post("api/signin-complete", { id: s3.id, code: wrong });
  assert.equal(over.status, 429);
  assert.match(over.json.error, /Too many wrong codes for this address today/);

  // A stranger guessing from one connection does not lock the owner out:
  // the owner's own connection still signs in by code.
  const s4 = await hub.askSignin("cy@example.org");
  const mine = await hub.post("api/signin-complete", { id: s4.id, code: s4.code }, { headers: { "x-test-ip": "198.51.100.7" } });
  assert.equal(mine.status, 200, mine.text);
});

test("wrong codes from many connections hit a looser ceiling for the address", async (t) => {
  const hub = await startNotify(t, { clientIp: (req) => req.headers["x-test-ip"] || "192.0.2.1" });
  await hub.signup("cyd@example.org");
  // Five emails an hour to one address, so this takes a few (mocked) hours.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let wrongs = 0,
    last = null;
  for (let round = 0; round < 10 && !(last && last.status === 429); round++) {
    if (round % 4 === 0 && round > 0) t.mock.timers.tick(3600e3 + 1000);
    const s = await hub.askSignin("cyd@example.org");
    const wrong = s.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      last = await hub.post("api/signin-complete", { id: s.id, code: wrong }, { headers: { "x-test-ip": `2001:db8:${round + 1}::1` } });
      if (last.status !== 400) break;
      wrongs++;
    }
  }
  assert.equal(last.status, 429);
  assert.match(last.json.error, /for this address today/);
  assert.equal(wrongs, 30, "thirty wrong codes a day from all connections together, then no more");
});

test("at most five sign-in emails an hour to one address", async (t) => {
  const hub = await startNotify(t);
  for (let i = 0; i < 5; i++) assert.equal((await hub.post("api/signin", { email: "di@example.org" })).status, 200);
  const sixth = await hub.post("api/signin", { email: "di@example.org" });
  assert.equal(sixth.status, 429);
  assert.match(sixth.json.error, /several emails to that address this hour/);
  assert.equal(hub.mails().length, 5);
});

test("a failed send says so, and email off says why", async (t) => {
  const failing = await startNotify(t, { mail: { send: async () => false }, outbox: {} });
  const r = await failing.post("api/signin", { email: "ed@example.org" });
  assert.equal(r.status, 502);
  assert.match(r.json.error, /could not send the email/);

  const off = await startNotify(t, { mail: undefined, outbox: {} });
  const r2 = await off.post("api/signin", { email: "ed@example.org" });
  assert.equal(r2.status, 503);
  assert.match(r2.json.error, /Email is not set up/);
  assert.equal((await off.get("api/config")).json.email, false);
});

test("paused sign-ups still let existing members in", async (t) => {
  let open = true;
  const hub = await startNotify(t, { signups: () => open });
  await hub.signup("fa@example.org");
  open = false;
  const fresh = await hub.post("api/signin", { email: "new@example.org" });
  assert.equal(fresh.status, 403);
  assert.equal(fresh.json.error, "No account uses new@example.org, and new sign-ups are paused right now.");
  assert.equal((await hub.post("api/signin", { email: "fa@example.org" })).status, 200);
  const sub = await hub.post("api/push", { subscription: browser().subscription });
  assert.equal(sub.status, 403, "no new device-only accounts either");
});

test("a device-only account folds into the email account it signs in to", async (t) => {
  const hub = await startNotify(t);
  const existing = await hub.signup("gu@example.org", "Gus");
  const phone = browser();
  const dev = await hub.post("api/push", { subscription: phone.subscription, topics: ["news"] });
  assert.equal(dev.status, 200, dev.text);
  assert.equal(dev.json.created, true);
  const deviceOnly = dev.json.accountId;
  assert.equal(dev.json.emailVerified, false);

  // Asked from this browser, finished in this browser: it folds in.
  const s = await hub.askSignin("gu@example.org", { token: deviceOnly });
  const r = await hub.post("api/signin-complete", { id: s.id, code: s.code }, { token: deviceOnly });
  assert.equal(r.status, 200);
  assert.equal(r.json.accountId, existing);
  assert.equal(r.json.folded, true);
  assert.equal(r.json.devices.length, 1, "the device came along");
  assert.ok(r.json.topics.includes("news"), "and its topics");
  assert.equal(hub.members.getAccount(deviceOnly), null, "the device-only account is gone");
});

test("a device-only account takes a brand-new address itself", async (t) => {
  const hub = await startNotify(t);
  const dev = await hub.post("api/push", { subscription: browser().subscription });
  const id = dev.json.accountId;
  const s = await hub.askSignin("ha@example.org", { name: "Hal", token: id });
  const r = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin" }, { token: id });
  assert.equal(r.json.accountId, id, "same account, now with an email");
  assert.equal(r.json.isNew, true);
  assert.equal(r.json.email, "ha@example.org");
});

test("a forwarded sign-in link never takes the reader's own account along", async (t) => {
  const hub = await startNotify(t);
  // The reader: a device-only account on their phone.
  const phone = browser();
  const victim = (await hub.post("api/push", { subscription: phone.subscription, topics: ["news"] })).json.accountId;
  // Someone asks for a sign-in email for their own address and forwards the link.
  const s = await hub.askSignin("mallory@example.org");
  const peek = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin", peek: true }, { token: victim });
  assert.equal(peek.json.email, "mallory@example.org", "the page shows whose account the link is for");
  const r = await hub.post("api/signin-complete", { token: s.linkToken, kind: "signin" }, { token: victim });
  assert.equal(r.status, 200);
  assert.equal(r.json.folded, false);
  assert.notEqual(r.json.accountId, victim);
  assert.equal(r.json.devices.length, 0, "the reader's device did not move");
  const still = hub.members.getAccount(victim);
  assert.equal(still.devices.length, 1, "the reader's account and device are untouched");

  // Asked by one device-only browser, finished in another: neither folds.
  const a = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  const b = (await hub.post("api/push", { subscription: browser().subscription })).json.accountId;
  const s2 = await hub.askSignin("nia@example.org", { token: a });
  const r2 = await hub.post("api/signin-complete", { token: s2.linkToken, kind: "signin" }, { token: b });
  assert.equal(r2.json.isNew, true);
  assert.ok(r2.json.accountId !== a && r2.json.accountId !== b, "a fresh account for the address");
  assert.ok(hub.members.getAccount(a) && hub.members.getAccount(b), "both device-only accounts are untouched");
});

test("an email account never folds into another (shared browsers)", async (t) => {
  const hub = await startNotify(t);
  const a = await hub.signup("ivy@example.org");
  const b = await hub.signup("jo@example.org");
  const s = await hub.askSignin("jo@example.org");
  const r = await hub.post("api/signin-complete", { id: s.id, code: s.code }, { token: a });
  assert.equal(r.json.accountId, b);
  assert.equal(r.json.folded, false);
  assert.ok(hub.members.getAccount(a), "the other person's account is untouched");
});

test("changing the address is confirmed by the new address, in the browser that asked", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("kai@example.org", "Kai");
  const s = await hub.askSignin("kai.new@example.org", { token: id, change: true });
  assert.equal(s.mail.subject, "Confirm your email for Riverton Community");
  assert.equal(s.kind, "confirm");
  assert.ok(!s.mail.text.includes("Kai") && !s.mail.html.includes("Kai"), "the asker's name is not in the email");
  // Not changed until confirmed.
  assert.equal(hub.members.getAccount(id).email, "kai@example.org");
  // The link tapped in any other browser does nothing, and stays usable.
  const elsewhere = await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" });
  assert.equal(elsewhere.status, 409);
  assert.match(elsewhere.json.error, /browser where you asked/);
  const other = await hub.signup("other@example.org");
  assert.equal((await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" }, { token: other })).status, 409);
  assert.equal((await hub.post("api/signin-complete", { id: s.id, code: s.code }, { token: other })).status, 409, "nor the code");
  assert.equal(hub.members.getAccount(id).email, "kai@example.org");
  // In the asking browser it works.
  const r = await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" }, { token: id });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.confirmed, true);
  assert.equal(r.json.email, "kai.new@example.org");
  assert.equal(hub.members.getAccount(id).email, "kai.new@example.org");
  assert.equal(hub.members.findAccountByEmail("kai@example.org"), null, "the old address is free again");

  // An address with its own account: the asker sees the usual answer (no
  // telling who is a member); the address gets a note, and no code works.
  await hub.signup("lu@example.org");
  const before = hub.mails().length;
  const taken = await hub.post("api/signin", { email: "lu@example.org", change: true }, { token: id });
  assert.equal(taken.status, 200);
  assert.equal(taken.json.email, "lu@example.org");
  const note = hub.mails()[before];
  assert.equal(note.to, "lu@example.org");
  assert.match(note.text, /already has its own account, so nothing changed/);
  assert.ok(!/\d{3} \d{3}/.test(note.text), "no code in it");
  assert.equal((await hub.post("api/signin-complete", { id: taken.json.id, code: "123456" }, { token: id })).status, 410);
  assert.equal(hub.members.getAccount(id).email, "kai.new@example.org");

  const same = await hub.post("api/signin", { email: "kai.new@example.org", change: true }, { token: id });
  assert.equal(same.status, 409);
  const noAuth = await hub.post("api/signin", { email: "x@example.org", change: true });
  assert.equal(noAuth.status, 401);
});

test("nobody can hand an admin address to their own account", async (t) => {
  const hub = await startNotify(t);
  const mallory = await hub.signup("mallory@example.org");
  const s = await hub.askSignin("admin@example.org", { token: mallory, change: true });
  // The admin taps the link in their own browser, signed in or not.
  assert.equal((await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" })).status, 409);
  const adminAcct = await hub.signup("admin2@example.org");
  assert.equal((await hub.post("api/signin-complete", { token: s.linkToken, kind: "confirm" }, { token: adminAcct })).status, 409);
  assert.equal(hub.members.isAdmin(mallory), false);
  assert.equal(hub.members.getAccount(mallory).email, "mallory@example.org");
});

test("removing the email keeps a way back in", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("mo@example.org");
  const r = await hub.post("api/account", { removeEmail: true }, { token: id });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /could not sign in again/);
  await hub.post("api/push", { subscription: browser().subscription }, { token: id });
  await settle();
  const ok = await hub.post("api/account", { removeEmail: true }, { token: id });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.emailVerified, false);
  assert.equal(ok.json.email, undefined);
});

test("profile, preference and topic choices", async (t) => {
  const hub = await startNotify(t);
  const id = await hub.signup("ned@example.org");
  const r = await hub.post("api/account", { name: "  Ned \n Stark ", prefer: "email" }, { token: id });
  assert.equal(r.json.name, "Ned Stark");
  assert.equal(r.json.prefer, "email");
  assert.equal((await hub.post("api/account", { prefer: "pigeon" }, { token: id })).status, 400);
  // A refused request changes nothing, not even its valid fields.
  assert.equal((await hub.post("api/account", { name: "Changed", prefer: "pigeon" }, { token: id })).status, 400);
  assert.equal(hub.members.getAccount(id).name, "Ned Stark");
  hub.members.subscribe(id, "host-topic-1");
  const tp = await hub.post("api/topics", { topics: ["news", "agendas"] }, { token: id });
  assert.deepEqual(tp.json.topics.sort(), ["agendas", "host-topic-1", "news"], "the host's own topics stay");
  const bad = await hub.post("api/topics", { topics: ["secret"] }, { token: id });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /no topic "secret"/);
  const who = await hub.get("api/account", { token: "x".repeat(32) });
  assert.equal(who.status, 401);
  assert.match(who.json.error, /not found/);
  const del = await hub.post("api/delete", { confirm: true }, { token: id });
  assert.equal(del.json.deleted, true);
  assert.equal(hub.members.getAccount(id), null);
  assert.equal(hub.members.findAccountByEmail("ned@example.org"), null);
});

test("the emailed link carries the way back to the page the member came from", async (t) => {
  const hub = await startNotify(t);
  const linkOf = async (body) => {
    const before = hub.mails().length;
    const r = await hub.post("api/signin", body);
    assert.equal(r.status, 200, r.text);
    return /https?:\/\/\S+/.exec(hub.mails()[before].text)[0];
  };
  const page = hub.base + hub.members.prefix;

  const link = await linkOf({ email: "ada@example.org", name: "Ada", return: "/calendar?day=2#list" });
  assert.ok(link.startsWith(page + "?return=%2Fcalendar%3Fday%3D2%23list#signin="), link.replace(/=[\w-]{20,}$/, "=..."));
  // The token stays in the fragment, after the query, where no server sees it.
  assert.equal(new URL(link).searchParams.get("return"), "/calendar?day=2#list");
  assert.match(new URL(link).hash, /^#signin=[A-Za-z0-9_-]{32}$/);
  // The HTML button has the same link.
  assert.ok(hub.mails().at(-1).html.includes("?return=%2Fcalendar%3Fday%3D2%23list#signin="));

  // Without one, and with anything that is not a plain path on this site,
  // the link is the bare account page.
  // (A browser resolves "/x/..//host" to the path "//host": another site.)
  const elsewhere = ["/x/..//evil.example/", "/x/%2e%2e//evil.example/login", "/.//evil.example", "/%2E//evil.example", "/x/../..//evil.example"];
  for (const bad of [undefined, "", "//evil.example/x", "/\\evil.example", "https://evil.example/", "calendar", "/a b", "/a\tb", 7, { a: 1 }, "/" + "a".repeat(300), ...elsewhere]) {
    const plain = await linkOf({ email: `p${Math.random().toString(36).slice(2)}@example.org`, return: bad });
    assert.ok(plain.startsWith(page + "#signin="), JSON.stringify(bad) + " -> " + plain.replace(/=[\w-]{20,}$/, "=..."));
  }

  // What goes into the link is the path a browser would open, and every
  // character a mail app might end a link at is encoded.
  const tidy = await linkOf({ email: "tidy@example.org", return: "/a/../calendar/(1)'x!*" });
  assert.ok(tidy.startsWith(page + "?return=%2Fcalendar%2F%281%29%27x%21%2A#signin="), tidy.replace(/=[\w-]{20,}$/, "=..."));

  // A change of address carries it too.
  const ada = await hub.signup("ada2@example.org", "Ada");
  const before = hub.mails().length;
  const r = await hub.post("api/signin", { email: "new@example.org", change: true, return: "/calendar" }, { token: ada });
  assert.equal(r.status, 200, r.text);
  assert.ok(hub.mails()[before].text.includes(page + "?return=%2Fcalendar#confirm="));
});
