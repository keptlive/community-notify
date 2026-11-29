"use strict";
// Member accounts. No passwords: an account is an opaque random id that the
// member's browser keeps, and that id is the credential. Ways in:
//
//   * Email: ask for a sign-in email, then tap its link or type its 6-digit
//     code on the page that asked. An address with no account yet gets one
//     when the link or code is used: one way in for everyone. Both work once,
//     for 15 minutes; five wrong codes end the request.
//   * One tap on "Turn on notifications": an account with only this device
//     (no email). When that same browser later signs in with an email, its
//     device-only account folds into the email account, devices and topics
//     included. Only the browser that ASKED for the email can fold in: a
//     link forwarded to someone else never takes their account along.
//
// An email address counts only once its owner has used a link or code sent
// to it ("verified"). Notifications by email go only to verified addresses.
// Pending sign-ins live in memory: a restart only means asking again.
const crypto = require("node:crypto");
const { sha256, safeEqual, cleanText, normalEmail, validToken, validTopicId, safeReturn, encodeParam, ref, fail } = require("./util");
const pushLib = require("./push");
const mail = require("./mail");

const SIGNIN_TTL = 15 * 60e3;
const CODE_TRIES = 5;
const MAX_PENDING = 10000;
// Wrong codes for one address in a day: from one connection, and from all of
// them together (so a stranger cannot lock the owner out from one place).
const WRONG_CODES_PER_ADDR = 10;
const WRONG_CODES_ALL = 30;
const HOUR = 3600e3,
  DAY = 86400e3;

const deviceIdOf = (endpoint) => crypto.createHash("sha256").update(endpoint).digest("base64url").slice(0, 12);

function createAccounts(ctx) {
  const { store, mailer, limiter, siteName, baseUrl, accountUrl, admins, topics, delivery, log, options } = ctx;
  const pending = new Map(); // request id -> { accountId, target, email, name, tokenHash, code, created, tries }
  const signupsOpen = () => (typeof options.signups === "function" ? options.signups() !== false : options.signups !== false);
  const defaultTopics = () => [...topics.values()].filter((t) => t.default).map((t) => t.id);
  // Site-wide caps an hour, whoever asks: they bound what a flood from many
  // addresses can cost (mail reputation, the size of the data file).
  const limits = options.limits || {};
  const cap = (name, fallback) => (Number.isFinite(limits[name]) && limits[name] > 0 ? limits[name] : fallback);
  const SIGNIN_EMAILS_PER_HOUR = cap("signinEmailsPerHour", 300);
  const NEW_ACCOUNTS_PER_HOUR = cap("newAccountsPerHour", 300);
  function newAccountAllowed() {
    if (limiter.hit("new-account-all", "*", NEW_ACCOUNTS_PER_HOUR, HOUR)) {
      log.error("community-notify: the hourly cap on new accounts was reached (options.limits.newAccountsPerHour)");
      throw fail(503, "A lot of people are signing up right now. Please try again in a few minutes.");
    }
  }
  const isDeviceOnly = (token) => {
    const a = validToken(token) ? store.get(token) : null;
    return !!(a && !a.emailVerified);
  };

  // --- views ---
  // What the host application sees (members.getAccount). The email appears
  // only once verified; endpoints and keys never leave the module.
  function hostView(token) {
    const a = store.get(token);
    if (!a) return null;
    const v = {
      name: a.name || "",
      emailVerified: !!a.emailVerified,
      emailOff: !!a.emailOff,
      devices: a.devices.map((d) => ({ id: d.id, platform: d.platform, created: new Date(d.created).toISOString() })),
      topics: a.topics.slice(),
      prefer: a.prefer,
      admin: isAdminAccount(a),
      created: new Date(a.created).toISOString(),
    };
    if (a.emailVerified && a.email) v.email = a.email;
    return v;
  }
  // What the member's own browser sees, with its credential. (The page knows
  // which device is its own: client.js keeps that device's id.)
  function pageView(token) {
    const v = hostView(token);
    if (!v) return null;
    v.accountId = token;
    return v;
  }

  const isAdminAccount = (a) => !!(a && a.emailVerified && a.email && admins.has(a.email));
  const isAdmin = (token) => isAdminAccount(store.get(token));

  // Expired sign-ins go, and so do device-only accounts left with no device
  // and no host data for a day: nothing can reach them, and nobody can sign
  // in to them.
  function prune(now = Date.now()) {
    for (const [id, s] of pending) if (now - s.created > SIGNIN_TTL) pending.delete(id);
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  }
  function pruneAccounts(now = Date.now()) {
    let n = 0;
    for (const [id, a] of [...store.entries()])
      if (!a.emailVerified && !a.devices.length && !Object.keys(a.data).length && now - (a.updated || a.created) > DAY) {
        store.remove(id);
        n++;
      }
    if (n) store.save();
    return n;
  }
  function findByToken(token) {
    const h = sha256(token);
    for (const [id, s] of pending) if (safeEqual(s.tokenHash, h)) return [id, s];
    return [null, null];
  }

  // --- sign in, sign up, change email ---
  // target: an account id when a signed-in member is changing their address.
  // bearer: the asking browser's own account. A device-only one is noted, so
  // that it folds in when this same browser finishes the sign-in.
  async function startSignin({ email: raw, name: rawName, target, bearer, returnTo }, addr) {
    if (!mailer.enabled) throw fail(503, "Email is not set up on this site, so sign-in by email is off. Turn on notifications on this device instead.");
    const email = normalEmail(raw);
    if (!email) throw fail(400, "Please enter a valid email address.");
    if (limiter.hit("signin-ip", addr, 60, HOUR)) throw fail(429, "Too many tries. Wait a little and try again.");
    prune();
    const name = cleanText(rawName, 60, true);
    let accountId = null;
    let taken = false;
    if (target) {
      const targetAccount = store.get(target);
      if (!targetAccount) throw fail(401, "Your account was not found. Sign in again.");
      if (targetAccount.emailVerified && targetAccount.email === email) throw fail(409, `${email} is already the address on your account.`);
      if (limiter.hit("change-account", target, 5, HOUR)) throw fail(429, "You have asked for several confirmation emails this hour. Use the newest one, or try again later.");
      // Whether another account has the address is told to the address, by
      // email, never to the asker: the page must not show who is a member.
      const owner = store.findByEmail(email);
      taken = !!(owner && owner !== target);
    } else {
      accountId = store.findByEmail(email);
      // A sign-in never fails quietly, and the page names the address it
      // sent to, so a typo shows. (While sign-ups are paused this tells
      // whether an address has an account; see docs/security.md.)
      if (!accountId && !signupsOpen()) throw fail(403, `No account uses ${email}, and new sign-ups are paused right now.`);
    }
    // At most 5 emails an hour to one address, however many connections ask.
    if (limiter.hit("signin-addr", email, 5, HOUR))
      throw fail(429, "We have sent several emails to that address this hour. Use the newest one, or try again later.");
    if (limiter.hit("signin-all", "*", SIGNIN_EMAILS_PER_HOUR, HOUR)) {
      log.error("community-notify: the hourly cap on sign-in emails was reached (options.limits.signinEmailsPerHour)");
      throw fail(503, "This site is sending a lot of sign-in emails right now. Please try again in a few minutes.");
    }

    const id = crypto.randomBytes(16).toString("base64url");
    const after = "If you did not ask for this, ignore this email. Nothing changes.";
    if (taken) {
      // Looks the same to the asker as any other change; no code will work.
      const sent = await mailer.send({
        to: email,
        subject: `Your email on ${siteName}`,
        text: `Someone asked to use this address for another ${siteName} account. It already has its own account, so nothing changed.\n\nTo use your account, sign in with this address at ${accountUrl}\n\n${after}\n\n--\n${siteName} · ${baseUrl}`,
        html: mail.shell({
          siteName,
          baseUrl,
          heading: "Nothing changed",
          bodyHtml:
            mail.paragraphs(`Someone asked to use this address for another ${siteName} account. It already has its own account, so nothing changed.`) +
            mail.button("Sign in", accountUrl) +
            mail.small(after),
        }),
      });
      if (!sent) throw fail(502, "We could not send the email just now. Please try again shortly.");
      return { ok: true, id, email };
    }
    const token = crypto.randomBytes(24).toString("base64url");
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const kind = target ? "confirm" : "signin";
    const requester = !target && isDeviceOnly(bearer) ? bearer : null;
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    pending.set(id, { kind, accountId, target: target || null, requester, email, name, tokenHash: sha256(token), code, created: Date.now(), tries: 0 });
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    // The token is in the fragment (#), which a browser never sends to a
    // server, a proxy log or another site's Referer.
    // The page a member came from rides along, so the account page can
    // offer the way back after the link is opened (in a new tab, or on
    // another device). A path on this site only; the page checks it again.
    const back = safeReturn(returnTo);
    const link = `${accountUrl}${back ? "?return=" + encodeParam(back) : ""}#${kind}=${token}`;
    let subject, heading, intro, codeNote;
    if (target) {
      // No account name in this email: the asker chooses it, and it must not
      // be able to talk the reader into confirming.
      subject = `Confirm your email for ${siteName}`;
      heading = "Use this email address?";
      intro = `Someone signed in to ${siteName} asked to use this address for their account. If that was you, open the link in the same browser where you asked, or type the code there.`;
      codeNote = "Or type this code on the page where you asked:";
    } else {
      const acct = accountId && store.get(accountId);
      subject = `Sign in to ${siteName}`;
      heading = acct ? `Welcome back${acct.name ? ", " + acct.name : ""}` : "Welcome";
      intro = acct
        ? `Tap to sign back in to ${siteName}. Your settings come with you.`
        : `Tap to sign in to ${siteName}. This sets up your account. No password, ever.`;
      codeNote = "Or type this code on the page where you asked:";
    }
    const tail = `Both work once, for 15 minutes. ${after}`;
    const sent = await mailer.send({
      to: email,
      subject,
      text: `${heading}.\n\n${intro}\n\n${link}\n\n${codeNote} ${spaced}\n\n${tail}\n\n--\n${siteName} · ${baseUrl}`,
      html: mail.shell({
        siteName,
        baseUrl,
        heading,
        bodyHtml:
          mail.paragraphs(intro) +
          mail.button(target ? "Confirm this address" : "Sign in", link) +
          mail.small(codeNote) +
          `<div style="font-size:26px;font-weight:700;letter-spacing:4px;color:#1f2937;font-family:Menlo,Consolas,monospace;">${spaced}</div>` +
          mail.small(tail),
      }),
    });
    if (!sent) {
      pending.delete(id);
      log.error(`community-notify: sign-in email for ${target ? "an address change" : accountId ? `account ${ref(accountId)}` : "a new address"} failed`);
      throw fail(502, "We could not send the email just now. Please try again shortly.");
    }
    return { ok: true, id, email };
  }

  // { token, kind } from the emailed link, or { id, code } typed on the page
  // that asked. { token, kind, peek: true } only says which address a link
  // is for, so the page can show it before the member taps (nothing is used
  // up). `bearer` is the completing browser's own account.
  //
  //   * A sign-in signs the completing browser in. A device-only account
  //     folds in only when it is the one that asked (same browser): a
  //     forwarded link never takes the reader's account along.
  //   * A change of address completes only in the browser of the account
  //     that asked, by link or code: nobody can tap a link from someone
  //     else's request and hand them their address.
  function completeSignin(body, bearer, addr) {
    if (limiter.hit("complete-ip", addr, 120, HOUR)) throw fail(429, "Too many tries. Wait a little and try again.");
    prune();
    let id, s, via;
    if (typeof body.token === "string" && body.token) {
      via = "link";
      [id, s] = findByToken(body.token);
      // One kind per link: a change link can never pass as a sign-in link.
      if (!s || body.kind !== s.kind) throw fail(410, "That link has expired or was already used. Ask for a new email.");
      if (body.peek === true) return { kind: s.kind, email: s.email };
    } else {
      via = "code";
      id = typeof body.id === "string" ? body.id : "";
      s = pending.get(id);
      const code = String(body.code ?? "").replace(/\D/g, "");
      if (!s) throw fail(410, "That request has expired or was already used. Ask for a new email.");
      const mine = s.email + "\0" + addr;
      if (limiter.hit("wrong-code", mine, WRONG_CODES_PER_ADDR, DAY) || limiter.hit("wrong-code-all", s.email, WRONG_CODES_ALL, DAY)) {
        pending.delete(id);
        throw fail(429, "Too many wrong codes for this address today. Use the link in the email instead.");
      }
      if (++s.tries > CODE_TRIES) {
        pending.delete(id);
        throw fail(429, "Too many wrong codes. Ask for a new email.");
      }
      const ok = code.length === 6 && safeEqual(code, s.code);
      if (!ok) throw fail(400, "That code did not work. Check the email, or ask for a new one.");
      // A right code doesn't count against the day's allowance.
      limiter.undo("wrong-code", mine);
      limiter.undo("wrong-code-all", s.email);
    }

    if (s.target) {
      // Changing the address on a signed-in account: only there.
      if (bearer !== s.target)
        throw fail(409, "Open this link in the browser where you asked to change your address, or type the code from the email there.");
      pending.delete(id);
      const target = store.get(s.target);
      if (!target) throw fail(410, "That account no longer exists.");
      const owner = store.findByEmail(s.email);
      if (owner && owner !== s.target) throw fail(409, `${s.email} already has its own account. Sign out, then sign in with that address.`);
      store.setEmail(s.target, s.email);
      target.emailOff = false;
      store.save();
      log.log(`community-notify: account ${ref(s.target)} confirmed a new email (${via})`);
      return { ...pageView(s.target), confirmed: true };
    }

    pending.delete(id);
    // The asking browser's device-only account, when this is that browser.
    const requester = s.requester && bearer === s.requester && isDeviceOnly(bearer) ? bearer : null;
    let accountId = s.accountId && store.get(s.accountId) ? s.accountId : null;
    let isNew = false;
    if (accountId && store.get(accountId).email !== s.email) throw fail(410, "That account has changed since the email was sent. Ask for a new one.");
    if (!accountId) {
      // A new address, now proven. An account may have taken it since the
      // email went out (another tab): that one. If not, the asking browser's
      // device-only account takes the address, or a new account starts.
      accountId = store.findByEmail(s.email);
      if (!accountId) {
        if (!signupsOpen()) throw fail(403, "New sign-ups are paused right now.");
        isNew = true;
        if (requester) accountId = requester;
        else {
          newAccountAllowed();
          accountId = store.create({ name: s.name, topics: defaultTopics() });
        }
        store.setEmail(accountId, s.email);
        const a = store.get(accountId);
        if (s.name && !a.name) a.name = s.name;
      }
    }
    let folded = false;
    if (requester && requester !== accountId) folded = store.merge(accountId, requester);
    store.save();
    log.log(`community-notify: account ${ref(accountId)} signed in (${via}${isNew ? ", new address" : ""}${folded ? ", device account folded in" : ""})`);
    return { ...pageView(accountId), signedIn: true, isNew, folded };
  }

  // --- devices (Web Push subscriptions) ---
  // Adds this browser's subscription to an account: the bearer's, or the one
  // that already holds the subscription, or a new device-only account.
  // A subscription already on an account is only taken by the browser that
  // holds it: the same auth secret, which only that browser and this server
  // know (the push service never sees it).
  //
  // Without a bearer, a subscription held by an account WITH an email is not
  // handed back (409, held): on a shared browser that would be someone
  // else's account. The page then starts this browser over with a fresh
  // subscription. A device-only account is handed back: holding its one
  // subscription is all there is to it.
  //
  // embed: from the widget on another site. Its new accounts get only the
  // topics asked for (no defaults), so turning the widget off leaves nothing.
  function subscribeDevice({ bearer, subscription: raw, topics: wanted, name, refresh, ua, addr, quietWelcome, embed = false }) {
    const endpoint = raw && typeof raw === "object" ? pushLib.normalEndpoint(raw.endpoint) : null;
    const sub = endpoint ? { endpoint, keys: raw.keys } : null;
    if (!sub || !pushLib.validSubscription(sub)) throw fail(400, "This browser cannot receive notifications from this site. Try email instead.");
    // Check everything before changing anything.
    const chosen = wanted == null ? null : checkDeclared(wanted);
    if (limiter.hit("push-ip", addr, 120, HOUR)) throw fail(429, "Too many tries from this connection. Wait a little and try again.");
    if (bearer && !store.get(bearer)) throw fail(401, "Your account was not found. Sign in again.");
    const holder = store.findByEndpoint(endpoint);
    if (holder && holder !== bearer) {
      const held = store.get(holder).devices.find((d) => d.endpoint === endpoint);
      if (!held || !safeEqual(held.auth, sub.keys.auth)) throw fail(403, "This notification subscription belongs to another device.");
      if (!bearer && !embed && store.get(holder).emailVerified)
        throw fail(409, "This browser's notifications belong to an account with an email address. Sign in with that address, or start over on this device.", { held: true });
    }
    const deviceId = deviceIdOf(endpoint);
    let token = bearer || holder;
    if (token) {
      const a = store.get(token);
      // A device removed from the account page stays off when its browser
      // quietly re-sends; a tap on "Turn on" brings it back.
      if (a.removedDevices.includes(deviceId) && !holder) {
        if (refresh) throw fail(410, "Notifications were turned off for this device.");
        a.removedDevices = a.removedDevices.filter((x) => x !== deviceId);
      }
    }
    // The same browser, signed in to a different account now: the device
    // moves with it.
    if (holder && token !== holder) {
      store.removeDevices(holder, (d) => d.endpoint === endpoint);
      // A device-only account whose one browser moved on can never be used again.
      const old = store.get(holder);
      if (!old.emailVerified && !old.devices.length) store.remove(holder);
    }
    let created = false;
    if (!token) {
      if (!signupsOpen()) throw fail(403, "New sign-ups are paused right now.");
      if (limiter.hit("new-device-account", addr, 60, DAY)) throw fail(429, "That is a lot of new sign-ups from this connection today. Try again tomorrow.");
      newAccountAllowed();
      token = store.create({ name: cleanText(name, 60, true), topics: embed ? [] : defaultTopics() });
      created = true;
    }
    const a = store.get(token);
    const had = a.devices.find((d) => d.endpoint === endpoint);
    const isNew = !had;
    // A quiet refresh that changes nothing writes nothing.
    if (had && had.p256dh === sub.keys.p256dh && had.auth === sub.keys.auth && (!chosen || chosen.every((t) => a.topics.includes(t))))
      return { token, deviceId, created, isNew };
    store.addDevice(token, {
      id: deviceId,
      endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      platform: pushLib.platformOf(endpoint, ua),
    });
    if (chosen) a.topics = [...new Set([...a.topics, ...chosen])];
    store.save();
    if (isNew) {
      log.log(`community-notify: device ${deviceId} on ${created ? "new " : ""}account ${ref(token)}`);
      if (!quietWelcome) welcome(token, endpoint, created);
    }
    return { token, deviceId, created, isNew };
  }

  // A first notification: proof that it works, on the device. Not in the
  // same instant. A push service can take some seconds to know a
  // subscription it has just made: tried with a real Chrome, Google's
  // answered 410 "gone" for up to 15 seconds, and lost a message it had
  // accepted in the first instant. So the first try waits a moment
  // (welcomeAfter, milliseconds since the device was added), a failed try is
  // repeated, and "gone" is believed only once the device is older than
  // ctx.newDeviceGrace.
  const welcomeAfter = ctx.welcomeAfter && ctx.welcomeAfter.length ? ctx.welcomeAfter : [0];
  const welcomes = new Map(); // "account|endpoint" -> the one chain of tries for that device
  let stopped = false;
  function welcome(token, endpoint, created, attempt = 0, chain = null) {
    if (stopped) return;
    const key = token + "|" + endpoint;
    if (!chain) {
      // The same device added again while tries are still waiting: the old
      // chain ends here, so no device gets two.
      const old = welcomes.get(key);
      if (old) clearTimeout(old.timer);
      chain = { timer: null };
      welcomes.set(key, chain);
    }
    chain.timer = setTimeout(
      () => {
        chain.timer = null;
        welcomeNow(token, endpoint, created, attempt, chain)
          .catch((e) => log.error("community-notify: welcome push failed:", e.message))
          .then(() => {
            // Nothing more is planned for this chain: forget it.
            if (!chain.timer && welcomes.get(key) === chain) welcomes.delete(key);
          });
      },
      Math.max(0, welcomeAfter[attempt] - (attempt ? welcomeAfter[attempt - 1] : 0)),
    );
    if (chain.timer.unref) chain.timer.unref();
  }
  async function welcomeNow(token, endpoint, created, attempt, chain) {
    const device = () => {
      const a = store.get(token);
      return (a && a.devices.find((x) => x.endpoint === endpoint)) || null;
    };
    let d = device();
    if (!d || !ctx.push) return;
    const r = await ctx.push.send(d, {
      title: "Notifications are on",
      body: `You will get ${siteName} notifications on this device.`,
      url: accountUrl,
      tag: "welcome",
    });
    // While that was on its way the module may have been stopped, or the
    // device removed or added again: then this chain has no more to do, and
    // must not touch the accounts.
    if (stopped || welcomes.get(token + "|" + endpoint) !== chain) return;
    d = device();
    if (!d) return;
    if (r.ok) {
      store.bump("push_ok");
      store.save();
      return;
    }
    const gone = r.gone && Date.now() - (d.created || 0) >= ctx.newDeviceGrace;
    if (!gone && attempt + 1 < welcomeAfter.length) {
      log.log(`community-notify: welcome push to ${d.id}: the push service answered ${r.status}${r.gone ? " for a new device" : ""}; trying again`);
      return welcome(token, endpoint, created, attempt + 1, chain);
    }
    store.bump(gone ? "push_gone" : "push_failed");
    if (gone) {
      store.removeDevices(token, (x) => x.endpoint === endpoint);
      // A brand-new device-only account whose one device is gone can never
      // be reached: it goes too.
      const left = store.get(token);
      if (created && left && !left.emailVerified && !left.devices.length && !Object.keys(left.data).length) store.remove(token);
    }
    log.error(`community-notify: welcome push to ${d.id} failed: ${r.status} ${r.detail || ""}`);
    store.save();
  }
  // Drops the first notifications still waiting, and makes one that is on
  // its way change nothing (the process is stopping, or the host is about
  // to make the module again on the same folder).
  function stop() {
    stopped = true;
    for (const chain of welcomes.values()) clearTimeout(chain.timer);
    welcomes.clear();
  }
  function start() {
    stopped = false;
  }

  // Removes a device: this browser's (by endpoint) or one from the list.
  function removeDevice(token, { endpoint: rawEndpoint, deviceId }) {
    const a = store.get(token);
    if (!a) throw fail(401, "Your account was not found. Sign in again.");
    const endpoint = rawEndpoint ? pushLib.normalEndpoint(rawEndpoint) : null;
    const n = store.removeDevices(token, (d) => (endpoint && d.endpoint === endpoint) || (deviceId && d.id === deviceId));
    // Removed from another device's list: that browser's quiet refresh must
    // not bring it back.
    if (n && deviceId && !endpoint && !a.removedDevices.includes(deviceId)) a.removedDevices = [...a.removedDevices, deviceId].slice(-20);
    if (n) store.save();
    return n > 0;
  }

  // The proof for embed routes: the browser holds the subscription's auth secret.
  function holderByProof(rawEndpoint, auth) {
    const endpoint = pushLib.normalEndpoint(rawEndpoint);
    const holder = endpoint ? store.findByEndpoint(endpoint) : null;
    if (!holder) return null;
    const d = store.get(holder).devices.find((x) => x.endpoint === endpoint);
    return d && typeof auth === "string" && safeEqual(d.auth, auth) ? holder : null;
  }

  // --- topics ---
  // Browsers may only choose topics the site declares; the host application
  // may use any valid topic id (members.subscribe).
  function checkDeclared(list) {
    if (!Array.isArray(list)) throw fail(400, "topics is a list of topic ids.");
    const ids = [...new Set(list.map(String))];
    for (const t of ids) if (!topics.has(t)) throw fail(400, `There is no topic "${cleanText(t, 64, true)}" on this site.`);
    return ids;
  }
  // Replaces the member's choice among the declared topics; host topics stay.
  function setDeclaredTopics(token, list) {
    const ids = checkDeclared(list);
    const a = store.get(token);
    a.topics = [...a.topics.filter((t) => !topics.has(t)), ...ids];
    store.save();
  }
  function subscribe(token, topic) {
    const a = store.get(token);
    if (!a || !validTopicId(topic)) return false;
    if (!a.topics.includes(topic)) {
      a.topics.push(topic);
      store.save();
    }
    return true;
  }
  // One topic. (Clearing every topic is a separate, explicit call.)
  function unsubscribe(token, topic) {
    const a = store.get(token);
    if (!a || !validTopicId(topic)) return false;
    const before = a.topics.length;
    a.topics = a.topics.filter((t) => t !== topic);
    if (a.topics.length !== before) store.save();
    return true;
  }

  // --- profile ---
  // Checks every field first, then changes them all: a refused request
  // changes nothing.
  function update(token, body) {
    const a = store.get(token);
    if (!a) throw fail(401, "Your account was not found. Sign in again.");
    if ("prefer" in body && !delivery.PREFERENCES.includes(body.prefer)) throw fail(400, 'prefer is "auto", "push", "email" or "both".');
    // Keep at least one way back in: without an email, this browser's
    // storage would be the only key to the account.
    if (body.removeEmail === true && !a.devices.length)
      throw fail(400, "Keep your email, or turn on notifications on a device first. Without either, you could not sign in again.");
    if ("name" in body) a.name = cleanText(body.name, 60, true);
    if ("prefer" in body) a.prefer = body.prefer;
    if (body.emailOn === true) a.emailOff = false;
    if (body.emailOn === false) a.emailOff = true;
    if (body.removeEmail === true) store.setEmail(token, null);
    a.updated = Date.now();
    store.save();
    return pageView(token);
  }

  function deleteAccount(token) {
    const ok = store.remove(token);
    if (ok) {
      store.save();
      log.log(`community-notify: account ${ref(token)} deleted by its member`);
    }
    return ok;
  }

  return {
    start,
    stop,
    hostView,
    pageView,
    isAdmin,
    startSignin,
    completeSignin,
    subscribeDevice,
    removeDevice,
    holderByProof,
    setDeclaredTopics,
    subscribe,
    unsubscribe,
    update,
    deleteAccount,
    deviceIdOf,
    pendingCount: () => pending.size,
    prune,
    pruneAccounts,
  };
}

module.exports = { createAccounts, deviceIdOf };
