"use strict";
// HTTP helpers: reading bodies with a size cap, JSON answers, rate limits
// and the visitor's address.
const crypto = require("node:crypto");
const net = require("node:net");
const { fail } = require("./util");

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, { ...JSON_HEADERS, ...headers });
  res.end(JSON.stringify(body));
  return true;
}

// The raw body, at most `max` bytes. Past that: 413.
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0,
      done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > max) {
        done = true;
        reject(fail(413, "That request is too large."));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!done) reject(e);
    });
  });
}

// A JSON object from the body. Requires Content-Type: application/json,
// which a cross-site HTML form can never send (so no CSRF by form).
async function readJson(req, max = 16 * 1024) {
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (!type.startsWith("application/json")) throw fail(415, "Send JSON with Content-Type: application/json.");
  const raw = await readRaw(req, max);
  if (!raw.length) return {};
  let v;
  try {
    v = JSON.parse(raw.toString("utf8"));
  } catch {
    throw fail(400, "That request was not valid JSON.");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw fail(400, "Send a JSON object.");
  return v;
}

// Sliding-window limits kept in memory: limiter.hit(bucket, key, limit,
// windowMs) counts one try and answers true when the key is over its limit.
// A restart forgets them, which only ever lets someone try again. At most
// `maxKeys` keys are kept; past that the least recently used go first, so a
// flood of new keys cannot grow memory without end.
function createLimiter({ maxKeys = 100000 } = {}) {
  const logs = new Map();
  function hit(bucket, key, limit, windowMs) {
    const k = bucket + "\0" + key;
    const now = Date.now();
    const hits = (logs.get(k) || []).filter((t) => now - t < windowMs);
    logs.delete(k); // re-inserted below: the Map's order is least recently used first
    if (hits.length >= limit) {
      logs.set(k, hits);
      return true;
    }
    hits.push(now);
    logs.set(k, hits);
    while (logs.size > maxKeys) logs.delete(logs.keys().next().value);
    return false;
  }
  // Takes back the last try (a right code doesn't count against the
  // address's daily allowance of wrong ones).
  function undo(bucket, key) {
    const hits = logs.get(bucket + "\0" + key);
    if (hits) hits.pop();
  }
  // Read the count without adding a try.
  function count(bucket, key, windowMs) {
    const now = Date.now();
    return (logs.get(bucket + "\0" + key) || []).filter((t) => now - t < windowMs).length;
  }
  function prune(maxWindowMs = 86400e3) {
    const now = Date.now();
    for (const [k, hits] of logs) {
      const keep = hits.filter((t) => now - t < maxWindowMs);
      if (keep.length) logs.set(k, keep);
      else logs.delete(k);
    }
  }
  return { hit, undo, count, prune, size: () => logs.size };
}

// The part of an address that one visitor controls: an IPv4 address, or the
// /64 network of an IPv6 address (one home or phone gets a whole /64, so a
// limit per single IPv6 address would be no limit at all).
function addressKey(raw) {
  let ip = String(raw || "").trim();
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!net.isIPv6(ip)) return ip;
  const width = (groups) => groups.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  let groups = h;
  if (tail !== undefined) {
    const t = tail ? tail.split(":") : [];
    groups = [...h, ...Array(Math.max(0, 8 - width(h) - width(t))).fill("0"), ...t];
  }
  return groups.slice(0, 4).map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16).toString(16) : "0")).join(":") + "::/64";
}

// The visitor's address, as a keyed hash: rate limits never keep an IP
// address, and the key changes on every restart.
function addressHasher({ trustProxy = false, clientIp } = {}) {
  const salt = crypto.randomBytes(32);
  return function addressOf(req) {
    let ip;
    if (typeof clientIp === "function") ip = clientIp(req);
    else if (trustProxy) {
      // The proxy appends the address it saw: the last entry is the one we
      // can trust (an earlier one may be whatever the visitor sent).
      ip = String(req.headers["x-forwarded-for"] || "").split(",").pop().trim();
    }
    ip ||= req.socket?.remoteAddress || "unknown";
    return crypto.createHmac("sha256", salt).update(addressKey(ip)).digest("hex").slice(0, 20);
  };
}

module.exports = { json, readRaw, readJson, createLimiter, addressHasher, addressKey, JSON_HEADERS };
