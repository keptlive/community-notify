"use strict";
// Email: one send() for every way a site can send mail, and the plain HTML
// shell every message uses.
//
//   { mailgun: { apiKey, domain, from, host, testMode } }   Mailgun's HTTP API
//   { send: async ({ to, subject, text, html, unsubscribe, oneClick, replyTo, from }) => boolean }
//   { console: true }   print each email (local trials only; nothing is sent)
//   { outbox: file }    TESTS ONLY: append each email to a JSON-lines file
//   nothing             email is off
//
// send() resolves true only when the provider accepted the message. It never
// throws. Every header value is stripped of line breaks first, and `to` must
// be a single plain address, so no input can add a header or a recipient.
const fs = require("node:fs");
const https = require("node:https");
const { headerSafe, normalEmail, escHtml, safeLink } = require("./util");

function createMailer(config, { siteName, baseUrl, log = console }) {
  const c = config || {};
  const site = headerSafe(siteName, 80).replace(/["<>\\]/g, "");
  let kind = "off";
  if (c.outbox) kind = "outbox";
  else if (typeof c.send === "function") kind = "custom";
  else if (c.mailgun && c.mailgun.apiKey && c.mailgun.domain) kind = "mailgun";
  else if (c.console === true) kind = "console";
  const mg = c.mailgun || {};
  // The display name is quoted, so a comma or other punctuation in the site
  // name can never read as a second address.
  const from = headerSafe(c.from || mg.from || (mg.domain ? `"${site}" <notify@${mg.domain}>` : ""), 200);
  if (kind === "outbox") log.log(`community-notify: email TEST OUTBOX ${c.outbox}: nothing is sent`);
  if (kind === "console") log.log("community-notify: email is printed to the console, nothing is sent");
  // Mailgun's own test mode: it checks the key, the domain and the message,
  // answers as usual, and delivers nothing.
  const testMode = kind === "mailgun" && mg.testMode === true;
  if (testMode) log.log("community-notify: Mailgun TEST MODE: messages are accepted by Mailgun but not delivered");

  function mailgun(fields) {
    const form = new URLSearchParams(fields).toString();
    const host = /^api(\.eu)?\.mailgun\.net$/.test(mg.host || "") ? mg.host : "api.mailgun.net";
    return new Promise((resolve) => {
      const req = https.request(
        {
          method: "POST",
          hostname: host,
          path: `/v3/${encodeURIComponent(mg.domain)}/messages`,
          auth: `api:${mg.apiKey}`,
          timeout: 20000,
          headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(form) },
        },
        (res) => {
          let data = "";
          res.on("data", (d) => {
            if (data.length < 400) data += d;
          });
          res.on("end", () => {
            if (res.statusCode !== 200) log.error(`community-notify: Mailgun ${res.statusCode}: ${data.slice(0, 200)}`);
            resolve(res.statusCode === 200);
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (e) => {
        log.error("community-notify: Mailgun error:", e.message);
        resolve(false);
      });
      req.end(form);
    });
  }

  async function send(m) {
    const to = normalEmail(m.to);
    if (!to || kind === "off") return false;
    const msg = {
      to,
      from,
      subject: headerSafe(m.subject, 200) || site,
      text: String(m.text ?? ""),
      html: m.html ? String(m.html) : undefined,
      unsubscribe: m.unsubscribe ? safeLink(m.unsubscribe, baseUrl) || undefined : undefined,
      // RFC 8058 one-click: only for links that act on a POST with no other
      // step (this module's own unsubscribe links). A host's link may not.
      oneClick: m.oneClick === true && !!m.unsubscribe,
      replyTo: m.replyTo ? normalEmail(m.replyTo) || undefined : undefined,
    };
    try {
      if (kind === "outbox") {
        fs.appendFileSync(c.outbox, JSON.stringify(msg) + "\n", { mode: 0o600 });
        return true;
      }
      if (kind === "console") {
        log.log(`\n--- email to ${msg.to}: ${msg.subject}\n${msg.text}\n---\n`);
        return true;
      }
      if (kind === "custom") return (await c.send(msg)) === true;
      const fields = { from: msg.from, to: msg.to, subject: msg.subject, text: msg.text };
      if (msg.html) fields.html = msg.html;
      if (msg.replyTo) fields["h:Reply-To"] = msg.replyTo;
      if (msg.unsubscribe) {
        // Mail apps show an Unsubscribe button; with RFC 8058 one-click it
        // works without opening the page. It helps deliverability.
        fields["h:List-Unsubscribe"] = `<${msg.unsubscribe}>`;
        if (msg.oneClick) fields["h:List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
      }
      if (testMode) fields["o:testmode"] = "yes";
      return await mailgun(fields);
    } catch (e) {
      log.error("community-notify: email failed:", e.message);
      return false;
    }
  }

  return { send, enabled: kind !== "off", kind };
}

// --- The HTML every email uses: one centred card, inline styles only, system
// fonts, and always a plain-text twin. ---
const FONT = "-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif";

function button(label, url) {
  return `<a href="${escHtml(url)}" style="display:inline-block;margin:4px 6px 4px 0;padding:11px 20px;border-radius:9px;font-weight:600;font-size:14px;text-decoration:none;font-family:${FONT};background:#2f5d8a;color:#ffffff;">${escHtml(label)}</a>`;
}

function paragraphs(text) {
  return String(text || "")
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#333;">${escHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

const small = (html) => `<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#777;">${html}</p>`;

// heading and the footer links are escaped here; bodyHtml is trusted HTML
// built by this module.
function shell({ siteName, baseUrl, heading, bodyHtml, footerLinks = [] }) {
  const footer = footerLinks
    .map(([label, url]) => `<a href="${escHtml(url)}" style="color:#777;">${escHtml(label)}</a>`)
    .join(" &middot; ");
  return `<!doctype html><html><body style="margin:0;padding:0;background-color:#f3f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f4f6;padding:28px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="padding:0 8px 14px;font-family:${FONT};font-size:17px;font-weight:600;color:#1f2937;">${escHtml(siteName)}</td></tr>
<tr><td style="background:#ffffff;border-radius:14px;padding:24px 26px;font-family:${FONT};color:#111827;">
${heading ? `<h1 style="margin:0 0 12px;font-size:19px;line-height:1.35;font-weight:700;">${escHtml(heading)}</h1>` : ""}
${bodyHtml}
</td></tr>
<tr><td style="padding:16px 8px;font-family:${FONT};font-size:12px;line-height:1.7;color:#777;">
${footer ? footer + "<br>" : ""}<a href="${escHtml(baseUrl)}" style="color:#2f5d8a;text-decoration:none;">${escHtml(String(baseUrl).replace(/^https?:\/\//, ""))}</a>
</td></tr>
</table></td></tr></table></body></html>`;
}

module.exports = { createMailer, shell, button, paragraphs, small };
