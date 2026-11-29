"use strict";
// Every route the module answers, under its prefix (default /public/notify/).
// docs/api.md describes each one with its request and response.
const { json, readJson, readRaw } = require("./http");
const { fail, validToken, normalEmail, validTopicId, ref } = require("./util");

const HOUR = 3600e3;

// The member routes under api/ and their methods. Anything else is a 404
// before any sign-in check.
const MEMBER_ROUTES = {
  signin: ["POST"],
  "signin-complete": ["POST"],
  push: ["POST"],
  account: ["GET", "POST"],
  topics: ["POST"],
  "push-remove": ["POST"],
  test: ["POST"],
  delete: ["POST"],
  "admin/overview": ["GET"],
  "admin/send": ["POST"],
};

function createRoutes(ctx) {
  const { prefix, baseOrigin, store, accounts, delivery, pages, limiter, addressOf, keyring, topics, embedOrigins, development, log } = ctx;
  const sameOrigin = (origin) => origin === baseOrigin;

  // The member's account from Authorization: Bearer <account id>.
  function bearerOf(req) {
    const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ""));
    return m ? m[1] : null;
  }
  function auth(req, addr) {
    const token = bearerOf(req);
    if (validToken(token) && store.get(token)) return token;
    // Unknown ids are counted, so nobody can try many from one connection.
    if (token && limiter.hit("bad-token", addr, 300, HOUR)) throw fail(429, "Too many tries. Wait a little and try again.");
    throw fail(401, token ? "Your account was not found on this site. Sign in again." : "Sign in first.");
  }
  // Same-site check for anything that changes state. A browser always sends
  // Origin on a cross-site POST; another site can never pass this.
  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (!origin || development || sameOrigin(origin)) return;
    throw fail(403, "This request came from another website, so it was refused.");
  }
  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (origin && embedOrigins.has(origin))
      return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
    return {};
  }

  async function handle(req, res, route, url) {
    const method = req.method;
    const addr = addressOf(req);

    // --- pages and files ---
    if (method === "GET" || method === "HEAD") {
      if (route === "") return pages.accountPage(res);
      if (route === "manifest.webmanifest" && ctx.serveManifest) return pages.manifestJson(res);
      if (["client.js", "account.js", "account.css", "sw.js", "embed.js"].includes(route)) return pages.serveAsset(req, res, route);
    }
    if (route === "unsubscribe") return unsubscribeRoute(req, res, url, addr);

    // --- embed widget on other sites (CORS) ---
    if (route.startsWith("api/embed/") || route === "api/config") {
      if (method === "OPTIONS") {
        const origin = req.headers.origin;
        if (!origin || !embedOrigins.has(origin)) throw fail(403, "This website may not use the notification widget here.");
        res.writeHead(204, {
          ...corsHeaders(req),
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600",
        });
        res.end();
        return true;
      }
    }
    if (route === "api/config" && (method === "GET" || method === "HEAD")) return json(res, 200, ctx.publicConfig(), corsHeaders(req));
    if (route.startsWith("api/embed/")) return embedRoute(req, res, route.slice("api/embed/".length), addr);

    // --- server-to-server API, with an API key ---
    if (route.startsWith("api/v1/")) return serviceRoute(req, res, route.slice("api/v1/".length), addr);

    // --- the member's own browser ---
    if (!route.startsWith("api/")) return false;
    const r = route.slice(4);
    const known = MEMBER_ROUTES[r];
    if (!known) throw fail(404, "There is no such route.");
    if (!known.includes(method)) throw fail(405, `Use ${known.join(" or ")}.`);
    if (method === "POST") checkOrigin(req);

    if (method === "POST" && r === "signin") {
      const body = await readJson(req);
      let target = null;
      if (body.change === true) target = auth(req, addr);
      return json(res, 200, await accounts.startSignin({ email: body.email, name: body.name, target, bearer: bearerOf(req), returnTo: body.return }, addr));
    }
    if (method === "POST" && r === "signin-complete") {
      const body = await readJson(req);
      return json(res, 200, accounts.completeSignin(body, bearerOf(req), addr));
    }
    if (method === "POST" && r === "push") {
      const body = await readJson(req, 8 * 1024);
      const bearer = bearerOf(req);
      if (bearer) auth(req, addr);
      const out = accounts.subscribeDevice({
        bearer,
        subscription: body.subscription,
        topics: body.topics,
        name: body.name,
        refresh: body.refresh === true,
        ua: req.headers["user-agent"],
        addr,
      });
      return json(res, 200, { ...accounts.pageView(out.token), deviceId: out.deviceId, created: out.created });
    }

    const token = auth(req, addr);
    if (method === "GET" && r === "account") return json(res, 200, accounts.pageView(token));
    if (method === "POST" && r === "account") return json(res, 200, accounts.update(token, await readJson(req)));
    if (method === "POST" && r === "topics") {
      const body = await readJson(req);
      accounts.setDeclaredTopics(token, body.topics);
      return json(res, 200, accounts.pageView(token));
    }
    if (method === "POST" && r === "push-remove") {
      const body = await readJson(req);
      const removed = accounts.removeDevice(token, {
        endpoint: typeof body.endpoint === "string" ? body.endpoint : null,
        deviceId: typeof body.deviceId === "string" ? body.deviceId : null,
      });
      return json(res, 200, { ...accounts.pageView(token), removed });
    }
    if (method === "POST" && r === "test") {
      await readJson(req);
      if (limiter.hit("test", token, 5, HOUR)) throw fail(429, "You have sent several test notifications this hour. Try again later.");
      const report = await delivery.toAccount(token, {
        title: `Test from ${ctx.siteName}`,
        body: "This is what notifications from this site look like.",
        url: ctx.accountUrl,
        tag: "test",
      });
      store.save();
      if (!report.delivered) throw fail(409, "Nothing could be sent: turn on notifications on a device, or confirm an email address first.", { report });
      return json(res, 200, report);
    }
    if (method === "POST" && r === "delete") {
      const body = await readJson(req);
      if (body.confirm !== true) throw fail(400, 'Send { "confirm": true } to delete the account.');
      accounts.deleteAccount(token);
      return json(res, 200, { ok: true, deleted: true });
    }
    if (r.startsWith("admin/")) {
      if (!accounts.isAdmin(token)) throw fail(403, "Only an admin can do that. Admins sign in with an address on the site's admin list.");
      if (method === "GET" && r === "admin/overview") return json(res, 200, overview());
      if (method === "POST" && r === "admin/send") {
        const body = await readJson(req, 32 * 1024);
        if (!topics.has(body.topic)) throw fail(400, "Choose one of the site's topics.");
        // Answers once the send is logged; it runs in the background.
        const out = await delivery.submit({
          target: { topic: body.topic },
          input: body,
          channels: body.channels,
          at: body.at,
          idempotencyKey: body.idempotency_key,
          window: body.window,
          source: "admin",
          wait: false,
        });
        log.log(`community-notify: admin ${ref(token)} sent ${out.id} to topic ${body.topic}`);
        return json(res, out.duplicate ? 200 : 202, out);
      }
    }
    throw fail(404, "There is no such route.");
  }

  function overview() {
    let withEmail = 0,
      devices = 0,
      emailOff = 0;
    const perTopic = {};
    for (const [, a] of store.entries()) {
      if (a.emailVerified) withEmail++;
      if (a.emailOff) emailOff++;
      devices += a.devices.length;
      for (const t of a.topics) perTopic[t] = (perTopic[t] || 0) + 1;
    }
    return {
      accounts: store.size(),
      withEmail,
      emailOff,
      devices,
      topics: [...topics.values()].map((t) => ({ id: t.id, name: t.name, followers: perTopic[t.id] || 0 })),
      counters: store.counters(),
      recent: store.recentMessages(20).map((m) => {
        const v = delivery.view(m);
        return { id: v.id, status: v.status, source: v.source, target: v.target, title: v.title, at: v.at, stats: v.stats };
      }),
    };
  }

  // --- unsubscribe links from email footers: GET shows a button, POST acts
  // (a form post, or a mail app's RFC 8058 one-click POST). ---
  async function unsubscribeRoute(req, res, url, addr) {
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") throw fail(405, "Use GET or POST.");
    if (limiter.hit("unsubscribe-ip", addr, 300, HOUR)) return pages.simplePage(res, 429, "Too many tries", "Wait a little and try again.");
    const u = url.searchParams.get("u") || "";
    const topic = url.searchParams.get("t");
    const token = store.findByUnsub(u);
    if (!token || (topic != null && !validTopicId(topic)))
      return pages.simplePage(res, 404, "Link not valid", "This unsubscribe link is not valid any more. You can change what you get on your account page.", `<p><a href="${ctx.prefix}">Your account</a></p>`);
    const label = topic ? ctx.topicName(topic) : null;
    if (req.method !== "POST") {
      const what = topic ? `Stop "${label}" notifications from ${ctx.siteName}?` : `Stop all email from ${ctx.siteName}?`;
      return pages.unsubscribeForm(res, `${ctx.prefix}unsubscribe?${url.searchParams.toString()}`, what);
    }
    await readRaw(req, 4096).catch(() => null);
    const a = store.get(token);
    if (topic) a.topics = a.topics.filter((t) => t !== topic);
    else a.emailOff = true;
    a.updated = Date.now();
    store.save();
    log.log(`community-notify: account ${ref(token)} unsubscribed${topic ? ` from ${topic}` : " from all email"}`);
    return pages.simplePage(
      res,
      200,
      "You are unsubscribed",
      topic ? `You will not get "${label}" notifications any more.` : `You will not get email from ${ctx.siteName} any more, except sign-in emails you ask for.`,
      `<p><a href="${ctx.prefix}">Changed your mind? Your account</a></p>`,
    );
  }

  // --- the embed widget, from a site on embedOrigins. Proof of a device is
  // its subscription's auth secret, which only that browser holds. ---
  async function embedRoute(req, res, r, addr) {
    const origin = req.headers.origin;
    const allowed = origin && (embedOrigins.has(origin) || sameOrigin(origin));
    if (!allowed && !(development && !origin)) throw fail(403, "This website may not use the notification widget here.");
    const cors = corsHeaders(req);
    if (req.method !== "POST") throw fail(405, "Use POST.");
    const body = await readJson(req, 8 * 1024);
    if (r === "subscribe") {
      const wanted = body.topics == null ? [] : body.topics;
      const out = accounts.subscribeDevice({
        bearer: null,
        subscription: body.subscription,
        topics: wanted,
        refresh: body.refresh === true,
        ua: req.headers["user-agent"],
        addr,
        quietWelcome: body.refresh === true,
        embed: true,
      });
      return json(res, 200, { ok: true, deviceId: out.deviceId, topics: store.get(out.token).topics.filter((t) => topics.has(t)) }, cors);
    }
    const endpoint = typeof body.endpoint === "string" ? body.endpoint : null;
    const holder = accounts.holderByProof(endpoint, body.auth);
    if (r === "status") {
      if (limiter.hit("embed-status", addr, 300, HOUR)) throw fail(429, "Too many tries. Wait a little and try again.");
      const a = holder && store.get(holder);
      return json(res, 200, { subscribed: !!a, topics: a ? a.topics.filter((t) => topics.has(t)) : [] }, cors);
    }
    if (r === "unsubscribe") {
      if (!holder) return json(res, 200, { ok: true, subscribed: false, topics: [] }, cors);
      const a = store.get(holder);
      if (Array.isArray(body.topics) && body.topics.length) {
        const drop = new Set(body.topics.map(String));
        a.topics = a.topics.filter((t) => !drop.has(t));
      }
      const left = a.topics.filter((t) => topics.has(t));
      // No topics left (or no list given): the device leaves. A device-only
      // account with nothing left is deleted.
      if (!Array.isArray(body.topics) || !body.topics.length || !left.length) {
        store.removeDevices(holder, (d) => d.endpoint === endpoint);
        if (!a.emailVerified && !a.devices.length) store.remove(holder);
      }
      store.save();
      const still = store.get(holder);
      return json(res, 200, { ok: true, subscribed: !!(still && still.devices.some((d) => d.endpoint === endpoint)), topics: still ? left : [] }, cors);
    }
    throw fail(404, "There is no such route.");
  }

  // --- the server API (API keys) ---
  async function serviceRoute(req, res, r, addr) {
    const key = keyring.check(req.headers.authorization);
    if (!key) {
      if (limiter.hit("bad-key", addr, 120, HOUR)) throw fail(429, "Too many tries. Wait a little and try again.");
      throw fail(401, "This route needs an API key: Authorization: Bearer cnk_...");
    }
    if (limiter.hit("api-key", key.name, 1200, 60e3)) throw fail(429, "This key is sending too fast: at most 1200 requests a minute.");
    const source = "api:" + key.name;
    const method = req.method;
    if (method === "GET" && r === "topics") {
      const counts = {};
      for (const [, a] of store.entries()) for (const t of a.topics) counts[t] = (counts[t] || 0) + 1;
      return json(res, 200, {
        topics: [...topics.values()].map((t) => ({ id: t.id, name: t.name, description: t.description || "", followers: counts[t.id] || 0 })),
      });
    }
    if (method === "POST" && r === "send") {
      const body = await readJson(req, 64 * 1024);
      const targets = ["account", "email", "topic"].filter((k) => body[k] != null && body[k] !== "");
      if (targets.length !== 1) throw fail(400, 'Send to exactly one of "account", "email" or "topic".');
      let target;
      if (body.topic != null) {
        if (!validTopicId(body.topic)) throw fail(400, "That is not a valid topic id.");
        target = { topic: body.topic };
      } else if (body.email != null) {
        const email = normalEmail(body.email);
        const token = email && store.findByEmail(email);
        if (!token) throw fail(404, "No account has that verified email address.");
        target = { account: token };
      } else {
        if (!validToken(body.account) || !store.get(body.account)) throw fail(404, "No account has that id.");
        target = { account: body.account };
      }
      // One account: answered with the result. A topic may be thousands of
      // members: answered at once (202), sent in the background.
      const out = await delivery.submit({
        target,
        input: body,
        channels: body.channels,
        at: body.at,
        idempotencyKey: body.idempotency_key,
        window: body.window,
        source,
        wait: !target.topic,
      });
      return json(res, !out.duplicate && (out.status === "scheduled" || out.status === "sending") ? 202 : 200, out);
    }
    const msg = /^messages\/(m_[A-Za-z0-9_-]{1,40})$/.exec(r);
    if (msg && method === "GET") {
      const m = delivery.get(msg[1], source);
      if (!m) throw fail(404, "No message with that id was sent with this key.");
      return json(res, 200, m);
    }
    if (msg && method === "DELETE") {
      const m = delivery.cancel(msg[1], source);
      if (!m) throw fail(404, "No message with that id was sent with this key.");
      if (m.status !== "cancelled") throw fail(409, `That message is already ${m.status}; only a scheduled one can be cancelled.`);
      return json(res, 200, m);
    }
    if (method === "POST" && r === "account") {
      // Look an account up by its id: for a site in another process that
      // lets members sign in here and sends their id along.
      const body = await readJson(req);
      const a = validToken(body.token) ? accounts.hostView(body.token) : null;
      if (!a) throw fail(404, "No account has that id.");
      return json(res, 200, a);
    }
    if (method === "POST" && r === "subscriptions") {
      const body = await readJson(req);
      if (!validToken(body.account) || !store.get(body.account)) throw fail(404, "No account has that id.");
      if (!validTopicId(body.topic)) throw fail(400, "That is not a valid topic id.");
      if (body.subscribed === false) accounts.unsubscribe(body.account, body.topic);
      else accounts.subscribe(body.account, body.topic);
      return json(res, 200, { account: body.account, topic: body.topic, subscribed: body.subscribed !== false });
    }
    throw fail(404, "There is no such route.");
  }

  return { handle, overview, bearerOf };
}

module.exports = { createRoutes };
