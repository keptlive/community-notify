"use strict";
// What the module serves besides JSON: the account page, scripts, the
// service worker, the manifest, and the edges of the router. Strings only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startNotify } = require("./helpers.cjs");

test("the account page, with a strict content security policy", async (t) => {
  const hub = await startNotify(t);
  const r = await hub.get(hub.members.prefix);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  const csp = r.headers.get("content-security-policy");
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(r.text.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  assert.ok(r.text.includes("Your account · Riverton Community"));
  assert.ok(r.text.includes('"storageKey":"riverton-account"'));
  assert.ok(r.text.includes(hub.members.prefix + "client.js"));
  assert.ok(r.text.includes('<link rel="manifest" href="' + hub.members.prefix + 'manifest.webmanifest">'));
  for (const id of ["cn-signin-form", "cn-code-form", "cn-push-toggle", "cn-signout", "cn-topics", "cn-finish-btn"]) assert.ok(r.text.includes(`id="${id}"`), id);
  const bare = await hub.get(hub.members.prefix.slice(0, -1) + "?return=/calendar");
  assert.equal(bare.status, 308);
  assert.equal(bare.headers.get("location"), hub.members.prefix + "?return=/calendar");
});

test("scripts carry the site's settings; the worker may take a wider scope", async (t) => {
  const hub = await startNotify(t);
  const c = await hub.get("client.js");
  assert.equal(c.status, 200);
  assert.match(c.headers.get("content-type"), /text\/javascript/);
  assert.ok(!c.text.includes("__COMMUNITY_NOTIFY_CONFIG__"));
  assert.ok(c.text.includes('"storageKey":"riverton-account"'));
  assert.ok(c.text.includes("window.CommunityNotify"));
  const etag = c.headers.get("etag");
  const cached = await hub.get("client.js", { headers: { "If-None-Match": etag } });
  assert.equal(cached.status, 304);

  const sw = await hub.get("sw.js");
  assert.equal(sw.headers.get("service-worker-allowed"), "/");
  assert.equal(sw.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.ok(sw.text.includes('"siteName":"Riverton Community"'));
  assert.ok(sw.text.includes("showNotification"));
  const embed = await hub.get("embed.js");
  assert.ok(embed.text.includes("CommunityNotifyEmbed"));
  assert.ok(embed.text.includes('"baseUrl":"' + hub.base + '"'));
  const man = await hub.get("manifest.webmanifest");
  assert.equal(JSON.parse(man.text).display, "standalone");
  assert.equal(JSON.parse(man.text).start_url, hub.members.prefix);
});

test("the router: unknown routes, other paths, methods", async (t) => {
  const hub = await startNotify(t);
  const nope = await hub.get("api/nothing", { token: await hub.signup("gil@example.org") });
  assert.equal(nope.status, 404);
  assert.equal(nope.json.error, "There is no such route.");
  const outside = await hub.get("/calendar");
  assert.equal(outside.text, "not here", "paths outside the prefix are left to the host");
  const traversal = await hub.get(hub.members.prefix + "..%2F..%2Fpackage.json");
  assert.equal(traversal.status, 404);
  const signedOut = await hub.get("api/account");
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.json.error, "Sign in first.");
  const big = await hub.post("api/signin", { email: "a@example.org", pad: "x".repeat(20000) });
  assert.equal(big.status, 413);
  const notJson = await hub.post("api/signin", "{oops", { raw: true, headers: { "Content-Type": "application/json" } });
  assert.equal(notJson.status, 400);
  assert.match(notJson.json.error, /not valid JSON/);
});

test("guessing account ids from one connection is cut off", async (t) => {
  const hub = await startNotify(t);
  let last;
  for (let i = 0; i < 301; i++) last = await hub.get("api/account", { token: "guess" + String(i).padStart(20, "0") });
  assert.equal(last.status, 429);
});
