#!/usr/bin/env node
"use strict";
// community-notify command line.
//
//   community-notify keys add <name>        make an API key (shown once)
//   community-notify keys list
//   community-notify keys remove <id|name>
//   community-notify vapid                  print the push public key (made if missing)
//   community-notify stats                  counts of accounts, devices, topics
//   community-notify import-forum <hub-state.json> [--vapid <hub vapid.json>]
//                    [--topic-prefix forum-] [--dry-run]
//
// Every command takes the data folder from --dir <folder>, or NOTIFY_DIR,
// or "dir" in the file named by --config / COMMUNITY_NOTIFY_CONFIG.
const fs = require("node:fs");
const path = require("node:path");
const { addKey, removeKey, readKeys } = require("../lib/keys");
const { loadVapid } = require("../lib/push");
const { createStore, ensurePrivateDir, writePrivate } = require("../lib/store");
const { fromForumState } = require("../lib/forum-import");

function arg(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function flag(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function dataDir(args) {
  const dir = arg(args, "--dir") || process.env.NOTIFY_DIR;
  if (dir) return path.resolve(dir);
  const cfg = arg(args, "--config") || process.env.COMMUNITY_NOTIFY_CONFIG;
  if (cfg) {
    const c = JSON.parse(fs.readFileSync(cfg, "utf8"));
    if (c.dir) return path.resolve(c.dir);
  }
  throw new Error("Which data folder? Pass --dir <folder>, or set NOTIFY_DIR.");
}

function usage() {
  console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(2, 15).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}

function main(argv) {
  const args = argv.slice();
  const cmd = args.shift();
  if (!cmd || cmd === "help" || cmd === "--help") return usage();
  const dir = dataDir(args);

  if (cmd === "keys") {
    const sub = args.shift();
    if (sub === "add") {
      const k = addKey(dir, args.join(" ").trim());
      console.log(`API key "${k.name}" (${k.id}). Copy it now; it is not shown again:\n\n${k.key}\n`);
      return;
    }
    if (sub === "list") {
      const list = readKeys(dir);
      if (!list.length) console.log("No API keys yet. Make one with: community-notify keys add <name>");
      for (const k of list) console.log(`${k.id}  ${k.name}  made ${k.created}`);
      return;
    }
    if (sub === "remove") {
      const ok = removeKey(dir, args.join(" ").trim());
      console.log(ok ? "Removed. Calls with that key stop working now." : "No key with that id or name.");
      if (!ok) process.exitCode = 1;
      return;
    }
    throw new Error("keys add <name> | keys list | keys remove <id|name>");
  }

  if (cmd === "vapid") {
    ensurePrivateDir(dir);
    console.log(loadVapid(path.join(dir, "vapid.json")).publicKey);
    return;
  }

  if (cmd === "stats") {
    const store = createStore(dir);
    let withEmail = 0,
      devices = 0;
    const topics = {};
    for (const [, a] of store.entries()) {
      if (a.emailVerified) withEmail++;
      devices += a.devices.length;
      for (const t of a.topics) topics[t] = (topics[t] || 0) + 1;
    }
    console.log(JSON.stringify({ accounts: store.size(), withEmail, devices, topics, counters: store.counters() }, null, 2));
    return;
  }

  if (cmd === "import-forum") {
    const vapid = arg(args, "--vapid");
    const prefix = arg(args, "--topic-prefix") || "forum-";
    const dry = flag(args, "--dry-run");
    const file = args.shift();
    if (!file) throw new Error("import-forum <hub-state.json> [--vapid <hub vapid.json>] [--topic-prefix forum-] [--dry-run]");
    const hub = JSON.parse(fs.readFileSync(file, "utf8"));
    const { accounts, report } = fromForumState(hub, { topicPrefix: prefix });
    if (dry) {
      console.log(JSON.stringify({ dryRun: true, ...report }, null, 2));
      return;
    }
    ensurePrivateDir(dir);
    const keyFile = path.join(dir, "vapid.json");
    if (vapid) {
      // The hub's push key: without it every imported device is dead.
      const keys = JSON.parse(fs.readFileSync(vapid, "utf8"));
      if (!keys.publicKey || !keys.privateKey) throw new Error(`${vapid} has no publicKey and privateKey`);
      if (fs.existsSync(keyFile)) {
        const have = JSON.parse(fs.readFileSync(keyFile, "utf8"));
        if (have.publicKey !== keys.publicKey) throw new Error(`${keyFile} already holds a different push key. Move it aside first if you are sure.`);
      } else writePrivate(keyFile, JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey }));
    } else if (report.devices) {
      console.error("Warning: no --vapid given. The imported devices only work with the hub's own push key (its vapid.json).");
    }
    const store = createStore(dir);
    if (store.size()) throw new Error(`${store.file} already has ${store.size()} accounts. Import into an empty data folder.`);
    for (const [id, a] of accounts) store.put(id, a);
    store.save();
    store.flush();
    console.log(JSON.stringify({ imported: true, file: store.file, ...report }, null, 2));
    return;
  }

  usage();
  process.exitCode = 1;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { main };
