# Where the code comes from

community-notify was extracted from the member and notification parts of a
Community Forum hub ([community-forum](https://github.com/keptlive/community-forum),
MIT), which runs a town's online forum, and generalized so any small
community site can use it.

From the forum hub:

- `lib/push.js`: the zero-dependency Web Push code (VAPID signing,
  aes128gcm encryption, the push-service allowlist), nearly unchanged, with
  its tests.
- The account model: an opaque account id as the credential, sign-in by an
  emailed link or a 6-digit code, device-only accounts that fold into an
  email account, the verified-email rule, the rate limits, the "say why it
  failed" error messages, one-tap unsubscribe, and the iPhone and blocked-
  permission help on the account page.
- The service worker and the browser's push steps (permission from a tap,
  re-subscribing when the key changed, the quiet refresh on page load).

New or reworked here:

- Everything site-specific became configuration: names, prefix, storage
  key, topics, admins, email provider.
- A separate unsubscribe token, so unsubscribe links never carry the
  account id.
- The emailed confirmation of a new address uses the same link-and-code
  request as sign-in.
- Topics, delivery by each member's preference, the delivery log,
  idempotency keys, scheduled sends, the server API with keys, the embed
  button for other origins and the importable service worker, the Python
  client, the forum import, and the store and transport seams.
- Hardening from a security review before the first release: only the
  browser that asked folds its device-only account in; a change of address
  completes only in the asking browser; sign-in tokens in the link's
  fragment, shown before use; no account with an email handed out by its
  push subscription; IPv6 /64 rate-limit keys and site-wide hourly caps;
  endpoints in one spelling; background topic sends; spaced-out writes.
  `test/hardening.test.cjs` pins each case.

The ideas for message bookkeeping (a log row per send with delivery counts,
idempotency keys, never replaying a send a restart interrupted, forgetting
message text after a while) and for embedding on other origins (an embed
script plus a one-line `importScripts` service worker) come from earlier
notification work by the same author, rewritten for this module.
