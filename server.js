#!/usr/bin/env node
"use strict";
// The standalone server: the account page, the API and the scheduled sends
// in one process. Put a TLS proxy (nginx, Caddy) in front of it; see
// docs/deployment.md.
//
//   node server.js --config /etc/community-notify/config.json
//   node server.js --dev          local trial: http://localhost:4880, emails
//                                 printed to the console, data in ./data
//
// Settings come from the config file (examples/config.example.json); these
// environment variables override it:
//   COMMUNITY_NOTIFY_CONFIG   config file path (instead of --config)
//   PORT, HOST                where to listen (default 127.0.0.1:4880)
//   NOTIFY_DIR                private data folder
//   NOTIFY_BASE_URL           public origin, like https://notify.example.org
//   MAILGUN_API_KEY, MAILGUN_DOMAIN, MAIL_FROM, MAILGUN_HOST
//   MAILGUN_TEST_MODE=1       Mailgun checks each message but delivers nothing
//   NOTIFY_ADMINS             admin addresses, comma-separated
//   NOTIFY_TRUST_PROXY=1      take the visitor's address from X-Forwarded-For
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createNotify } = require("./index");

function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const dev = argv.includes("--dev");
  const i = argv.indexOf("--config");
  const file = i >= 0 ? argv[i + 1] : env.COMMUNITY_NOTIFY_CONFIG;
  let config = {};
  if (file) {
    try {
      config = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`Could not read the config file ${file}: ${e.message}`);
    }
  }
  const port = Number(env.PORT || config.port || 4880);
  const host = env.HOST || config.host || "127.0.0.1";
  const o = { ...config };
  delete o.port;
  delete o.host;
  o.dir = env.NOTIFY_DIR || o.dir || (dev ? path.join(__dirname, "data") : null);
  o.baseUrl = env.NOTIFY_BASE_URL || o.baseUrl || (dev ? `http://localhost:${port}` : null);
  if (env.NOTIFY_ADMINS) o.admins = env.NOTIFY_ADMINS.split(",").map((s) => s.trim()).filter(Boolean);
  if (env.NOTIFY_TRUST_PROXY === "1") o.trustProxy = true;
  if (env.MAILGUN_API_KEY || env.MAILGUN_DOMAIN) {
    o.mail = {
      mailgun: {
        apiKey: env.MAILGUN_API_KEY || o.mail?.mailgun?.apiKey,
        domain: env.MAILGUN_DOMAIN || o.mail?.mailgun?.domain,
        from: env.MAIL_FROM || o.mail?.mailgun?.from,
        host: env.MAILGUN_HOST || o.mail?.mailgun?.host,
        testMode: o.mail?.mailgun?.testMode === true,
      },
    };
  }
  // Whichever place the key came from, the file or the environment.
  if (env.MAILGUN_TEST_MODE === "1" && o.mail?.mailgun) o.mail = { ...o.mail, mailgun: { ...o.mail.mailgun, testMode: true } };
  if (dev) {
    o.development = true;
    if (!o.mail) o.mail = { console: true };
  }
  if (!o.dir) throw new Error("Set the data folder: dir in the config file, or NOTIFY_DIR.");
  if (!o.baseUrl) throw new Error("Set the public address: baseUrl in the config file, or NOTIFY_BASE_URL.");
  return { options: o, port, host, dev };
}

function createServer(options) {
  const members = createNotify(options);
  const server = http.createServer(async (req, res) => {
    try {
      if (await members.handle(req, res)) return;
      const p = (req.url || "/").split("?")[0];
      if (p === "/" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(302, { Location: members.prefix });
        return res.end();
      }
      // Browsers ask for this on their own; no icon is not an error.
      if (p === "/favicon.ico") {
        res.writeHead(204, { "Cache-Control": "max-age=86400" });
        return res.end();
      }
      if (p === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
      res.end("Not found");
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Server error");
    }
  });
  server.headersTimeout = 20000;
  server.requestTimeout = 30000;
  return { server, members };
}

if (require.main === module) {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const { server, members } = createServer(cfg.options);
  server.listen(cfg.port, cfg.host, () => {
    members.start();
    const where = `http://${cfg.host === "0.0.0.0" ? "localhost" : cfg.host}:${cfg.port}`;
    console.log(`community-notify: listening on ${where}${members.prefix}`);
    console.log(`community-notify: data folder ${members.dir}`);
    if (cfg.dev) console.log("community-notify: development mode; sign-in emails are printed here");
  });
  const quit = () => {
    members.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}

module.exports = { createServer, loadConfig };
