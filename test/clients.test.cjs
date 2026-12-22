"use strict";
// The Python client example against a running server, the forum import,
// the command line and the standalone server's config.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawnSync } = require("node:child_process");
const { startNotify, browser, quiet } = require("./helpers.cjs");
const { fromForumState } = require("../lib/forum-import");
const { createNotify } = require("../index");
const { loadConfig } = require("../server");

const ROOT = path.join(__dirname, "..");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

function run(cmd, args, env) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout: 30000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

test("the Python client sends to a topic and reads topics", { skip: !hasPython && "python3 not found" }, async (t) => {
  const key = "cnk_" + crypto.randomBytes(32).toString("base64url");
  const hub = await startNotify(t, { apiKeys: [{ name: "news", key }] });
  const id = await hub.signup("ivo@example.org");
  await hub.post("api/topics", { topics: ["news"] }, { token: id });
  const env = { NOTIFY_URL: hub.base, NOTIFY_API_KEY: key };
  const script = path.join(ROOT, "examples/python/notify_client.py");
  const topics = await run("python3", ["-I", script, "topics"], env);
  assert.equal(topics.code, 0, topics.stderr);
  assert.equal(JSON.parse(topics.stdout).find((x) => x.id === "news").followers, 1);
  const n = hub.mails().length;
  const sent = await run("python3", ["-I", script, "topic", "news", "Road work", "Elm St closed Monday.", "--url", "https://news.example.org/a/2", "--key", "road-1"], env);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(JSON.parse(sent.stdout).stats.email_sent, 1);
  const again = await run("python3", ["-I", script, "topic", "news", "Road work", "x", "--key", "road-1"], env);
  assert.equal(JSON.parse(again.stdout).duplicate, true);
  assert.equal(hub.mails().length - n, 1);
  const bad = await run("python3", ["-I", script, "topic", "news", "x"], { ...env, NOTIFY_API_KEY: "cnk_" + "B".repeat(43) });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /refused \(401\)/);
});

// A made-up hub state in the Community Forum shape. No real data.
function hubState() {
  const sub = browser().subscription;
  return {
    webAccounts: {
      AAAAAAAAAAAAAAAAAAAAAA: {
        name: "Rita", email: "rita@example.org", emailVerified: true, whatsapp: null, subs: ["2abc", "9xyz"], allTopics: true,
        xid: "web:00000000-0000-4000-8000-000000000001", closedFollows: ["1old"], created: "2026-01-02T03:04:05.000Z",
        devices: [{ id: "d1", endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, platform: "android", created: "2026-01-03T00:00:00.000Z" },
          { id: "d2", endpoint: "https://evil.example/x", p256dh: sub.keys.p256dh, auth: sub.keys.auth }],
      },
      BBBBBBBBBBBBBBBBBBBBBB: { name: "Sol", email: "sol@example.org", emailVerified: false, whatsapp: "15550000000", whatsappVerified: true, subs: [], created: "2026-02-01T00:00:00.000Z" },
      CCCCCCCCCCCCCCCCCCCCCC: { name: "Twin", email: "RITA@example.org", emailVerified: true, subs: ["2abc"], created: "2026-03-01T00:00:00.000Z" },
      "bad id": { name: "x" },
    },
  };
}

test("forum import: ids kept, verified emails only, topics mapped", () => {
  const { accounts, report } = fromForumState(hubState());
  const map = new Map(accounts);
  const rita = map.get("AAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(rita.email, "rita@example.org");
  assert.equal(rita.devices.length, 1);
  assert.deepEqual(rita.topics.sort(), ["forum-2abc", "forum-9xyz", "forum-all"]);
  assert.equal(rita.data.forum.xid, "web:00000000-0000-4000-8000-000000000001");
  const sol = map.get("BBBBBBBBBBBBBBBBBBBBBB");
  assert.equal(sol.email, null, "an address nobody confirmed is not used");
  assert.equal(sol.data.forum.unverifiedEmail, "sol@example.org", "but the hub still has it");
  assert.equal(sol.data.forum.whatsapp, "15550000000");
  assert.equal(map.get("CCCCCCCCCCCCCCCCCCCCCC").email, null, "the older account keeps a shared address");
  assert.deepEqual(report, {
    accounts: 3, withEmail: 1, devices: 1, devicesDropped: 1, removedDevices: 0, follows: 3, followsDropped: 0, allTopics: 1,
    closedFollows: 1, unverifiedEmails: 1, whatsapp: 1, duplicateEmails: 1, badIds: 1, skipped: 0, problems: 3,
  });
});

test("forum import: nothing a hub kept is lost, and old single-channel accounts are read", () => {
  const { accounts, report } = fromForumState(
    {
      webAccounts: {
        DDDDDDDDDDDDDDDDDDDDDD: { name: "", email: null, subs: [], devices: [], removedDevices: ["dev1"], verified: true, xidHistory: [null, "email:x"], somethingNew: { a: 1 } },
        EEEEEEEEEEEEEEEEEEEEEE: { name: "Old", channel: "email", contact: "Old@example.org", subs: ["2abc", "2abc"] },
        FFFFFFFFFFFFFFFFFFFFFF: { name: "Phone", channel: "whatsapp", contact: "15550000001", subs: [] },
        GGGGGGGGGGGGGGGGGGGGGG: { name: "Empty", email: null, subs: [] },
      },
    },
    { now: 5, keepEmpty: true },
  );
  const map = new Map(accounts);
  assert.equal(report.problems, 0);
  assert.equal(report.accounts, 4);
  const d = map.get("DDDDDDDDDDDDDDDDDDDDDD");
  assert.deepEqual(d.removedDevices, ["dev1"], "a removed device stays removed");
  assert.deepEqual(d.data.forum, { verified: true, xidHistory: [null, "email:x"], somethingNew: { a: 1 } });
  assert.equal(d.created, 5);
  assert.equal(map.get("EEEEEEEEEEEEEEEEEEEEEE").email, "old@example.org");
  assert.deepEqual(map.get("EEEEEEEEEEEEEEEEEEEEEE").topics, ["forum-2abc"]);
  assert.equal(map.get("FFFFFFFFFFFFFFFFFFFFFF").data.forum.whatsapp, "15550000001");
});

test("the command line imports a hub into an empty folder, with its push key", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cn-cli-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "hub-state.json");
  fs.writeFileSync(stateFile, JSON.stringify(hubState()));
  const vapidFile = path.join(tmp, "hub-vapid.json");
  require("../lib/push").loadVapid(vapidFile);
  const dir = path.join(tmp, "data");
  const cli = path.join(ROOT, "bin/community-notify.js");
  const dry = await run(process.execPath, [cli, "import-forum", stateFile, "--dir", dir, "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).accounts, 3);
  assert.equal(fs.existsSync(dir), false, "a dry run writes nothing");
  const r = await run(process.execPath, [cli, "import-forum", stateFile, "--dir", dir, "--vapid", vapidFile]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.statSync(path.join(dir, "vapid.json")).mode & 0o777, 0o600);
  const m = createNotify({ dir, baseUrl: "https://forum.example.org", log: quiet });
  t.after(() => m.stop());
  assert.equal(m.publicKey, JSON.parse(fs.readFileSync(vapidFile, "utf8")).publicKey, "the hub's push key is kept");
  assert.equal(m.getAccount("AAAAAAAAAAAAAAAAAAAAAA").email, "rita@example.org");
  assert.equal(m.findAccountByEmail("rita@example.org"), "AAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(m.getData("AAAAAAAAAAAAAAAAAAAAAA", "forum").closedFollows[0], "1old");
  assert.deepEqual(m.subscribers("forum-2abc").sort(), ["AAAAAAAAAAAAAAAAAAAAAA", "CCCCCCCCCCCCCCCCCCCCCC"]);
  const twice = await run(process.execPath, [cli, "import-forum", stateFile, "--dir", dir]);
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /Import into an empty data folder/);

  const keys = await run(process.execPath, [cli, "keys", "add", "news", "--dir", dir]);
  assert.match(keys.stdout, /cnk_[A-Za-z0-9_-]{43}/);
  const list = await run(process.execPath, [cli, "keys", "list", "--dir", dir]);
  assert.match(list.stdout, /news/);
  assert.ok(!list.stdout.includes("cnk_"), "the key itself is never listed");
  const pub = await run(process.execPath, [cli, "vapid", "--dir", dir]);
  assert.equal(pub.stdout.trim(), m.publicKey);
});

test("the standalone server reads its config and the environment", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cn-cfg-"));
  try {
    const file = path.join(tmp, "config.json");
    fs.writeFileSync(file, JSON.stringify({ dir: path.join(tmp, "data"), baseUrl: "https://notify.example.org", siteName: "Riverton", port: 4999 }));
    const c = loadConfig(["--config", file], { MAILGUN_API_KEY: "test-only", MAILGUN_DOMAIN: "mail.example.org", NOTIFY_ADMINS: "a@example.org, b@example.org" });
    assert.equal(c.port, 4999);
    assert.equal(c.options.siteName, "Riverton");
    assert.deepEqual(c.options.admins, ["a@example.org", "b@example.org"]);
    assert.equal(c.options.mail.mailgun.domain, "mail.example.org");
    assert.equal(c.options.port, undefined);
    // Test mode from the environment works wherever the key is set.
    const keyed = path.join(path.dirname(file), "keyed.json");
    fs.writeFileSync(keyed, JSON.stringify({ dir: "/tmp/x", baseUrl: "https://www.example.org", mail: { mailgun: { apiKey: "test-only", domain: "mail.example.org" } } }));
    assert.equal(loadConfig(["--config", keyed], {}).options.mail.mailgun.testMode, undefined);
    assert.equal(loadConfig(["--config", keyed], { MAILGUN_TEST_MODE: "1" }).options.mail.mailgun.testMode, true);
    assert.equal(loadConfig(["--config", keyed], { MAILGUN_TEST_MODE: "1" }).options.mail.mailgun.apiKey, "test-only");
    assert.equal(loadConfig(["--config", file], { MAILGUN_API_KEY: "test-only", MAILGUN_DOMAIN: "mail.example.org", MAILGUN_TEST_MODE: "1" }).options.mail.mailgun.testMode, true);
    assert.equal(loadConfig(["--config", file], { MAILGUN_API_KEY: "test-only", MAILGUN_DOMAIN: "mail.example.org" }).options.mail.mailgun.testMode, false);
    const dev = loadConfig(["--dev"], {});
    assert.equal(dev.options.development, true);
    assert.deepEqual(dev.options.mail, { console: true });
    assert.throws(() => loadConfig([], {}), /data folder/);
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, "examples/config.example.json"), "utf8"));
    assert.equal(example.baseUrl, "https://notify.example.org");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the standalone server answers a browser's icon request without an error", async (t) => {
  const { createServer } = require("../server");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-standalone-"));
  const { server, members } = createServer({ dir, baseUrl: "http://127.0.0.1:1", siteName: "Riverton", log: { log() {}, error() {} } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    members.stop();
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + "/favicon.ico")).status, 204);
  assert.equal((await fetch(base + "/healthz")).status, 200);
  assert.equal((await fetch(base + "/nothing-here")).status, 404);
});
