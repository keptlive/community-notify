# Deployment

This guide runs the standalone server on a Linux machine behind nginx. If
you use the module inside your own Node app, the same points about the data
folder, the push key, email and backups apply.

## 1. Install

```sh
sudo useradd --system --home /var/lib/community-notify --shell /usr/sbin/nologin notify
sudo git clone <this repository> /opt/community-notify
sudo mkdir -p /etc/community-notify
sudo cp /opt/community-notify/examples/config.example.json /etc/community-notify/config.json
```

Node.js 22 or newer. There is nothing to `npm install`: no dependencies.

## 2. Configure

Edit `/etc/community-notify/config.json`: `baseUrl`, `siteName`, `admins`,
`topics`, `storageKey`, and the Mailgun `domain` and `from`. Put the
Mailgun key in `/etc/community-notify/env` (mode 0600, owned by root):

```sh
MAILGUN_API_KEY=...
```

All options: [configuration.md](configuration.md).

## 3. Run it

Copy [examples/community-notify.service](../examples/community-notify.service)
to `/etc/systemd/system/`, check its paths, then:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now community-notify
journalctl -u community-notify -f
```

The log shows the address it listens on and the data folder.

## 4. nginx and HTTPS

Push and sign-in need HTTPS. Use
[examples/nginx.conf](../examples/nginx.conf): it forwards everything to the
server on `127.0.0.1:4880` and sets `X-Forwarded-For`. Set
`"trustProxy": true` in the config so rate limits see the visitor's
address, not nginx's.

You can also mount it inside an existing site at `/public/notify/` (the
nginx file shows how). Then `baseUrl` is that site's origin, and sign-in and
notifications belong to that site.

## 5. Check it

- Open `https://<your domain>/public/notify/`. Sign in with your own
  address; the email should arrive within a minute.
- Tap "Turn on notifications"; a "Notifications are on" message should
  appear on the device.
- Tap "Send me a test notification".
- `curl https://<your domain>/healthz` answers `{"ok":true}`.

## The push key: keep it forever

`dir/vapid.json` is the site's VAPID key pair. Every browser subscription
is bound to its public key. If the file is lost or replaced, **every
member's notifications stop silently**: push services refuse the new
signature, and each member has to turn notifications on again on every
device.

- Back it up the day it is made, and keep it with the backups.
- Moving to a new server: copy it along with the state file.
- Moving from another system that used the `web-push` package: the file
  format is the same (`publicKey`, `privateKey`, base64url), so copy that
  system's key into `vapid.json` before the first start.
- The module refuses to start with a damaged key file rather than make a
  new one.

## A new domain means new permissions

Push permission and subscriptions belong to one origin (scheme, host and
port). If the site moves from `community.example.org` to
`www.example.org`, browsers treat it as a new site:

- Every member must open the new address and turn notifications on again.
  Old subscriptions may keep delivering for a while (a browser keeps the
  old site's worker until an update check finds it gone), but plan on
  everyone turning notifications on again, and announce the move before
  it happens.
- Browser storage (the signed-in account) also stays behind on the old
  origin, so members sign in again (an email code is enough).
- iPhone Home Screen apps belong to the old address too; members add the
  new one.

The same goes for the embed button: the native way works on the site that
serves the one-line `sw.js`.

## iPhone and iPad

- Web Push works on iOS and iPadOS 16.4 or newer, and only for a site added
  to the Home Screen and opened from there. In Safari, the account page
  shows the steps (Share, then Add to Home Screen).
- The site needs a web app manifest. The module serves one at
  `/public/notify/manifest.webmanifest` unless you set `manifest`. Set
  `icon` so the Home Screen icon looks right.
- A Home Screen app has its own storage, separate from Safari: members sign
  in once more there (the email code works well for this).
- Browsers inside other apps (Instagram, Facebook, the Google app) cannot
  add to the Home Screen; the page tells people to open Safari.
- iOS cancels the subscription of a site whose pushes show nothing. The
  service worker shows every push it gets.

## Email delivery

- Set up SPF, DKIM and DMARC for the sending domain in Mailgun's DNS
  instructions; without them sign-in emails land in spam.
- Every notification email carries a `List-Unsubscribe` header, and, for
  the module's own unsubscribe links, `List-Unsubscribe-Post` (one-click
  unsubscribe), which large mail providers expect from bulk senders.
- Sign-in emails are sent only when someone asks for one, at most 5 an hour
  to one address.

## Backups

Back up the whole data folder (`dir`): `notify-state.json`, `vapid.json`,
`api-keys.json`. They are small. The state file is replaced whole (written
to a temporary file, then renamed), so a copy taken at any moment is
complete. It is written at most once a second, so a crash loses at most the
last second of changes; a normal stop (`SIGTERM`) writes everything first.

Run one process per data folder: two would overwrite each other.

```sh
# nightly, as root; keep the copies private
install -d -m 0700 /var/backups/community-notify
tar -C /var/lib -czf /var/backups/community-notify/notify-$(date +%F).tar.gz community-notify
chmod 0600 /var/backups/community-notify/*.tar.gz
```

To restore: stop the server, put the folder back (mode 0700, files 0600,
owned by the service user), start it.

If `notify-state.json` is ever damaged, the server refuses to start and
says so, rather than starting empty. Restore it from a backup.

## Updating

```sh
cd /opt/community-notify && sudo git pull && sudo systemctl restart community-notify
```

Sign-in requests in progress are kept in memory and are lost on a restart;
people just ask for a new email. Scheduled sends are kept in the state file.
A send that was going out when the server stopped is marked `failed`
("interrupted by a server restart") and is not sent again on its own,
because some members may already have it.

## API keys

```sh
sudo -u notify node /opt/community-notify/bin/community-notify.js keys add news --config /etc/community-notify/config.json
sudo -u notify node /opt/community-notify/bin/community-notify.js keys list --config /etc/community-notify/config.json
sudo -u notify node /opt/community-notify/bin/community-notify.js keys remove news --config /etc/community-notify/config.json
```

The key is shown once; only its hash is stored. Changes apply without a
restart.
