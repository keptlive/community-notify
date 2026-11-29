# Configuration

`createNotify(options)` takes these options. The standalone server reads
the same names from its JSON config file (see
[examples/config.example.json](../examples/config.example.json)), plus
`port` and `host`.

## Required

| Option | What |
|---|---|
| `dir` | The private data folder. It holds `notify-state.json` (every account), `vapid.json` (the push key) and `api-keys.json`. Made with mode 0700 (tightened to 0700 if it is looser); files are 0600. Back it up. |
| `baseUrl` | The public origin, like `https://www.example.org`. Used in email links, as the push contact, and for the same-site check. Any path or trailing slash is dropped. |

## Usual

| Option | Default | What |
|---|---|---|
| `siteName` | the host name | Shown in emails, on the account page and as the default notification title. |
| `admins` | `[]` | Admin email addresses. A member is an admin once they have verified one of these addresses. |
| `prefix` | `/public/notify/` | Where the module's routes live. Starts and ends with `/`. |
| `storageKey` | `community-notify-account` | The `localStorage` key the browser client writes `{"accountId": "<id>"}` to. Use the key your other pages already read. |
| `mail` | none (email off) | How to send email; below. |
| `topics` | `[]` | Topics members can choose: `[{ "id": "agendas", "name": "Meeting agendas", "description": "...", "default": false }]`. Ids use letters, digits and `. _ : -`, up to 64 characters. `default: true` topics are chosen for every new account. |
| `trustProxy` | `false` | Behind nginx or another proxy: take the visitor's address from the last `X-Forwarded-For` entry, for rate limits. |

## Email

```js
mail: { mailgun: { apiKey, domain, from, host, testMode } }
```

- `apiKey`: the Mailgun sending key. Keep it in the environment
  (`MAILGUN_API_KEY` for the standalone server), not in a file in git.
- `domain`: your Mailgun sending domain, like `mail.example.org`.
- `from`: the sender, like `Riverton Community <notify@mail.example.org>`.
  Default: `<siteName> <notify@<domain>>`.
- `host`: `api.eu.mailgun.net` for Mailgun's EU region. Default
  `api.mailgun.net`.
- `testMode`: `true` to try your key and domain without sending anything
  (`MAILGUN_TEST_MODE=1` for the standalone server, wherever the key is
  set). Mailgun checks each
  message and answers as usual, but delivers nothing. Turn it off before
  you open the site: sign-in emails will not arrive while it is on.

Or your own sender:

```js
mail: {
  send: async ({ to, from, subject, text, html, unsubscribe, oneClick, replyTo }) => {
    // return true only when your provider accepted the message
  },
}
```

`to` is always one plain, lower-case address; `subject` and every header
value never contain line breaks. `unsubscribe`, when present, is the link
for the `List-Unsubscribe` header. `oneClick` is `true` when that link is
the module's own, which acts on a bare POST: only then add
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). A host's
own link (from `notify({ unsubscribe })`) may need more than a POST, so it
gets `oneClick: false`.

The default sender for Mailgun is `"<siteName>" <notify@<domain>>`, with the
name quoted.

For local trials only: `mail: { console: true }` prints each email instead
of sending it (`npm run dev` does this).

With no `mail`, email is off: sign-in by email is refused with a clear
message, and members can still use notifications on a device.

## Push

| Option | Default | What |
|---|---|---|
| `push` | on | `false` turns Web Push off. `{ subject: "mailto:admin@example.org" }` sets the contact push services see (default: `baseUrl`). |
| `serviceWorker` | `{ url: prefix + "sw.js", scope: prefix }` | Which worker the browser client registers. Point it at your site's own worker if you have one (see [integration.md](integration.md#the-service-worker-and-its-scope)). |
| `manifest` | served at `prefix + "manifest.webmanifest"` | `false` for none, or the path of your own manifest. An iPhone needs a manifest to add the site to the Home Screen. |
| `icon` | none | An icon URL for notifications, the manifest and the page (a path like `/icon-192.png` is made absolute). |

The VAPID key is made on the first start in `dir/vapid.json`. Keep it
forever; see [deployment.md](deployment.md#the-push-key-keep-it-forever).

### New devices

A push service can take some seconds to know a subscription it has just
made. Tried with a real Chrome, Google's push service answered `410 Gone`
for up to 15 seconds after the browser subscribed, then worked normally. It
also lost a message it had accepted in the very first instant. So:

- The first notification ("Notifications are on") is sent 2 seconds after
  a device is added, not at once, and is tried again after 15 seconds, 1
  minute and 2 minutes 10 seconds if the push service refuses it.
- For 2 minutes after a device is added, `404` or `410` from its push
  service does not remove it. After that, it does, as the standard says.
  The last try of the first notification comes after those 2 minutes, so
  a subscription that never worked is removed then.

Both can be changed, in milliseconds since the device was added (at most
a day). There is rarely a reason to:

```js
push: { welcomeAfter: [2000, 15000, 60000], newDeviceGrace: 120000 }
```

If no try in `welcomeAfter` comes after `newDeviceGrace`, one is added 10
seconds after it.

## Sign-ups

| Option | Default | What |
|---|---|---|
| `signups` | open | `false`, or a function returning `false`, pauses new accounts. Existing members can still sign in. A function is asked on every request, so you can switch it at run time (the page scripts follow on their next load). |
| `limits` | `{ signinEmailsPerHour: 300, newAccountsPerHour: 300 }` | Site-wide hourly caps, whoever asks. They bound what a flood from many addresses can cost (your mail sender's reputation, the size of the data file); past a cap the routes answer `503` and the log says so. Raise them for a big site. |

## Other websites and servers

| Option | Default | What |
|---|---|---|
| `embedOrigins` | `[]` | Origins whose pages may use the embed routes and read `api/config` cross-origin, like `["https://news.example.org"]`. |
| `apiKeys` | `[]` | Extra API keys from your own config: `[{ "name": "news", "key": "cnk_..." }]` or `[{ "name": "news", "hash": "<sha256 hex of the key>" }]`. Keys made with the command line live in `dir/api-keys.json`. A key's name is its scope (it sees only messages sent under that name), so names must differ: two option keys with one name stop the start, and a file key reusing a name is ignored with an error in the log. |

## Advanced

| Option | What |
|---|---|
| `clientIp(req)` | Your own function for the visitor's address (instead of `trustProxy`). Only a keyed hash of it is ever kept, in memory. |
| `development` | `true` skips the same-site `Origin` check (local previews on other ports). Never in production. |
| `store` | Your own store object (see [integration.md](integration.md#the-seams)). |
| `transports` | Extra transports (see [integration.md](integration.md#the-seams)). |
| `log` | An object with `log()` and `error()` (default `console`). Logs never contain account ids, codes or keys; accounts appear as a 12-character reference. (The one exception is `mail: { console: true }`, which prints whole emails for local trials.) |
| `tickMs` | How often scheduled sends are checked, in ms (default 15000). |
| `outbox` | TESTS ONLY: `{ mail: file, push: file }` writes every email or push as a JSON line to a file instead of sending it. The environment variables `COMMUNITY_NOTIFY_MAIL_OUTBOX` and `COMMUNITY_NOTIFY_PUSH_OUTBOX` do the same, and the start-up log says so. |

## The standalone server's environment

These override the config file:

| Variable | What |
|---|---|
| `COMMUNITY_NOTIFY_CONFIG` | The config file (instead of `--config`). |
| `PORT`, `HOST` | Where to listen (default `127.0.0.1:4880`). |
| `NOTIFY_DIR` | The data folder. |
| `NOTIFY_BASE_URL` | The public origin. |
| `NOTIFY_ADMINS` | Admin addresses, comma-separated. |
| `NOTIFY_TRUST_PROXY=1` | Same as `trustProxy: true`. |
| `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAIL_FROM`, `MAILGUN_HOST` | Mailgun settings. |

`node server.js --dev` uses `./data`, `http://localhost:<port>`, prints
emails to the console, and turns on `development`.
