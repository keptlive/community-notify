"use strict";
// API keys for server-to-server calls (a news site, a forum on another
// machine). A key looks like cnk_<43 characters>. Only its SHA-256 is
// stored, in <dir>/api-keys.json (mode 0600); the key itself is shown once,
// when it is made (bin/community-notify.js keys add <name>).
//
// The file is read again whenever it changes, so keys added or removed from
// the command line work without a restart. Keys can also come from the
// options: apiKeys: [{ name, key }] or [{ name, hash }].
//
// A key's name is its scope: a key sees and cancels only the messages sent
// under its own name. So names are unique: a second key with a name already
// in use is refused (options) or ignored with an error in the log (file).
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { sha256, safeEqual } = require("./util");
const { writePrivate, ensurePrivateDir } = require("./store");

const KEY_RE = /^cnk_[A-Za-z0-9_-]{32,64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

function keysFile(dir) {
  return path.join(dir, "api-keys.json");
}

function readKeys(dir) {
  const file = keysFile(dir);
  if (!fs.existsSync(file)) return [];
  if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  return Array.isArray(list) ? list : [];
}

function addKey(dir, name) {
  if (!NAME_RE.test(String(name || ""))) throw new Error("A key name is 1 to 40 letters, digits, spaces, dots, dashes or underscores.");
  ensurePrivateDir(dir);
  const list = readKeys(dir);
  if (list.some((k) => k.name === name)) throw new Error(`There is already a key named "${name}". Remove it first.`);
  const key = "cnk_" + crypto.randomBytes(32).toString("base64url");
  const rec = { id: "k_" + crypto.randomBytes(6).toString("base64url"), name, hash: sha256(key), created: new Date().toISOString() };
  writePrivate(keysFile(dir), JSON.stringify([...list, rec], null, 2));
  return { ...rec, key };
}

function removeKey(dir, idOrName) {
  const list = readKeys(dir);
  const keep = list.filter((k) => k.id !== idOrName && k.name !== idOrName);
  if (keep.length === list.length) return false;
  writePrivate(keysFile(dir), JSON.stringify(keep, null, 2));
  return true;
}

function createKeyring(dir, fromOptions = []) {
  const file = keysFile(dir);
  const configured = fromOptions
    .map((k) => ({ name: String(k.name || "key"), hash: k.hash || (k.key && KEY_RE.test(k.key) ? sha256(k.key) : null) }))
    .filter((k) => k.hash && NAME_RE.test(k.name));
  const names = new Set();
  for (const k of configured) {
    if (names.has(k.name)) throw new Error(`createNotify: two apiKeys are named "${k.name}"; a key's name is its scope, so names must differ`);
    names.add(k.name);
  }
  let cache = [],
    stamp = -1;
  function load() {
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      cache = [];
      stamp = 0;
      return cache;
    }
    if (mtime !== stamp) {
      try {
        const seen = new Set(names);
        cache = readKeys(dir).filter((k) => {
          if (!k || typeof k.name !== "string" || seen.has(k.name)) {
            console.error(`community-notify: ${file}: a second key named "${k && k.name}" is ignored; rename or remove it`);
            return false;
          }
          seen.add(k.name);
          return true;
        });
        stamp = mtime;
      } catch (e) {
        console.error(`community-notify: ${file} is not readable (${e.message}); API keys from it are off until it is fixed`);
        cache = [];
        stamp = mtime;
      }
    }
    return cache;
  }
  // The key record for an Authorization header, or null. Every stored hash
  // is compared in constant time.
  function check(header) {
    const m = /^Bearer (cnk_[A-Za-z0-9_-]+)$/.exec(String(header || ""));
    if (!m || !KEY_RE.test(m[1])) return null;
    const h = sha256(m[1]);
    let found = null;
    for (const k of [...configured, ...load()]) if (safeEqual(k.hash, h) && !found) found = k;
    return found ? { name: found.name } : null;
  }
  return { check, count: () => configured.length + load().length };
}

module.exports = { createKeyring, addKey, removeKey, readKeys, KEY_RE };
