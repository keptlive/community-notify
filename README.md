# community-notify

Member accounts and notifications for small community websites.

People sign in with their email address: no passwords. They can turn on
notifications on their phone or computer with one tap. You send them
updates by Web Push or email, one person at a time or everyone who follows
a topic.

It is one Node.js module with no dependencies. Use it inside your own Node
app, or run it as its own small server that other sites (in any language)
call over HTTP.

What you get:

- **Accounts without passwords.** Sign in or sign up by email: a link and a
  6-digit code, both good once for 15 minutes. Or skip email and just turn
  on notifications on this device; that account joins the email account
  later if the person signs in.
- **Web Push** to Android, iPhone (from the Home Screen), Mac, Windows and
  Linux browsers. No app, no third-party push account. Encryption and VAPID
  signing are built in.
- **Email** through Mailgun's API, or through your own send function.
  Every notification email has one-tap unsubscribe.
- **Topics** people can follow ("Breaking news", "Meeting agendas").
- **Each member's own preference**: phone first and email as a fallback,
  phone only, email only, or both.
- **A delivery log**, idempotency keys (no double sends on retry), and
  scheduled sends.
- **An account page** you can link to, a tiny client script for your own
  pages, the service worker, and an embed button for other websites.
- **A server API with keys** for sites in other processes, plus a Python
  client example (standard library only).
- **Rate limits** on everything that sends email or creates accounts, and
  error messages that say what went wrong.

## Quick start (5 minutes)

You need Node.js 22 or newer.

```sh
git clone <this repository> community-notify
cd community-notify
npm run dev
```

Open http://localhost:4880. In development mode, sign-in emails are printed
in the terminal instead of being sent. Enter any address, copy the 6-digit
code from the terminal, and you are signed in.

Push notifications need HTTPS (or `localhost`) and a real browser. On
`localhost`, "Turn on notifications" works in Chrome, Edge and Firefox.

To try the server API:

```sh
node bin/community-notify.js keys add test --dir data
curl -s http://localhost:4880/public/notify/api/v1/topics \
  -H "Authorization: Bearer cnk_..."
```

For a real site, read [docs/deployment.md](docs/deployment.md). The short
version: copy `examples/config.example.json`, set your domain and Mailgun
details, run `node server.js --config config.json` behind nginx, and back up
the data folder.

## Inside your own Node app

```js
const { createNotify } = require("community-notify");

const members = createNotify({
  dir: "/var/lib/mysite/members",      // private: accounts and the push key
  baseUrl: "https://www.example.org",  // your public origin
  siteName: "Riverton Community",
  admins: ["clerk@example.org"],
  storageKey: "riverton-account",      // where browsers keep the account
  mail: { mailgun: { apiKey: process.env.MAILGUN_API_KEY, domain: "mail.example.org" } },
});

// In your request handler, before your own routes:
if (await members.handle(req, res)) return;

// Once, when the server is listening:
members.start();

// Then, anywhere:
members.getAccount(token);   // { name, emailVerified, email?, devices, ... } or null
members.isAdmin(token);      // true for a verified address on the admin list
await members.send(token, { title: "Your table is booked", url: "/fair" });
await members.sendToTopic("agendas", { title: "Board agenda posted", url: "/agendas/12" });
```

The account page is at `/public/notify/`. Your own pages load
`/public/notify/client.js` and send the stored account id as
`Authorization: Bearer <id>` to your API.

## How it fits with the other projects

- **community-calendar** takes `getAccount`, `isAdmin` and `notify` from its
  host. `createNotify()` returns exactly those three, with the same names
  and shapes, so the calendar gets real accounts, email and push in a few
  lines. See the worked example in
  [docs/integration.md](docs/integration.md#community-calendar).
- **[community-forum](https://github.com/keptlive/community-forum)** has its
  own accounts and push code; this module grew out of them. A forum hub can
  switch to this module and import its members with
  `community-notify import-forum`. See
  [docs/integration.md](docs/integration.md#community-forum).
- **A site in another language** (a Python news site, say) runs this as its
  own server, sends with an API key, and puts an embed button on its pages.
  See [docs/integration.md](docs/integration.md#a-site-in-another-process).

## Documentation

- [docs/api.md](docs/api.md): every route, with request and response.
- [docs/integration.md](docs/integration.md): plugging it into an app.
- [docs/configuration.md](docs/configuration.md): every option.
- [docs/deployment.md](docs/deployment.md): running it for real, backups,
  the push key, iPhones.
- [docs/security.md](docs/security.md): what is stored, what is limited,
  and why the account id is a secret.
- [docs/origins.md](docs/origins.md): where the code comes from.

## Tests

```sh
NODE_OPTIONS=--max-old-space-size=384 node --test --test-concurrency=1 test/*.test.cjs
```

The tests run a real server on a free local port. Email and push go to
test outbox files, so nothing is ever sent. The Python client test needs
`python3` and is skipped without it.

## License

MIT. See [LICENSE](LICENSE).
