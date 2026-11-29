"use strict";
// Shared test setup: a real HTTP server around createNotify, in a fresh
// temporary folder, with email and push written to test outboxes.
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { createNotify } = require("../index");

const quiet = { log() {}, error() {} };

async function startNotify(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-test-"));
  const mailOut = path.join(dir, "mail.jsonl");
  const pushOut = path.join(dir, "push.jsonl");
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const responses = new Map(); // endpoint -> status the fake push service answers
  const members = createNotify({
    dir: path.join(dir, "data"),
    baseUrl: base,
    siteName: "Riverton Community",
    admins: ["admin@example.org"],
    storageKey: "riverton-account",
    topics: [
      { id: "news", name: "Town news", description: "Notices from the town" },
      { id: "agendas", name: "Meeting agendas" },
      { id: "welcome-desk", name: "Welcome desk", default: true },
    ],
    mail: { mailgun: { apiKey: "test-not-a-key", domain: "mail.example.org" } },
    outbox: { mail: mailOut, push: pushOut, pushRespond: (endpoint) => responses.get(endpoint) || 201 },
    // The first notification at once, and "gone" believed at once: the real
    // waits (seconds) are tried in devices.test.cjs with short ones.
    push: { welcomeAfter: [0], newDeviceGrace: 0 },
    log: quiet,
    ...options,
  });
  server.on("request", async (req, res) => {
    if (!(await members.handle(req, res))) {
      res.writeHead(404);
      res.end("not here");
    }
  });
  t.after(() => {
    members.stop();
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const P = members.prefix;

  async function call(method, route, body, { token, origin, headers = {}, raw } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = "Bearer " + token;
    if (origin) h.Origin = origin;
    if (body !== undefined && !raw) h["Content-Type"] = "application/json";
    const res = await fetch(base + (route.startsWith("/") ? route : P + route), {
      method,
      headers: h,
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  const hub = {
    base,
    dir: path.join(dir, "data"),
    members,
    responses,
    mails: () => lines(mailOut),
    pushes: () => lines(pushOut),
    post: (route, body, opts) => call("POST", route, body, opts),
    get: (route, opts) => call("GET", route, undefined, opts),
    call,
    // Ask for a sign-in email and pull the link token and code out of it.
    async askSignin(email, { name, token, change } = {}) {
      const before = hub.mails().length;
      const r = await hub.post("api/signin", { email, name, change }, { token });
      assert.equal(r.status, 200, r.text);
      const mail = hub.mails()[before];
      assert.ok(mail, "an email went out");
      const link = /#(signin|confirm)=([A-Za-z0-9_-]+)/.exec(mail.text);
      assert.ok(link, "the email has a link with the token in its fragment");
      const code = /(\d{3}) (\d{3})/.exec(mail.text);
      return { id: r.json.id, mail, kind: link[1], linkToken: link[2], code: code[1] + code[2] };
    },
    // A full sign-up by email, returning the new account's id.
    async signup(email, name = "") {
      const s = await hub.askSignin(email, { name });
      const r = await hub.post("api/signin-complete", { id: s.id, code: s.code });
      assert.equal(r.status, 200, r.text);
      return r.json.accountId;
    },
  };
  return hub;
}

// A browser: its push keys, and the subscription it would hand the page.
function browser(host = "fcm.googleapis.com") {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    auth,
    subscription: {
      endpoint: `https://${host}/fcm/send/${crypto.randomBytes(12).toString("base64url")}`,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
  };
}

// RFC 8291, receiving side: what the browser does with a push body.
function decrypt(b, body) {
  const buf = Buffer.from(body, "base64url");
  const salt = buf.subarray(0, 16);
  const idlen = buf[20];
  const asPublic = buf.subarray(21, 21 + idlen);
  const ct = buf.subarray(21 + idlen);
  const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const uaPublic = b.ecdh.getPublicKey();
  const ikm = hmac(hmac(b.auth, b.ecdh.computeSecret(asPublic)), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, "last-record delimiter");
  return JSON.parse(plain.subarray(0, plain.length - 1));
}

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

module.exports = { startNotify, browser, decrypt, settle, quiet };
