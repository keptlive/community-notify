# API

Every route lives under the prefix, `/public/notify/` unless you set
another. Paths below are relative to it: `api/signin` means
`/public/notify/api/signin`.

## Conventions

- Requests and responses are JSON. A POST with a body must send
  `Content-Type: application/json`, or it gets `415`. (A form on another
  website can never send that, which stops cross-site requests.) The one
  exception is the unsubscribe page (below): its button is a plain form, and
  mail apps send RFC 8058 one-click POSTs, so it takes any body and no
  `Origin` check. It can only ever turn email or a topic off.
- Errors are `{ "error": "A sentence that says what went wrong." }` with a
  fitting status: `400` bad input, `401` not signed in or unknown account,
  `403` not allowed, `404` not found, `405` wrong method, `409` conflict,
  `410` expired or used, `413` too large, `415` not JSON, `429` too many
  tries, `502` the email provider refused, `503` email is not set up, or a
  site-wide hourly cap was reached (`limits` in the configuration).
- An unknown route is `404` before any sign-in check.
- **Member routes** take the member's account id as
  `Authorization: Bearer <account id>`. The account page and `client.js`
  send it for you.
- **Server routes** (`api/v1/...`) take an API key as
  `Authorization: Bearer cnk_...`.
- POSTs from a browser must come from the site itself: a request whose
  `Origin` header names another site gets `403` (except the embed routes,
  for sites on `embedOrigins`).
- Times are ISO 8601 strings.

### The account object

Member routes answer with the member's account:

```json
{
  "accountId": "Rz3...32 characters",
  "name": "Ada",
  "emailVerified": true,
  "email": "ada@example.org",
  "emailOff": false,
  "prefer": "auto",
  "topics": ["agendas", "news"],
  "devices": [{ "id": "k3J9...", "platform": "android", "created": "2026-11-29T10:00:00.000Z" }],
  "admin": false,
  "created": "2026-11-29T09:58:00.000Z"
}
```

- `email` is there only once it is verified.
- `prefer` is `auto` (push when a device takes it, email otherwise), `push`,
  `email` or `both`.
- `emailOff` is `true` after the member used "stop all email".
- `devices` never include push endpoints or keys. Which one is this
  browser's is known to the browser: `client.js` keeps its device id
  (`CommunityNotify.deviceId()`).

## Pages and files (GET)

| Path | What |
|---|---|
| `` (the prefix itself) | The account page. `#signin=<token>` and `#confirm=<token>` (the links in emails; the token is in the fragment, which a browser never sends to a server) show the address the link is for and a "Sign in" / "Confirm" button; `?topic=<id>` preselects a topic for "Turn on notifications"; `?return=/path` adds a link back (same site only). |
| `client.js` | The browser client (`window.CommunityNotify`). |
| `account.js`, `account.css` | The account page's script and styles. |
| `sw.js` | The service worker. Sent with `Service-Worker-Allowed: /`. |
| `embed.js` | The button for other websites. |
| `manifest.webmanifest` | A web app manifest (for the iPhone Home Screen), unless `manifest` is set otherwise. |
| `unsubscribe?u=...` | Unsubscribe pages, below. |

## Sign in, sign up and change of address

### POST `api/signin`

Sends a sign-in email: a link and a 6-digit code. An address with no
account yet gets one when the link or code is used.

```json
{ "email": "ada@example.org", "name": "Ada", "return": "/calendar" }
```

`name` is used only when a new account is made.

`return` is optional: a path on the same site (it starts with one `/`),
the page the member came from. The emailed link carries it as `?return=`,
so the account page offers "Back to ..." after the link is opened in a new
tab or on another device. It is read the way a browser reads it (`/a/../b`
becomes `/b`); anything that is not then a plain path on the site, such as
`//other.example` or `/x/..//other.example`, is left out. The account page
sends its own `?return=` here.

Send the browser's current account as `Authorization` too, if it has one.
When that is a device-only account (no verified email), it is noted with
the request, and it folds into the account signing in if, and only if, the
same browser finishes the sign-in (below).

To **change the address** of the signed-in account, add `"change": true`
and the member's `Authorization` header. The email then asks the new
address to confirm; nothing changes until it does, and only in the browser
that asked. If the address already has its own account, the answer looks
the same (so the page never tells who is a member); the address gets a
short note that nothing changed, and no code will work.

Response `200`:

```json
{ "ok": true, "id": "request id", "email": "ada@example.org" }
```

Errors: `400` not a valid address; `401` (`change`) not signed in; `403`
new sign-ups are paused and no account uses the address; `409` (`change`)
the address is already this account's; `429` too many tries from this
connection (60 an hour) or too many emails to this address (5 an hour), or
(`change`) 5 changes an hour; `502` the email could not be sent; `503`
email is not set up on this site, or the site-wide cap on sign-in emails
(`limits.signinEmailsPerHour`, default 300 an hour) was reached.

### POST `api/signin-complete`

Finishes a sign-in, a sign-up or a change of address. Send either the token
from the emailed link with its kind (the name in the link's fragment), or
the request id and the code:

```json
{ "token": "from the link", "kind": "signin" }
{ "token": "from the link", "kind": "confirm" }
{ "id": "request id", "code": "123456" }
```

A link is one kind: a `signin` token sent as `confirm` (or the other way
round, or with no `kind`) is `410`. Add `"peek": true` to a link request to
learn which address it is for without using it up:
`{ "kind": "signin", "email": "ada@example.org" }`. The account page shows
that address before the member taps.

Send the browser's current account as `Authorization` too, if it has one.

- **A sign-in** signs this browser in. If this browser asked for the email
  (`api/signin` with the same device-only account), that device-only
  account folds into the account signing in: its devices, topics and data
  come along, and it is deleted. A link opened anywhere else never takes
  that browser's own account along.
- **A change of address** completes only in the browser of the account
  that asked (same `Authorization`), by link or by code. Anywhere else it is
  `409`, and the link stays usable for 15 minutes.

Response `200` for a sign-in: the account object plus

```json
{ "signedIn": true, "isNew": false, "folded": false }
```

For a change of address: the account object plus `"confirmed": true`.

Errors: `400` wrong code (the request survives); `409` a change finished
outside the asking browser, or the new address has its own account now;
`410` the link or request expired (15 minutes) or was used, the kind does
not match, or the account changed since; `429` five wrong codes for this
request, ten wrong codes for this address today from this connection,
thirty from all connections together, or 120 tries an hour from this
connection; `503` the site-wide cap on new accounts was reached.

## The member's account

### GET `api/account`

The account object. `401` if the id is unknown.

### POST `api/account`

Change any of these:

```json
{ "name": "Ada L.", "prefer": "both", "emailOn": true, "removeEmail": true }
```

`emailOn: true` turns email back on after "stop all email"; `false` turns it
off. `removeEmail` drops the address (only when the account has a device,
so the member can still get back in). Every field is checked first: a `400`
changes nothing. Response: the account object.

### POST `api/topics`

```json
{ "topics": ["news", "agendas"] }
```

Replaces the member's choice among the site's topics. Topics the host
application added for its own use stay. `400` for a topic the site does not
have. Response: the account object.

### POST `api/push`

Turns on notifications for this browser.

```json
{
  "subscription": { "endpoint": "https://fcm.googleapis.com/fcm/send/...", "keys": { "p256dh": "...", "auth": "..." } },
  "topics": ["news"],
  "name": "",
  "refresh": false
}
```

- With `Authorization`: the device joins that account.
- Without: a new **device-only** account; or, when a device-only account
  already has this subscription (the browser proves it holds it with the
  same `auth` secret), that account: a browser that lost its storage gets it
  back. An account **with an email** is never handed out this way (on a
  shared browser it would be someone else's): `409` with `"held": true`.
  `client.js` then drops the old subscription and starts this browser over.
- A subscription on another account moves only with the same `auth`
  secret: `403` otherwise.
- The endpoint is stored in one spelling (the URL parser's: lower-case
  host, no default port); one with a fragment is refused.
- `refresh: true` is the page's quiet re-send on load. For a device removed
  from the account's list it answers `410` instead of adding it back.
- The first time, a "Notifications are on" push goes to the device.

Response: the account object plus `"deviceId"` and `"created"` (a new
account). Errors: `400` not a subscription from a known push service (only
Google, Apple, Mozilla and Microsoft push hosts), or an unknown topic; `403`
sign-ups paused, or the subscription is another browser's; `409` held (above);
`429` 120 an hour from one connection, or 60 new accounts a day from one
connection; `503` the site-wide cap on new accounts
(`limits.newAccountsPerHour`, default 300 an hour) was reached.

A connection is one IPv4 address, or one IPv6 /64 network.

### POST `api/push-remove`

```json
{ "endpoint": "this browser's endpoint" }
{ "deviceId": "an id from the devices list" }
```

Response: the account object plus `"removed": true|false`.

### POST `api/test`

Sends "Test from <site>" by the member's preference. Body `{}`. Response:
a delivery report (below). `409` when nothing could be sent (with the
report); `429` after 5 an hour.

### POST `api/delete`

```json
{ "confirm": true }
```

Deletes the account, its devices and its choices. Response
`{ "ok": true, "deleted": true }`.

### GET `api/config`

Public settings for scripts:

```json
{
  "siteName": "Riverton Community",
  "baseUrl": "https://www.example.org",
  "prefix": "/public/notify/",
  "storageKey": "riverton-account",
  "publicKey": "VAPID public key, base64url",
  "serviceWorker": { "url": "/public/notify/sw.js", "scope": "/public/notify/" },
  "email": true,
  "push": true,
  "signups": true,
  "topics": [{ "id": "news", "name": "Town news", "description": "" }],
  "icon": null
}
```

Sites on `embedOrigins` may read it cross-origin.

## Admin routes

For a member whose verified address is on the `admins` list. Others get
`403`.

### GET `api/admin/overview`

```json
{
  "accounts": 120, "withEmail": 95, "emailOff": 3, "devices": 61,
  "topics": [{ "id": "news", "name": "Town news", "followers": 80 }],
  "counters": { "push_ok": 900, "push_gone": 12, "push_failed": 1, "email_ok": 400, "email_failed": 2 },
  "recent": [{ "id": "m_...", "status": "sent", "source": "admin", "target": { "topic": "news" }, "title": "...", "at": "...", "stats": {} }]
}
```

### POST `api/admin/send`

Sends to everyone following one of the site's topics. Same fields as
`api/v1/send` with `topic` (and `window` with `idempotency_key`). Answered
`202` as soon as the send is logged, with the message (status `sending`);
it runs in the background and `api/admin/overview` shows how it went. A
duplicate inside the window is `200` with `"duplicate": true`.

## Unsubscribe

Every notification email links to
`unsubscribe?u=<unsubscribe token>&t=<topic>` (stop one topic) and
`unsubscribe?u=<unsubscribe token>` (stop all email). The token is not the
account id.

- **GET** shows a page with an Unsubscribe button. Opening the link changes
  nothing, so mail scanners that open every link cannot unsubscribe anyone.
- **POST** (the button, or a mail app's RFC 8058 one-click POST with
  `List-Unsubscribe=One-Click`) does it and shows a confirmation page.
- An unknown token gets a `404` page.

Stopping one topic removes the topic from the account (push and email).
Stopping all email sets `emailOff`. Push notifications are not affected:
the member turns those off on the account page, or in the browser.

## Embed routes (other websites)

For pages on a site listed in `embedOrigins`. They answer CORS preflights
for those origins only. The proof that a browser owns a device is the
subscription's `auth` secret, which only that browser and this server know.
These routes never return the account id.

### POST `api/embed/subscribe`

```json
{ "subscription": { "endpoint": "...", "keys": { "p256dh": "...", "auth": "..." } }, "topics": ["breaking"], "refresh": false }
```

Adds the topics to the account that holds this subscription, or to a new
device-only account with only those topics (none of the site's default
topics, so turning the widget off leaves nothing behind). Response
`{ "ok": true, "deviceId": "...", "topics": ["breaking"] }`.

### POST `api/embed/status`

```json
{ "endpoint": "...", "auth": "..." }
```

Response `{ "subscribed": true, "topics": ["breaking"] }`.

### POST `api/embed/unsubscribe`

```json
{ "endpoint": "...", "auth": "...", "topics": ["breaking"] }
```

Removes those topics. With no `topics`, or none left, the device is
removed; a device-only account with no devices left is deleted. Response
`{ "ok": true, "subscribed": false, "topics": [] }`. Without a valid proof
nothing changes and the answer is `subscribed: false`.

## Server API (API keys)

For a site in another process. Make a key with
`community-notify keys add <name>`. Each key may make 1200 requests a
minute.

### GET `api/v1/topics`

```json
{ "topics": [{ "id": "breaking", "name": "Breaking news", "description": "...", "followers": 412 }] }
```

### POST `api/v1/send`

Send to exactly one of `topic`, `account` (an account id) or `email` (a
member's verified address).

```json
{
  "topic": "breaking",
  "title": "Bridge closed",
  "body": "Main Street bridge is closed until 6 pm.",
  "url": "https://news.example.org/articles/bridge",
  "tag": "bridge",
  "channels": "auto",
  "at": "2026-12-01T18:00:00-05:00",
  "idempotency_key": "bridge-closed-1",
  "window": 86400
}
```

- `title` up to 120 characters, `body` up to 2000 (push shows the first
  600). At least one of them.
- `url`: `https://...`, `http://...`, or a path on the site (`/events/4`).
- `tag`: a newer notification with the same tag replaces the older one on
  the lock screen.
- `channels`: `"auto"` (each member's preference) or a list such as
  `["push"]`, `["email"]`, `["push", "email"]`.
- `at`: send later. It needs a time zone (`Z` or `-05:00`), must not be in
  the past, and at most a year ahead. Scheduled sends go out within about
  15 seconds of their time while the server runs.
- `idempotency_key` with `window` (seconds, default one day, at most 30
  days): the same key again inside the window returns the first message
  with `"duplicate": true` and sends nothing. This also works as a cooldown.
  **Pass one for anything a retry could repeat** (a cron job, a queue, a
  request that timed out on your side): without it, a retry sends again.
- The whole push (title, the first 600 characters of the body, the link
  and the tag) must fit in about 4 KB. A long link full of non-ASCII
  characters grows when percent-encoded; past the limit the answer is `400`.

Response, **the message**: `200` for one account (sent, with its stats);
`202` for a topic (status `sending`: it runs in the background, and
`GET api/v1/messages/<id>` shows the result) and for a scheduled send;
`200` for a duplicate.

```json
{
  "id": "m_Jk2...",
  "status": "sent",
  "source": "api:news",
  "target": { "topic": "breaking" },
  "channels": "auto",
  "title": "Bridge closed", "body": "...", "url": "...", "tag": "bridge",
  "created": "...", "at": "...", "sent_at": "...",
  "stats": {
    "accounts": 412, "delivered": 405,
    "push_accepted": 300, "push_failed": 1, "push_removed": 4,
    "email_sent": 106, "email_failed": 0, "undelivered": 7
  },
  "error": null
}
```

`status` is `scheduled`, `sending`, `sent`, `failed` or `cancelled`. For
one account, `target` is `{ "account": "<12-character reference>" }`, never
the account id. Errors: `400` (with the reason), `404` no such account or
address.

### GET `api/v1/messages/<id>`

The message, if it was sent with the same key. `404` otherwise.

### DELETE `api/v1/messages/<id>`

Cancels a scheduled message. `409` if it was already sent.

### POST `api/v1/account`

```json
{ "token": "an account id a member's browser sent you" }
```

The account as the host sees it (no `accountId`), or `404`. Use it when a
site in another process lets members sign in here.

### POST `api/v1/subscriptions`

```json
{ "account": "account id", "topic": "forum-2abc", "subscribed": true }
```

Follow or unfollow any valid topic id (letters, digits, `. _ : -`, up to 64
characters), including ones the site does not list.

## Delivery reports

`members.send()` and `api/test` answer with what happened for one member:

```json
{ "delivered": true, "sent": ["push"], "push": { "accepted": 2, "failed": 0, "removed": 1 }, "email": null }
```

`push` or `email` is `"unreachable"` when that way was wanted but the member
has no device, or no verified address (or turned email off). `email` is
`"sent"` or `"failed"` when tried, `null` when not.
