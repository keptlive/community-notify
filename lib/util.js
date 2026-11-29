"use strict";
// Small helpers shared by every part of the module.
const crypto = require("node:crypto");

// A random id. 24 bytes = 32 characters of base64url, 192 bits: an account id
// is also the member's credential, so it must be unguessable.
const randomId = (bytes = 24) => crypto.randomBytes(bytes).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

// The shape of an account id, from this module or imported from a forum hub
// (16 bytes = 22 characters there). Anything else is never looked up.
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const validToken = (t) => typeof t === "string" && TOKEN_RE.test(t);

// A short, stable reference to an account for logs and the delivery log. It
// does not reveal the account id, which is the credential.
const ref = (token) => sha256("account:" + token).slice(0, 12);

// Equal strings in constant time (for codes, secrets and key hashes).
function safeEqual(a, b) {
  const x = Buffer.from(String(a)),
    y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Plain text from user input: no control characters, trimmed, at most `max`
// characters. singleLine also folds every run of whitespace into one space.
function cleanText(s, max, singleLine = false) {
  let out = String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  if (singleLine) out = out.replace(/\s+/g, " ");
  return out.trim().slice(0, max).trim();
}

// One header-safe line: no CR, LF, other control characters or Unicode line
// separators (U+0085, U+2028, U+2029).
const headerSafe = (s, max = 300) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, max);

// A deliberately plain address check. It refuses commas, quotes, spaces and
// angle brackets, so an "address" can never smuggle in a second recipient or
// a header. Lower-cased by the caller.
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$/;
function normalEmail(s) {
  const e = cleanText(s, 1000, true).toLowerCase();
  // Too long is refused, never cut short into some other address.
  return e.length <= 254 && EMAIL_RE.test(e) && !e.includes("..") ? e : null;
}

// A link that may go into a notification or an email: an absolute http(s)
// URL, or a path on the site ("/calendar?x=1"), made absolute with baseUrl.
// Anything else (javascript:, data:, //host) is refused with null. So is any
// link with spaces, control characters or a backslash in it: URL parsers
// drop tabs and newlines and read "\\" as "/", so "/\t/host" would name
// another site.
function safeLink(v, baseUrl) {
  const s = String(v ?? "").trim();
  if (!s || s.length > 1024 || /[\u0000-\u0020\u007f-\u009f\u2028\u2029\\]/.test(s)) return null;
  if (s.startsWith("/") && !s.startsWith("//")) {
    try {
      const u = new URL(s, baseUrl);
      return u.origin === new URL(baseUrl).origin && u.href.length <= 2048 ? u.href : null;
    } catch {
      return null;
    }
  }
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.href.length <= 2048 ? u.href : null;
  } catch {
    return null;
  }
}

// A path on this site for the account page's "Back to <site>" link, like
// "/calendar?day=2" (the page a member came from). Printable ASCII only,
// one leading slash, no backslash. Then it is read the way a browser reads
// it, and what comes back is the path a browser would open: dot segments
// are resolved first, so "/x/..//host" (which opens "//host", another
// site) is refused. Anything that is not a plain path on this site is null.
function safeReturn(v) {
  if (typeof v !== "string" || v.length > 300) return null;
  if (!/^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(v)) return null;
  let u;
  try {
    u = new URL(v, "http://site.invalid");
  } catch {
    return null;
  }
  if (u.origin !== "http://site.invalid" || /^\/[/\\]/.test(u.pathname)) return null;
  return u.pathname + u.search + u.hash;
}

// encodeURIComponent, and also the five characters it leaves alone: some
// mail apps end a link in plain text at "'" or ")".
const encodeParam = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

const escHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// JSON that is safe inside an HTML <script type="application/json"> block.
const jsonForHtml = (v) =>
  JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

// An error with an HTTP status and a sentence a member can act on.
function fail(status, message, extra) {
  return Object.assign(new Error(message), { status, expose: true }, extra);
}

const TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const validTopicId = (t) => typeof t === "string" && TOPIC_RE.test(t);

module.exports = {
  randomId,
  sha256,
  validToken,
  ref,
  safeEqual,
  cleanText,
  headerSafe,
  normalEmail,
  safeLink,
  safeReturn,
  encodeParam,
  escHtml,
  jsonForHtml,
  fail,
  validTopicId,
};
