"use strict";
// Import members from a Community Forum hub's state file into a
// community-notify data folder. The hub keeps its members under
// `webAccounts` (account id -> account); see docs/integration.md for the
// steps around it (stop the hub, copy vapid.json, switch the code).
//
// What moves:
//   account id          kept, so every browser stays signed in
//   name                as is
//   email               when verified; an address never confirmed is kept for
//                       the hub as data.forum.unverifiedEmail, never used here
//   devices             push subscriptions that are still well formed
//   removedDevices      so a device an admin removed stays removed
//   subs (topics)       topic "<prefix><conversation id>" each
//   allTopics           topic "<prefix>all"
//   everything else     (xid, closedFollows, a WhatsApp number, ...) kept for
//                       the hub, as it was, in data.forum
// What does not: pending sign-ups, the hub's own settings, topics and votes.
//
// fromForumState changes nothing. Its report counts what was found and what
// could not be carried over; report.problems is 0 when nothing was lost.
const { validSubscription, normalEndpoint } = require("./push");
const { normalEmail, validToken, validTopicId } = require("./util");
const { deviceIdOf } = require("./accounts");

// Fields with a place of their own in the new record. "channel" and "contact"
// only repeat the email address, the WhatsApp number or "push".
const MAPPED = new Set(["name", "email", "emailVerified", "devices", "removedDevices", "subs", "allTopics", "created", "channel", "contact"]);

// now: the date given to an account or device that has none.
// keepEmpty: also keep accounts nothing can reach (someone may still be
// signed in to one).
function fromForumState(hub, { topicPrefix = "forum-", now = Date.now(), keepEmpty = false } = {}) {
  const src = (hub && hub.webAccounts) || {};
  const report = {
    accounts: 0,
    withEmail: 0,
    devices: 0,
    devicesDropped: 0,
    removedDevices: 0,
    follows: 0,
    followsDropped: 0,
    allTopics: 0,
    closedFollows: 0,
    unverifiedEmails: 0,
    whatsapp: 0,
    duplicateEmails: 0,
    badIds: 0,
    skipped: 0,
    problems: 0,
  };
  const seenEmail = new Map();
  const seenDevice = new Set();
  // Older accounts first: if two ever share a verified address, the older keeps it.
  const entries = Object.entries(src).sort((a, b) => String(a[1]?.created || "").localeCompare(String(b[1]?.created || "")));
  const out = [];
  for (const [id, a] of entries) {
    if (!validToken(id) || !a || typeof a !== "object") {
      report.badIds++;
      continue;
    }
    // Before contacts were confirmed one by one, a hub kept one channel and
    // one contact per account.
    const legacy = a.email === undefined && a.emailVerified === undefined;
    const rawEmail = legacy ? (a.channel === "email" ? a.contact : null) : a.email;
    const emailVerified = legacy ? !!rawEmail && a.verified !== false : a.emailVerified;
    const acct = {
      name: typeof a.name === "string" ? a.name : "",
      email: null,
      emailVerified: false,
      prefer: "auto",
      topics: [],
      devices: [],
      removedDevices: Array.isArray(a.removedDevices) ? a.removedDevices.map(String) : [],
      data: {},
      created: Date.parse(a.created) || now,
    };
    const forum = {};
    for (const [k, v] of Object.entries(a)) if (!MAPPED.has(k) && k !== "__proto__") forum[k] = v;
    if (legacy && a.channel === "whatsapp" && a.contact) {
      forum.whatsapp = a.contact;
      forum.whatsappVerified = a.verified !== false;
    }
    const email = rawEmail ? normalEmail(rawEmail) : null;
    if (email && emailVerified && !seenEmail.has(email)) {
      seenEmail.set(email, id);
      acct.email = email;
      acct.emailVerified = true;
      report.withEmail++;
    } else if (rawEmail) {
      forum.unverifiedEmail = String(rawEmail);
      if (emailVerified) report.duplicateEmails++; // or not a usable address
      else report.unverifiedEmails++;
    }
    if (forum.whatsapp) report.whatsapp++;
    const seen = new Set();
    for (const d of Array.isArray(a.devices) ? a.devices : []) {
      const endpoint = d && normalEndpoint(d.endpoint);
      if (endpoint && !seenDevice.has(endpoint) && validSubscription({ endpoint, keys: { p256dh: d.p256dh, auth: d.auth } })) {
        seenDevice.add(endpoint);
        acct.devices.push({
          id: deviceIdOf(endpoint),
          endpoint,
          p256dh: d.p256dh,
          auth: d.auth,
          platform: typeof d.platform === "string" ? d.platform.slice(0, 20) : "other",
          created: Date.parse(d.created) || now,
        });
        report.devices++;
      } else report.devicesDropped++;
    }
    for (const z of Array.isArray(a.subs) ? a.subs : []) {
      const t = topicPrefix + String(z);
      if (seen.has(t)) continue; // the same follow twice
      seen.add(t);
      if (validTopicId(t) && String(z) !== "all") {
        acct.topics.push(t);
        report.follows++;
      } else report.followsDropped++;
    }
    if (a.allTopics) {
      acct.topics.push(topicPrefix + "all");
      report.allTopics++;
    }
    report.removedDevices += acct.removedDevices.length;
    if (Array.isArray(a.closedFollows)) report.closedFollows += a.closedFollows.length;
    // An account with no way to reach it and nothing to keep is left behind.
    const keeps = Object.keys(forum).some((k) => k !== "verified" && forum[k] != null && forum[k] !== false && !(Array.isArray(forum[k]) && !forum[k].length));
    if (!keepEmpty && !acct.emailVerified && !acct.devices.length && !acct.topics.length && !keeps) {
      report.skipped++;
      continue;
    }
    acct.data.forum = forum;
    out.push([id, acct]);
    report.accounts++;
  }
  report.problems = report.devicesDropped + report.followsDropped + report.duplicateEmails + report.badIds;
  return { accounts: out, report };
}

module.exports = { fromForumState };
