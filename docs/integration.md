# Integration

There are three ways to use community-notify:

1. **In process**, inside your Node.js server: `createNotify()` and
   `members.handle()`. Best when your site is Node. The calendar and the
   forum hub work this way.
2. **As its own server** (`server.js`) on your site's domain or its own,
   called over HTTP with an API key. Best for a site in another language.
3. **On other websites**, with the embed button and a one-line service
   worker, so readers there can follow topics.

## The module's interface

```js
const { createNotify } = require("community-notify");
const members = createNotify({ dir, baseUrl, siteName, admins, prefix, storageKey, mail });
```

All options are in [configuration.md](configuration.md).

| Call | What it does |
|---|---|
| `await members.handle(req, res)` | Answers the module's routes, pages, client script and service worker. Resolves `true` when it answered; `false` means "not mine, carry on". Call it **before any body parser** (it reads the request body itself) and run one process per data folder. |
| `members.getAccount(token)` | The account for an id, or `null`. Has `name`, `emailVerified` (boolean), `email` (only when verified), `emailOff`, `devices` (array of `{ id, platform, created }`), `topics`, `prefer`, `admin`, `created`. |
| `members.isAdmin(token)` | `true` when the account's verified email is on `admins`. |
| `await members.notify({ token, account, channel, title, body, url, unsubscribe })` | One message on one channel, `"email"` or `"push"`. Resolves `true` only when that channel reports a delivery (the email provider accepted it, or at least one device's push service did). `unsubscribe` is your own link; it goes in the email footer and the `List-Unsubscribe` header. `account` is accepted and ignored: the module reads the current account itself. |
| `await members.send(token, { title, body, url, tag })` | Delivers by the member's own preference. Resolves a delivery report (see [api.md](api.md#delivery-reports)); never rejects (a bad message gives `{ delivered: false, error }`). |
| `members.start()` / `members.stop()` | Start the timers (scheduled sends every 15 seconds, hourly clean-up) / stop them and write any pending change to disk. |

More for hosts:

| Call | What it does |
|---|---|
| `await members.sendToTopic(topic, { title, body, url, tag }, { channels, at, idempotencyKey, window, wait })` | Everyone following a topic, logged. Resolves the message once sent (see [api.md](api.md#post-apiv1send)); with `wait: false` as soon as it is logged (status `sending`), and it runs in the background. Use `wait: false` inside a request handler for a big topic. |
| `members.subscribe(token, topic)` / `members.unsubscribe(token, topic)` | Follow or unfollow any valid topic id, including your own (`forum-2abc`). `unsubscribe` needs the topic (`false` without one); to stop all email use `unsubscribeAccount`. |
| `members.subscribers(topic)` | Account ids following a topic. |
| `await members.sendEmail({ to, subject, text, html, unsubscribe, replyTo })` | Your own email (receipts, digests) through the same provider. `true` when accepted. |
| `await members.pushToAccount(token, { title, body, url, tag })` | Push to every device on an account. Resolves how many took it. |
| `members.findAccountByEmail(email)` | The account id with that verified address, or `null`. |
| `members.getData(token, ns)` / `members.setData(token, ns, value)` | A small JSON bag per account for your own fields (up to 64 KB per namespace). |
| `members.unsubscribeAccount(token, topic?)` | Stop a topic, or all email, for an account (for your own old unsubscribe links). |
| `members.overview()` | Counts for an admin screen. |
| `members.cleanUp()` | The hourly clean-up now (`start()` runs it every hour): forgets old rate-limit entries, expired sign-ins and old message text, and deletes device-only accounts left with no device. Resolves `{ accountsRemoved }`. |
| `members.message(id)` | One logged message. |
| `members.publicKey`, `members.prefix`, `members.storageKey`, `members.config()` | Settings, for your own pages. |

## In the browser

Your own pages load the client:

```html
<script src="/public/notify/client.js"></script>
```

It keeps the signed-in account in `localStorage` under your `storageKey`, as
`{"accountId": "<id>"}`. Your own scripts read that key and send the id to
your API as `Authorization: Bearer <id>`. On the server, look it up with
`members.getAccount(id)`.

`window.CommunityNotify` offers:

| Call | What it does |
|---|---|
| `token()` | The stored account id, or `null`. |
| `account()` | Resolves the account (or `null` when signed out; a stale id is cleared). |
| `api(route, body?, method?)` | Calls `/public/notify/api/<route>` with the account. Rejects with an `Error` whose `.message` is the server's sentence and `.status` the HTTP status. |
| `signin(email, name, back?)`, `complete({ id, code })` | Email sign-in from your own form. If this browser had notifications on for the account it was signed in to before, `complete` hands that device to the new account. `back` is optional: a path on your site, like `/calendar`, that the emailed link carries so the account page can offer the way back. `changeEmail(email, back?)` asks to change the signed-in account's address. |
| `pushState()` | `"ready"`, `"denied"`, `"ios"` (iPhone not opened from the Home Screen), `"inapp"` or `"none"`. |
| `enablePush({ topics })` | Turns on notifications here. Call it straight from a tap. Without an account it makes a device-only one. If the browser's subscription belongs to an account with an email (someone signed out here), it starts this browser over with a new subscription. Resolves the account, or `{ denied: true }` (blocked) or `{ dismissed: true }` (the question was closed). Rejects with an `Error` whose `.code` is `"push-unavailable"` when the browser could not reach its own notification service; its `.message` is a sentence you can show. |
| `disablePush()`, `pushOn()`, `refreshPush()` | Turn off; is it on; quietly re-send the subscription (call on page load). |
| `signOut()` | Turns this device off and forgets the account. |
| `accountUrl()` | A link to the account page that comes back to this page. |
| `onChange(fn)` | Called when the account changes. Also a `community-notify:change` event on `document`. |

The simplest integration is a link: `<a href="/public/notify/?return=/events">Sign in</a>`.

### The service worker and its scope

By default the worker is `/public/notify/sw.js` with scope
`/public/notify/`. Push works from any scope: the notification opens its
link wherever it points.

If your site already has a service worker at `/` (for example a forum's
`/sw.js` that shows the same `{ title, body, url, tag }` payload), set
`serviceWorker: { url: "/sw.js", scope: "/" }` so there is only one. Or add
`importScripts("/public/notify/sw.js")` to your own worker.

Either way, only one `push` handler should show a notification: if your own
worker already shows `{ title, body, url, tag }` pushes, don't also import
the module's worker, or each push shows twice. An imported worker runs with
your worker's powers over your pages (it can call `skipWaiting` and
`clients.claim`), so import only from a notification server you run.

## community-calendar

community-calendar asks its host for exactly three functions:
`getAccount(token)`, `isAdmin(token)` and `notify(message)`. The calendar
page keeps the account in `localStorage[signin.storage_key]` as
`{"accountId": "<token>"}` and sends it as `Authorization: Bearer <token>`.
community-notify was built to that contract.

### Steps

1. Pick the storage key. The calendar's site config has
   `signin.storage_key` (default `calendar-account`). Use the same value
   for `storageKey`, so a sign-in on the account page signs the calendar
   page in too.
2. Make the module and hand its three functions to the calendar:

   ```js
   const { createNotify } = require("community-notify");
   const { createCalendar } = require("/opt/community-calendar/server/calendar");

   const members = createNotify({
     dir: "/var/lib/riverton/members",
     baseUrl: "https://www.example.org",
     siteName: "Riverton Community Calendar",
     admins: ["clerk@example.org"],
     storageKey: "calendar-account",
     trustProxy: true,
     mail: { mailgun: { apiKey: process.env.MAILGUN_API_KEY, domain: "mail.example.org" } },
   });

   const calendar = createCalendar({
     dir: "/var/lib/riverton/calendar",
     base: "https://www.example.org",
     getAccount: members.getAccount,
     isAdmin: members.isAdmin,
     notify: members.notify,
   });
   ```

3. In the request handler, the module first:

   ```js
   if (await members.handle(req, res)) return;
   if (await calendar.handle(req, res)) return;
   ```

4. When the server listens: `members.start(); calendar.start();`
5. Point the calendar's "Sign in" link at `/public/notify/?return=/calendar`.

The full file is [examples/calendar-host.js](../examples/calendar-host.js).

### What the calendar gets

- Its preferences check `account.emailVerified` before turning on email
  alerts, and `account.devices.length` before push alerts. Both come from
  `getAccount()`.
- Its alert emails go through `notify({ channel: "email" })` with the
  calendar's own unsubscribe link in the footer and `List-Unsubscribe`
  header. `notify` resolves `false` when the member has no verified address
  or turned all email off, which the calendar records as not delivered.
- Its push alerts go to every device on the account, tagged by the event
  link, so a newer alert about the same event replaces the older one.
- Calendar admins are the members whose verified email is on `admins`.

The calendar's own invite-link accounts (`server/accounts.js`) are not
needed any more.

## community-forum

A Community Forum hub has accounts, sign-in, push and email built in. This
module is those parts, generalized. A hub can hand them over and keep its
own topic, voting and WhatsApp code.

Community Forum does this itself: set `FORUM_MEMBERS` to this module (see its
docs/members.md). The steps below are for any other hub:

1. **Stop the hub** and back up its state file and its `vapid.json`.
2. **Import the members** into an empty data folder, with the hub's push
   key (without it every phone subscription stops working):

   ```sh
   community-notify import-forum /path/to/hub-state.json \
     --dir /var/lib/forum/members --vapid /path/to/hub/vapid.json --dry-run
   community-notify import-forum /path/to/hub-state.json \
     --dir /var/lib/forum/members --vapid /path/to/hub/vapid.json
   ```

   It prints a report. What moves: account ids (unchanged, so every browser
   stays signed in), names, **verified** emails, valid push devices, the
   list of devices an admin removed, and topic follows (as topics
   `forum-<conversation id>`, and `forum-all` for "every topic"). Everything
   else on the account (the voting identity, closed follows, a WhatsApp
   number, an address never confirmed) is kept in `getData(id, "forum")` for
   the hub. What does not: pending sign-ups, and accounts with no way to
   reach them and nothing to keep. `problems` in the report counts what
   could not be carried over (bad ids or devices, one address on two
   accounts); look into anything above 0 before you import.

3. **Make the module** in the hub, with the hub's existing browser storage
   key and service worker:

   ```js
   const members = createNotify({
     dir: "/var/lib/forum/members",
     baseUrl: PUBLIC_URL,
     siteName: BRAND_NAME,
     admins: OWNER_EMAILS,
     prefix: "/public/members/",
     storageKey: "<the hub's account key>",   // it stores { accountId, ... }
     serviceWorker: { url: "/sw.js", scope: "/" },
     mail: { mailgun: { apiKey: MAILGUN_API_KEY, domain: MAILGUN_DOMAIN, from: EMAIL_FROM } },
   });
   ```

4. **Replace the hub's helpers** with the module's:

   | Hub code | Module |
   |---|---|
   | `webAccounts[id]` (reads) | `members.getAccount(id)` |
   | `acctEmail(a)` | `a.email` (present only when verified) |
   | `sendEmail(to, subject, text, unsubUrl, replyTo, html)` | `members.sendEmail({ to, subject, text, unsubscribe: unsubUrl, replyTo, html })` |
   | `pushToAccount(id, acct, message)` | `members.pushToAccount(id, message)` |
   | following a topic (`acct.subs.push(z)`) | `members.subscribe(id, "forum-" + z)` |
   | `accountsFollowing(z)` | `members.subscribers("forum-" + z)` (and `"forum-all"`) |
   | `acct.xid` | `members.getData(id, "forum").xid` |
   | admin check by email | `members.isAdmin(id)` |

5. **Remove the hub's own routes** for sign-in, sign-up, verify, claim,
   push-key, push, push-remove and device codes, and its account box; link
   to the account page (`/public/members/`) instead, or build the box on
   `client.js`. Keep a small route for the old email unsubscribe links the
   hub already sent (`/public/unsubscribe?account=<id>&all=1`) that calls
   `members.unsubscribeAccount(id)`.
6. **Call `members.handle(req, res)`** before the hub's routes, and
   `members.start()` when it listens.

The import keeps account ids, so nobody has to sign in again, and the push
key, so nobody has to turn notifications on again.

## A site in another process

A news site written in Python (or anything else) runs community-notify as
its own server and talks to it over HTTP.

1. **Run the server** on the news site's own domain, under `/public/notify/`
   (see the nginx example in [deployment.md](deployment.md)). Same origin is
   best: readers sign in and turn on notifications on the news site itself.
   Its own subdomain (`notify.example.org`) works too, with the embed button
   below.
2. **Declare the topics** in the config, for example `breaking` and
   `agendas`.
3. **Make an API key** on the server:
   `community-notify keys add news --config /etc/community-notify/config.json`.
   Store it on the news server, mode 0600.
4. **Send** with the Python client
   ([examples/python/notify_client.py](../examples/python/notify_client.py),
   standard library only):

   ```python
   from notify_client import NotifyClient
   client = NotifyClient("https://notify.example.org", api_key)
   client.send_topic("breaking", title="Bridge closed",
                     body="Main Street bridge is closed until 6 pm.",
                     url="https://news.example.org/articles/bridge",
                     idempotency_key="bridge-closed-2026-11-29")
   ```

   Or from a shell or cron job:

   ```sh
   NOTIFY_URL=https://notify.example.org NOTIFY_API_KEY=cnk_... \
     python3 notify_client.py topic agendas "Board agenda posted" "Thursday, 7 pm" \
     --url https://news.example.org/agendas/12 --key agenda-12
   ```

   The idempotency key makes a retry safe: the same key inside a day sends
   nothing new. A longer `window` makes it a cooldown. Always pass one for
   anything a retry could repeat. A topic send is answered at once (`202`,
   status `sending`) and runs on the server; `client.wait(id)` polls until
   it is done. The client raises `NotifyError` for every failure, a timeout
   or a dropped connection included.
5. **Let readers subscribe**: link to the account page, or put the embed
   button on article pages (next section).

### Other origins: the embed button

Push permission belongs to one origin. If the notification server is on
`notify.example.org` and your readers are on `news.example.org`, there are
two choices.

**Simple**: the button opens the account page on `notify.example.org` in a
new tab, with the topic chosen. Readers turn on notifications there, under
that origin's name. This needs nothing on the news site but the script tag:

```html
<script src="https://notify.example.org/public/notify/embed.js"
        data-topics="breaking" async></script>
```

**Native**: readers subscribe without leaving the news site, and the
notifications show the news site's name.

1. Add the news site to `embedOrigins` in the server's config:
   `"embedOrigins": ["https://news.example.org"]`.
2. Serve a service worker on the news site, at `/sw.js`, with one line
   ([examples/host-sw.js](../examples/host-sw.js)):

   ```js
   importScripts("https://notify.example.org/public/notify/sw.js");
   ```

   If `/sw.js` is taken, put it elsewhere and add `data-sw="/notify-sw.js"`
   to the script tag. If the site has a worker already, add the line to it;
   if that worker already shows push notifications itself, make sure only
   one of the two handles a push, or each push shows twice.
3. Add the script tag above. It checks that the worker contains the line;
   if so, the button subscribes right there. If the news site's worker
   already has a push subscription made with another key (its own push
   system), the button leaves it alone and opens the hosted page instead.

   The imported worker runs with the news site's worker's powers over its
   pages, so add the line only for a notification server you run.

Readers who subscribe with the button get only the topics on the button,
not the site's default topics, so turning the button off leaves nothing
behind.

Script tag options: `data-topics` (comma-separated topic ids),
`data-label`, `data-label-on`, `data-sw`, and `data-target="#my-button"` to
use your own button. `window.CommunityNotifyEmbed` has `subscribe()`,
`unsubscribe()` and `state`; a `community-notify-embed:change` event fires
on `document`.

On iPhone the native way needs the news site to be a Home Screen app, so
the button opens the hosted page there instead.

## The seams

- **Store.** Everything goes through the store's methods (`lib/store.js`):
  accounts, devices, topics, the delivery log and counters. The built-in
  store is one JSON file. To use a database, write an object with the same
  methods and pass it as `options.store`.
- **Transports.** Push and email are built in. Another way to reach people
  is an object passed in `options.transports`:

  ```js
  {
    name: "sms",
    reaches: (account) => Boolean(account.data.sms && account.data.sms.verified),
    deliver: async ({ token, account, message }) => ({ ok: await sendSms(account.data.sms.number, message.title) }),
  }
  ```

  Sends use it when they name it in `channels` (`["sms"]`), and
  `members.notify({ channel: "sms" })` works too.
- **Interfaces.** The same core answers the host functions, the browser
  routes, the embed routes and the server API.
