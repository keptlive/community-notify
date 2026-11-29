// A worked example: community-calendar with member accounts and notifications
// from community-notify, in one Node process. docs/integration.md walks
// through it. Paths and names are placeholders.
//
// It uses the calendar's library entry point, createCalendar(), whose
// getAccount / isAdmin / notify options are the calendar's documented host
// contract. The calendar page itself (its web/calendar files) is served by
// the calendar's own server or by your web server, as before.
"use strict";
const http = require("node:http");
const { createNotify } = require("community-notify");
const { createCalendar } = require("/opt/community-calendar/server/calendar");

const BASE = "https://www.example.org";

const members = createNotify({
  dir: "/var/lib/riverton/members",
  baseUrl: BASE,
  siteName: "Riverton Community Calendar",
  admins: ["clerk@example.org"],
  prefix: "/public/notify/",
  // The key the calendar page reads: {"accountId": "<id>"} under it. It must
  // match the calendar's site config (signin.storage_key).
  storageKey: "calendar-account",
  trustProxy: true,
  mail: {
    mailgun: {
      apiKey: process.env.MAILGUN_API_KEY,
      domain: "mail.example.org",
      from: "Riverton Calendar <calendar@mail.example.org>",
    },
  },
});

// The three member functions plug in as they are: same names, same shapes.
const calendar = createCalendar({
  dir: "/var/lib/riverton/calendar",
  base: BASE,
  getAccount: members.getAccount,
  isAdmin: members.isAdmin,
  notify: members.notify,
});

const server = http.createServer(async (req, res) => {
  // The module's routes first (account page, sign-in, push, unsubscribe).
  if (await members.handle(req, res)) return;
  if (await calendar.handle(req, res)) return;
  res.writeHead(404);
  res.end("Not found");
});

server.listen(4873, "127.0.0.1", () => {
  members.start();
  calendar.start();
});
