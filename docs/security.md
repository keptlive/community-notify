# Security

## The account id is the credential

There are no passwords. An account is a random id: 24 random bytes, 32
characters. Whoever holds the id is that member. So:

- The browser keeps it in `localStorage` under `storageKey` and sends it
  only as `Authorization: Bearer <id>`. It is never in a cookie, so other
  websites cannot make a browser use it.
- It is never put in a URL, an email, a log line or the delivery log. Logs
  and the log of sends name an account by a 12-character reference
  (a hash).
- Email unsubscribe links use a separate random token, which can only
  unsubscribe.
- The server API looks accounts up by id only for callers with an API key.
- Embed routes (for other websites) never return it.
- A host application that shows or forwards account ids must treat them as
  secrets too. A leaked id can be cut off only by deleting the account
  (the member can do that on the account page) or by changing the id in the
  state file.

Ways to get an id:

- **The email link or code.** Both are single use, expire after 15 minutes,
  and are kept only as a hash (the link) or in memory (the code). Codes are
  compared in constant time. The link carries its token in the fragment
  (`#signin=...`), which a browser never sends to a server, a proxy log or
  another site's `Referer`.
- **The push subscription, for a device-only account.** A browser that
  holds the subscription of a device-only account can get that account back
  (for example after clearing its storage): the subscription is all there is
  to such an account. It must present the subscription's `auth` secret,
  which only that browser and this server know; the push service never sees
  it. Compared in constant time. An account **with an email** is never
  handed out this way: on a shared browser it would be the previous
  person's. That browser must sign in by email, or start over.
- **A new device-only account**, which has nothing in it yet.

The emailed link opens the account page, which first shows the address the
link is for; only a tap on its button uses the link. Mail security scanners
that open every link in an email therefore cannot use up, or use, a sign-in
link, and someone who forwards their own sign-in link to another person
cannot sign that person in unnoticed: the page names the forwarder's
address.

**Which accounts fold together.** A device-only account folds into an email
account only when the same browser both asked for the sign-in email and
finished it (by code on the page, or the link opened in that browser). A
link opened anywhere else signs that browser in and takes nothing of its
along. An account that has a verified email of its own never folds into
another one, because on a shared or borrowed browser that would mix two
people's accounts.

**Changing the address** completes only in the browser of the account that
asked, by link or code. So nobody can ask to put someone else's address
(an admin's, say) on their own account and have them confirm it with a
tap: the tap does nothing outside the asker's browser, and the asker never
sees the code. The confirmation email does not carry the asker's name.

**Who is a member.** The change-of-address request answers the same
whether or not the address has an account (that address gets a short note
instead). One place still tells: while new sign-ups are paused, a sign-in
for an unknown address says that no account uses it, because a silent
failure would leave members guessing. Keep sign-ups open if that matters.

## What is rate limited

All limits are per sliding window and kept in memory. An address is counted
as a keyed hash; the key changes on every restart.

| What | Limit |
|---|---|
| Sign-in emails asked for, per connection | 60 an hour |
| Sign-in or confirmation emails to one address | 5 an hour |
| Changes of address, per account | 5 an hour |
| Sign-in completions, per connection | 120 an hour |
| Wrong codes, per sign-in request | 5, then the request ends |
| Wrong codes, per address, from one connection | 10 a day |
| Wrong codes, per address, from all connections | 30 a day |
| Sign-in emails, the whole site | 300 an hour (`limits.signinEmailsPerHour`) |
| New accounts, the whole site | 300 an hour (`limits.newAccountsPerHour`) |
| Notification devices added, per connection | 120 an hour |
| New device-only accounts, per connection | 60 a day |
| Unknown account ids tried, per connection | 300 an hour |
| Test notifications, per account | 5 an hour |
| Unsubscribe pages, per connection | 300 an hour |
| Embed status checks, per connection | 300 an hour |
| Wrong API keys, per connection | 120 an hour |
| Server API calls, per key | 1200 a minute |

A connection is one IPv4 address, or one IPv6 /64 network (a home or a
phone usually gets a whole /64). The limit table keeps at most 100,000
entries, least recently used out first. The site-wide caps bound what a
flood from many addresses can cost: they protect the mail sender's
reputation and the size of the data file, at the price that such a flood
can pause sign-ups for an hour; the log says when a cap is reached.

The pending sign-in table is capped at 10,000 entries. Request bodies are
capped (16 KB for most routes, 64 KB for the server API's send).

**What cleans itself up.** A device whose push service answers 404 or 410
is removed at once, except in the first 2 minutes after it was added: a
push service can take some seconds to know a new subscription and says
"gone" until it does (see
[configuration.md](configuration.md#new-devices)). A new subscription that
never works is removed, with the empty account made for it, by the last
try of the first notification, a little over 2 minutes after it was added.
If the server restarts inside those 2 minutes that try is lost, and the
device stays until the next message to it. One that keeps failing otherwise (10 failures in a row
over at least 3 days) is removed too. A device-only account left with no
device and no host data is deleted after a day. The state file is written
at most once a second, however many requests arrive.

## What is checked

- **Push endpoints (no SSRF).** The server only ever sends to push services
  it knows: `fcm.googleapis.com`, `updates.push.services.mozilla.com`,
  `*.push.apple.com` and `*.notify.windows.com`, over HTTPS on the default
  port, with no user name in the URL. The browser's keys must be a real
  P-256 point and an `auth` secret of at least 16 bytes. Anything else is
  refused when it arrives, and checked again before every send. Endpoints
  are stored in one spelling, so a variant spelling of an endpoint can never
  pass for a different device.
- **Email headers.** `to` must be one plain address (no commas, quotes,
  spaces or angle brackets). Every header value, subject included, has its
  line breaks and other line separators (U+0085, U+2028, U+2029) removed.
  The sender's display name is quoted. Mailgun is called through its HTTP
  API with form fields, never raw message text. One-click unsubscribe
  (`List-Unsubscribe-Post`) is announced only for the module's own links.
- **Links in notifications.** Only `https://`, `http://` or a path on the
  site, with no spaces, control characters or backslashes (URL parsers drop
  tabs and read `\` as `/`, which could point a "path" at another site).
  `javascript:` and `data:` links are refused. The `?return=` link on the
  account page must be a plain path on the site: it is read the way a
  browser reads it, so `/x/..//other.example` (which a browser opens as
  another site) is refused, by the page and by the server before it goes
  into an email.
- **Cross-site requests.** Every POST body must be JSON with
  `Content-Type: application/json`, which an HTML form on another site
  cannot send. A browser request whose `Origin` is another site is refused.
  Embed routes accept only the origins on `embedOrigins`. The unsubscribe
  page is the exception (a plain form, and mail apps' one-click POSTs): it
  can only turn email or a topic off.
- **Paths.** Only paths under the prefix are answered, as sent: nothing is
  percent-decoded, so `%2F` or `//host/...` never reaches a route.
- **Pages.** The account page has a Content Security Policy that allows
  only the module's own scripts and styles (no inline script), cannot be
  framed, and puts member data on the page only as text.
- **Files.** Static files are served from a fixed list; no path from a
  request ever reaches the file system.
- **API keys** are 32 random bytes with a `cnk_` prefix. Only their SHA-256
  is stored. Every stored hash is compared in constant time.

## What is stored

In `dir/notify-state.json` (mode 0600, folder 0700):

- For each account: its id, name, verified email address, whether email is
  turned off, the delivery preference, chosen topics, devices (each push
  service endpoint, the browser's public key and its `auth` secret, a
  platform word such as `android`, and the date added), the unsubscribe token, any data the
  host application stored with `setData`, and created and updated times.
- The delivery log: for each send, its time, who sent it (`host`, `admin`
  or the API key's name), the target (a topic, or an account reference),
  the counts, and the title, text and link. **The text is erased after 30
  days**; the counts stay. At most 5000 entries.
- Counters of pushes and emails sent and failed.

In `dir/vapid.json`: the push key pair. In `dir/api-keys.json`: API key
names and hashes.

Not stored: IP addresses, user agents (only the platform word), email
addresses that were never verified, sign-in codes (memory only, 15
minutes), passwords (there are none).

A member can delete their account from the account page. That removes
everything above for them except the counters and log entries, which do
not name them.

## Things the host must do

- Serve it over HTTPS only.
- Keep the data folder private and backed up, the push key above all.
- Keep the Mailgun key out of files that go into version control.
- Set `trustProxy` only behind a proxy that sets `X-Forwarded-For`.
- Never turn on `development` in production.
- Run **one process per data folder**. Two processes on the same folder
  would overwrite each other's changes.
- The embed's one-line `sw.js` (`importScripts(...)`) runs the notification
  server's `sw.js` inside your site's service worker, with its powers over
  your site's pages (for example `skipWaiting` and `clients.claim`). Add it
  only for a notification server you run and trust.
