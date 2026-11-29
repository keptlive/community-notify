"use strict";
// What is posted to Mailgun. The network call is replaced; nothing leaves
// this machine.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const { createMailer } = require("../lib/mail");

// Stands in for https.request: records each call and answers `status`.
function fakeMailgun(t, status = 200) {
  const calls = [];
  const real = https.request;
  https.request = (options, onResponse) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      calls.push({ options, form: new URLSearchParams(body) });
      const res = new EventEmitter();
      res.statusCode = status;
      onResponse(res);
      res.emit("data", status === 200 ? '{"id":"<1@mail.example.org>","message":"Queued. Thank you."}' : '{"message":"Forbidden"}');
      res.emit("end");
    };
    return req;
  };
  t.after(() => (https.request = real));
  return calls;
}
const logs = () => {
  const lines = [];
  return { lines, log: (...a) => lines.push(a.join(" ")), error: (...a) => lines.push("ERROR " + a.join(" ")) };
};

test("Mailgun: the form that is posted", async (t) => {
  const calls = fakeMailgun(t);
  const log = logs();
  const mailer = createMailer(
    { mailgun: { apiKey: "key-for-this-test", domain: "mail.example.org" } },
    { siteName: 'Riverton, "Community"', baseUrl: "https://www.example.org", log },
  );
  assert.equal(mailer.kind, "mailgun");
  const ok = await mailer.send({
    to: "Ada@Example.org",
    subject: "Agenda posted\r\nBcc: someone@example.org",
    text: "The agenda is up.",
    html: "<p>The agenda is up.</p>",
    unsubscribe: "/public/notify/unsubscribe?u=abc",
    oneClick: true,
    replyTo: "clerk@example.org",
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  const { options, form } = calls[0];
  assert.equal(options.method, "POST");
  assert.equal(options.hostname, "api.mailgun.net");
  assert.equal(options.path, "/v3/mail.example.org/messages");
  assert.equal(options.auth, "api:key-for-this-test");
  assert.equal(form.get("to"), "ada@example.org");
  assert.equal(form.get("from"), '"Riverton, Community" <notify@mail.example.org>', "the name is quoted, its own quotes removed");
  assert.ok(!/[\r\n]/.test(form.get("subject")), "no line break reaches a header");
  assert.equal(form.get("text"), "The agenda is up.");
  assert.equal(form.get("html"), "<p>The agenda is up.</p>");
  assert.equal(form.get("h:Reply-To"), "clerk@example.org");
  assert.equal(form.get("h:List-Unsubscribe"), "<https://www.example.org/public/notify/unsubscribe?u=abc>");
  assert.equal(form.get("h:List-Unsubscribe-Post"), "List-Unsubscribe=One-Click");
  assert.equal(form.has("o:testmode"), false, "test mode is off unless asked for");
  assert.deepEqual(log.lines, []);
});

test("Mailgun: test mode is marked on every message and said at start", async (t) => {
  const calls = fakeMailgun(t);
  const log = logs();
  const mailer = createMailer(
    { mailgun: { apiKey: "key-for-this-test", domain: "mail.example.org", host: "api.eu.mailgun.net", testMode: true } },
    { siteName: "Riverton", baseUrl: "https://www.example.org", log },
  );
  assert.match(log.lines.join("\n"), /TEST MODE/);
  assert.equal(await mailer.send({ to: "ada@example.org", subject: "Hello", text: "Hello." }), true);
  assert.equal(calls[0].options.hostname, "api.eu.mailgun.net");
  assert.equal(calls[0].form.get("o:testmode"), "yes");
  // Only the value true turns it on: not text, not 1.
  for (const value of ["true", "yes", 1, "no"]) {
    const other = createMailer(
      { mailgun: { apiKey: "key-for-this-test", domain: "mail.example.org", testMode: value } },
      { siteName: "Riverton", baseUrl: "https://www.example.org", log: logs() },
    );
    await other.send({ to: "ada@example.org", subject: "Hello", text: "Hello." });
    assert.equal(calls.at(-1).form.has("o:testmode"), false, JSON.stringify(value));
  }
});

test("Mailgun: a refusal is false and logged, never thrown", async (t) => {
  fakeMailgun(t, 401);
  const log = logs();
  const mailer = createMailer(
    { mailgun: { apiKey: "wrong", domain: "mail.example.org" } },
    { siteName: "Riverton", baseUrl: "https://www.example.org", log },
  );
  assert.equal(await mailer.send({ to: "ada@example.org", subject: "Hello", text: "Hello." }), false);
  assert.match(log.lines.join("\n"), /Mailgun 401/);
  assert.ok(!log.lines.join("\n").includes("wrong"), "the key is never logged");
});
