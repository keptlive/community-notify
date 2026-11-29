"use strict";
// Import members from a Community Forum hub's state file into a
// community-notify data folder. The hub keeps its members under
// `webAccounts` (account id -> account); see docs/integration.md for the
// steps around it (stop the hub, copy vapid.json, switch the code).
//
// What moves:
//   account id          kept, so every browser stays signed in
//   name                as is
//   email               only when verified; an unverified address is dropped
//   devices             push subscriptions that are still well formed
//   subs (topics)       topic "<prefix><conversation id>" each
//   allTopics           topic "<prefix>all"
//   xid, closedFollows  kept for the hub in data.forum
// What does not: WhatsApp numbers (not supported here), pending sign-ups,
// the hub's own settings, topics and votes.
const { validSubscription, normalEndpoint } = require("./push");
const { normalEmail, validToken, validTopicId, cleanText } = require("./util");
const { deviceIdOf } = require("./accounts");

function fromForumState(hub, { topicPrefix = "forum-" } = {}) {
  const src = (hub && hub.webAccounts) || {};
  const report = {
    accounts: 0,
    withEmail: 0,
    devices: 0,
    devicesDropped: 0,
    unverifiedEmailsDropped: 0,
    whatsappDropped: 0,
    duplicateEmails: 0,
    skipped: 0,
  };
  const seenEmail = new Map();
  // Older accounts first: if two ever share a verified address, the older keeps it.
  const entries = Object.entries(src).sort((a, b) => String(a[1]?.created || "").localeCompare(String(b[1]?.created || "")));
  const out = [];
  for (const [id, a] of entries) {
    if (!validToken(id) || !a || typeof a !== "object") {
      report.skipped++;
      continue;
    }
    const acct = {
      name: cleanText(a.name, 60, true),
      email: null,
      emailVerified: false,
      prefer: "auto",
      topics: [],
      devices: [],
      data: {},
      created: Date.parse(a.created) || Date.now(),
    };
    const email = a.email ? normalEmail(a.email) : null;
    if (email && a.emailVerified) {
      if (seenEmail.has(email)) report.duplicateEmails++;
      else {
        seenEmail.set(email, id);
        acct.email = email;
        acct.emailVerified = true;
        report.withEmail++;
      }
    } else if (a.email) report.unverifiedEmailsDropped++;
    if (a.whatsapp) report.whatsappDropped++;
    for (const d of Array.isArray(a.devices) ? a.devices : []) {
      const endpoint = d && normalEndpoint(d.endpoint);
      if (endpoint && validSubscription({ endpoint, keys: { p256dh: d.p256dh, auth: d.auth } })) {
        acct.devices.push({
          id: deviceIdOf(endpoint),
          endpoint,
          p256dh: d.p256dh,
          auth: d.auth,
          platform: typeof d.platform === "string" ? d.platform.slice(0, 20) : "other",
          created: Date.parse(d.created) || Date.now(),
        });
        report.devices++;
      } else report.devicesDropped++;
    }
    const topics = new Set();
    for (const z of Array.isArray(a.subs) ? a.subs : []) {
      const t = topicPrefix + String(z);
      if (validTopicId(t)) topics.add(t);
    }
    if (a.allTopics) topics.add(topicPrefix + "all");
    acct.topics = [...topics];
    const forum = {};
    if (typeof a.xid === "string") forum.xid = a.xid;
    if (Array.isArray(a.closedFollows) && a.closedFollows.length) forum.closedFollows = a.closedFollows.map(String).slice(0, 500);
    if (a.allTopics) forum.allTopics = true;
    if (Object.keys(forum).length) acct.data.forum = forum;
    // An account with no way to reach it and nothing to keep is left behind.
    if (!acct.emailVerified && !acct.devices.length && !acct.topics.length && !acct.data.forum) {
      report.skipped++;
      continue;
    }
    out.push([id, acct]);
    report.accounts++;
  }
  return { accounts: out, report };
}

module.exports = { fromForumState };
