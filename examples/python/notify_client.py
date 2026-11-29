#!/usr/bin/env python3
"""A small client for the community-notify server API. Standard library only.

For a site that runs in its own process (a news site written in Python, say)
and wants to send notifications to members, or to everyone following a topic.

    from notify_client import NotifyClient
    client = NotifyClient("https://notify.example.org", api_key)
    result = client.send_topic(
        "breaking",
        title="Bridge closed",
        body="Main Street bridge is closed until 6 pm.",
        url="https://news.example.org/articles/bridge",
        idempotency_key="bridge-closed-2026-11-29",
    )
    # A topic send is answered at once (status "sending") and runs on the
    # server; wait() polls until it is done.
    print(client.wait(result["id"])["stats"])

Always pass an idempotency_key for anything a retry could repeat: a second
request with the same key inside the window (default one day) is answered
with the first message instead of sending again.

Make the key on the notification server:  community-notify keys add news
Keep it out of your code: read it from the environment or a 0600 file.

Command line (for scripts and cron jobs):

    NOTIFY_URL=https://notify.example.org NOTIFY_API_KEY=cnk_... \\
      python3 notify_client.py topic breaking "Bridge closed" "Closed until 6 pm." \\
      --url https://news.example.org/articles/bridge --key bridge-1

    python3 notify_client.py topics
    python3 notify_client.py email reader@example.org "Your letter was published" "Thanks!"

A topic send runs on the server; the command waits for it and prints the
result (add --no-wait to print the accepted request at once).

Exit code 0 when the server accepted the request, 1 otherwise. A retry with
the same --key inside the window (default one day) is not sent twice, so a
cron job can safely run again.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_PREFIX = "/public/notify/"


class NotifyError(Exception):
    """The server refused the request. .status is the HTTP status, str(e) the reason."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class NotifyClient:
    def __init__(self, base_url, api_key, prefix=DEFAULT_PREFIX, timeout=30):
        self.base = base_url.rstrip("/") + prefix
        self.key = api_key
        self.timeout = timeout

    def _call(self, method, route, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(self.base + "api/v1/" + route, data=data, method=method)
        req.add_header("Authorization", "Bearer " + self.key)
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                return json.loads(res.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as e:
            try:
                reason = json.loads(e.read().decode("utf-8")).get("error") or e.reason
            except (ValueError, OSError):
                reason = e.reason
            raise NotifyError(e.code, reason) from None
        except urllib.error.URLError as e:
            raise NotifyError(0, "could not reach the notification server: %s" % e.reason) from None
        except (OSError, ValueError) as e:
            # A timeout or a dropped connection while reading (TimeoutError
            # and ConnectionError are OSErrors), or an answer that is not JSON.
            raise NotifyError(0, "no clear answer from the notification server: %s" % e) from None

    def _send(self, target, title, body, url, tag, channels, at, idempotency_key, window):
        payload = dict(target)
        payload["title"] = title
        for k, v in (("body", body), ("url", url), ("tag", tag), ("channels", channels), ("at", at),
                     ("idempotency_key", idempotency_key), ("window", window)):
            if v is not None:
                payload[k] = v
        return self._call("POST", "send", payload)

    def send_topic(self, topic, title, body=None, url=None, tag=None, channels=None, at=None,
                   idempotency_key=None, window=None):
        """Everyone following `topic`, each by their own preference (push or email)."""
        return self._send({"topic": topic}, title, body, url, tag, channels, at, idempotency_key, window)

    def send_account(self, account, title, body=None, url=None, tag=None, channels=None, at=None,
                     idempotency_key=None, window=None):
        """One member, by account id."""
        return self._send({"account": account}, title, body, url, tag, channels, at, idempotency_key, window)

    def send_email_address(self, email, title, body=None, url=None, tag=None, channels=None, at=None,
                           idempotency_key=None, window=None):
        """One member, by their verified email address."""
        return self._send({"email": email}, title, body, url, tag, channels, at, idempotency_key, window)

    def topics(self):
        return self._call("GET", "topics")["topics"]

    def message(self, message_id):
        return self._call("GET", "messages/" + message_id)

    def cancel(self, message_id):
        return self._call("DELETE", "messages/" + message_id)

    def wait(self, message_id, timeout=120, every=2):
        """Polls a message until it is no longer "sending"; returns it."""
        end = time.monotonic() + timeout
        while True:
            m = self.message(message_id)
            if m.get("status") != "sending" or time.monotonic() >= end:
                return m
            time.sleep(every)

    def account(self, token):
        """A member's account (name, verified email, devices) from the id their browser sent you."""
        return self._call("POST", "account", {"token": token})

    def set_subscription(self, account, topic, subscribed=True):
        return self._call("POST", "subscriptions", {"account": account, "topic": topic, "subscribed": subscribed})


def _main(argv):
    url, key = os.environ.get("NOTIFY_URL"), os.environ.get("NOTIFY_API_KEY")
    if not url or not key:
        print("Set NOTIFY_URL and NOTIFY_API_KEY.", file=sys.stderr)
        return 1
    client = NotifyClient(url, key, prefix=os.environ.get("NOTIFY_PREFIX", DEFAULT_PREFIX))
    args = list(argv)
    no_wait = "--no-wait" in args
    if no_wait:
        args.remove("--no-wait")
    opts = {}
    for flag, name in (("--url", "url"), ("--key", "idempotency_key"), ("--at", "at"), ("--tag", "tag"),
                       ("--window", "window"), ("--channels", "channels")):
        if flag in args:
            i = args.index(flag)
            opts[name] = args[i + 1]
            del args[i:i + 2]
    if "window" in opts:
        try:
            opts["window"] = int(opts["window"])
        except ValueError:
            print("--window is a number of seconds.", file=sys.stderr)
            return 1
    if "channels" in opts:
        opts["channels"] = opts["channels"].split(",")
    try:
        if args[:1] == ["topics"]:
            print(json.dumps(client.topics(), indent=2))
        elif len(args) >= 3 and args[0] in ("topic", "email", "account"):
            body = args[3] if len(args) > 3 else None
            if body == "-":
                body = sys.stdin.read()
            send = {"topic": client.send_topic, "email": client.send_email_address, "account": client.send_account}[args[0]]
            result = send(args[1], args[2], body, **opts)
            if result.get("status") == "sending" and not no_wait:
                result = client.wait(result["id"])
            print(json.dumps(result, indent=2))
        else:
            print(__doc__, file=sys.stderr)
            return 1
    except NotifyError as e:
        print("refused (%s): %s" % (e.status, e), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
