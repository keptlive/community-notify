// community-notify client: sign-in state and notifications for any page on
// the same site. Load it with
//   <script src="/public/notify/client.js"></script>
// and use window.CommunityNotify (see docs/integration.md).
//
// The account is kept in localStorage under the site's storage key as
// {"accountId": "<id>"}; other scripts on the site read the same key and
// send the id as "Authorization: Bearer <id>".
(function () {
  "use strict";
  var C = "__COMMUNITY_NOTIFY_CONFIG__";
  var KEY = C.storageKey;
  var PUSH_KEY = KEY + ".push"; // { accountId, deviceId } while this device has notifications on
  var listeners = [];

  function read(k) {
    try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; }
  }
  function write(k, v) {
    try {
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(v));
      return true;
    } catch (e) { return false; }
  }
  function token() {
    var a = read(KEY);
    return a && typeof a.accountId === "string" ? a.accountId : null;
  }
  function changed(account) {
    listeners.forEach(function (fn) { try { fn(account || null); } catch (e) {} });
    try { document.dispatchEvent(new CustomEvent("community-notify:change", { detail: { account: account || null } })); } catch (e) {}
  }
  function setToken(t) {
    var old = token();
    if (t) write(KEY, { accountId: t }); else write(KEY, null);
    if (old && old !== t) write(PUSH_KEY, null);
  }

  // JSON to and from the module's API. Errors carry .status and the server's
  // own sentence in .message.
  function api(route, body, method) {
    var headers = {};
    var t = token();
    if (t) headers.Authorization = "Bearer " + t;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(C.prefix + "api/" + route, {
      method: method || (body !== undefined ? "POST" : "GET"),
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      cache: "no-store",
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var err = new Error(data.error || "Something went wrong (" + r.status + "). Please try again.");
          err.status = r.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    }, function () {
      var err = new Error("Could not reach the site. Check your connection and try again.");
      err.status = 0;
      throw err;
    });
  }

  function account() {
    if (!token()) return Promise.resolve(null);
    return api("account").then(function (a) { return a; }, function (e) {
      if (e.status === 401) { setToken(null); changed(null); return null; }
      throw e;
    });
  }
  // Keep what the server sent back after any call that returns the account.
  function adopt(a) {
    if (a && a.accountId) {
      var f = read(PUSH_KEY);
      setToken(a.accountId);
      // A device-only account folded into this one: its device came along.
      if (f && a.devices && a.devices.some(function (d) { return d.id === f.deviceId; }))
        write(PUSH_KEY, { accountId: a.accountId, deviceId: f.deviceId });
      changed(a);
    }
    return a;
  }

  // --- email sign-in ---
  // back: a path on this site (like "/calendar") for the emailed link to
  // carry, so the account page can offer the way back. Optional.
  function signin(email, name, back) {
    var body = { email: email, name: name || "" };
    if (back) body.return = back;
    return api("signin", body);
  }
  function changeEmail(email, back) {
    var body = { email: email, change: true };
    if (back) body.return = back;
    return api("signin", body);
  }
  function complete(proof) {
    var before = token(), f = read(PUSH_KEY);
    var hadPush = !!(before && f && f.accountId === before);
    return api("signin-complete", proof).then(function (r) {
      if (r.accountId) {
        adopt(r);
        // This browser had notifications on for the account it was signed in
        // to before, and they did not come along: hand the subscription to
        // the new account (the server moves the device).
        if (hadPush && r.accountId !== before && !(r.devices || []).some(function (d) { return d.id === f.deviceId; })) {
          write(PUSH_KEY, { accountId: r.accountId, deviceId: f.deviceId });
          refreshPush();
        }
      }
      return r;
    });
  }

  // --- this browser ---
  var platform = (function () {
    var ua = navigator.userAgent;
    var ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var ipad = /iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var installed = navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
    var capable = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    // The browser inside another app (Instagram, Facebook, the Google app)
    // has no Add to Home Screen. Real iOS browsers all carry "Safari/".
    var inApp = ios && !installed && (!/Safari\//.test(ua) || /FBAN|FBAV|Instagram|musical_ly|Bytedance|\bGSA\/|LinkedInApp|Snapchat|Pinterest|MicroMessenger/.test(ua));
    var v = ua.match(/Version\/(\d+)\.(\d+)/) || ua.match(/OS (\d+)_(\d+)/);
    var iosOld = ios && !!v && (+v[1] < 16 || (+v[1] === 16 && +v[2] < 4));
    var browser = /CriOS/.test(ua) ? "chrome-ios" : /FxiOS/.test(ua) ? "firefox-ios" : /EdgiOS/.test(ua) ? "edge-ios"
      : /SamsungBrowser/.test(ua) ? "samsung" : /Firefox\//.test(ua) ? "firefox"
      : /Chrome\/|Chromium/.test(ua) ? "chrome" : /Safari\//.test(ua) ? "safari" : "other";
    return { ios: ios, ipad: ipad, android: /Android/.test(ua), installed: installed, capable: capable, inApp: inApp, iosOld: iosOld, browser: browser };
  })();

  // What this browser can do, before asking anything:
  //   "ready"   notifications work here in a tap
  //   "denied"  notifications are blocked for this site
  //   "ios"     iPhone or iPad not opened from the Home Screen (or too old)
  //   "inapp"   iPhone or iPad inside another app's browser
  //   "none"    no notifications here, or the site has push turned off
  var worker = null;
  function pushState() {
    if (!C.push || !C.publicKey) return Promise.resolve("none");
    if (!platform.capable) return Promise.resolve(platform.ios ? (platform.inApp ? "inapp" : "ios") : "none");
    // The worker is registered once. The permission is read every time, so
    // a member who unblocks the site sees it without a reload.
    if (!worker) worker = navigator.serviceWorker.register(C.serviceWorker.url, { scope: C.serviceWorker.scope }).then(function () { return true; }, function () { return false; });
    return worker.then(function (ok) { return !ok ? "none" : Notification.permission === "denied" ? "denied" : "ready"; });
  }

  var BLOCKED = {}; // subscribe() was refused although the permission reads "granted"
  function keyBytes(b64u) {
    var b64 = b64u.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    return Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
  }
  function sameKey(buf, bytes) {
    if (!buf) return true;
    var a = new Uint8Array(buf);
    if (a.length !== bytes.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== bytes[i]) return false;
    return true;
  }
  function registration() {
    return navigator.serviceWorker.register(C.serviceWorker.url, { scope: C.serviceWorker.scope })
      .then(function () { return navigator.serviceWorker.getRegistration(C.serviceWorker.scope); })
      .then(function (reg) { return reg || navigator.serviceWorker.ready; });
  }
  // Asks for permission if needed and returns this browser's subscription,
  // or { denied: true } / { dismissed: true }. Call it straight from a tap:
  // Safari only asks inside one.
  function subscription(askPermission) {
    var perm = askPermission
      ? new Promise(function (resolve) {
          var p = Notification.requestPermission(resolve);
          if (p && p.then) p.then(resolve);
        })
      : Promise.resolve(Notification.permission);
    return perm.then(function (p) {
      if (p === "denied") return { denied: true };
      if (p !== "granted") return { dismissed: true };
      var bytes = keyBytes(C.publicKey), reg;
      return registration().then(function (r) {
        reg = r;
        return reg.pushManager.getSubscription();
      }).then(function (sub) {
        // Made with another key (the site's key changed): start over.
        if (sub && !sameKey(sub.options && sub.options.applicationServerKey, bytes)) {
          return sub.unsubscribe().catch(function () {}).then(function () { return null; });
        }
        return sub;
      }).then(function (sub) {
        return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes }).catch(function (e) {
          // Blocked after all (a device or company setting the permission
          // question does not show): the same as "denied".
          if (e && e.name === "NotAllowedError") return BLOCKED;
          // Permission was given, but the browser could not sign up with
          // its own notification service: Brave on a computer with that
          // service switched off, a phone without Google services, a
          // network that blocks it. The browser's own words ("Registration
          // failed - push service not available") help nobody, so say what
          // happened and what to do.
          var err = new Error("Notifications could not be turned on: this browser could not reach its notification service. " +
            (navigator.brave && !platform.android && !platform.ios ? "In Brave, open Settings, then Privacy and security, switch on \"Use Google services for push messaging\", and try again."
              : "Check your connection and try again, or use another browser.") +
            (C.email ? " Email works in the meantime." : ""));
          err.code = "push-unavailable";
          err.detail = e && e.message ? String(e.message) : "";
          throw err;
        });
      }).then(function (sub) { return sub === BLOCKED ? { denied: true } : { subscription: sub.toJSON() }; });
    });
  }

  // Turns notifications on for this device. Without an account it makes a
  // device-only one. Resolves the account, or { denied } / { dismissed }.
  function enablePush(opts) {
    opts = opts || {};
    var again = false;
    function send(got) {
      if (!got.subscription) return got;
      var body = { subscription: got.subscription };
      if (opts.topics) body.topics = opts.topics;
      if (opts.name) body.name = opts.name;
      return api("push", body).then(function (a) {
        adopt(a);
        write(PUSH_KEY, { accountId: a.accountId, deviceId: a.deviceId });
        return a;
      }, function (e) {
        // This browser's subscription belongs to an account with an email
        // (someone signed out here, or this browser lost its storage). The
        // server never hands that account to a browser without its email:
        // start this browser over with a new subscription.
        if (e.status !== 409 || !e.data || !e.data.held || again) throw e;
        again = true;
        return registration().then(function (reg) { return reg.pushManager.getSubscription(); })
          .then(function (sub) { return sub && sub.unsubscribe(); })
          .then(function () { return subscription(false); })
          .then(send);
      });
    }
    return subscription(true).then(send);
  }
  function disablePush() {
    var reg;
    return pushState().then(function (s) {
      if (s === "none" || s === "ios" || s === "inapp") return null;
      return navigator.serviceWorker.getRegistration(C.serviceWorker.scope).then(function (r) {
        reg = r;
        return r && r.pushManager.getSubscription();
      });
    }).then(function (sub) {
      var done = token() && sub ? api("push-remove", { endpoint: sub.endpoint }).catch(function () {}) : Promise.resolve();
      return done.then(function (a) {
        write(PUSH_KEY, null);
        if (sub) return sub.unsubscribe().catch(function () {}).then(function () { return a; });
        return a;
      });
    });
  }
  // True when this device has notifications on for the signed-in account.
  function pushOn() {
    var f = read(PUSH_KEY);
    return !!(f && f.accountId === token() && "Notification" in window && Notification.permission === "granted");
  }
  function deviceId() {
    var f = read(PUSH_KEY);
    return f && f.accountId === token() ? f.deviceId : null;
  }
  // On page load: hand the site this browser's subscription again, quietly,
  // so changed keys and a dropped device heal on their own.
  function refreshPush() {
    if (!pushOn()) return Promise.resolve(null);
    return pushState().then(function (s) {
      if (s !== "ready") { write(PUSH_KEY, null); return null; }
      return subscription(false).then(function (got) {
        if (!got.subscription) { write(PUSH_KEY, null); return null; }
        return api("push", { subscription: got.subscription, refresh: true }).then(function (a) {
          write(PUSH_KEY, { accountId: a.accountId, deviceId: a.deviceId });
          return a;
        });
      });
    }).catch(function (e) {
      if (e && (e.status === 410 || e.status === 401)) write(PUSH_KEY, null);
      return null;
    });
  }

  function signOut() {
    return disablePush().catch(function () {}).then(function () {
      setToken(null);
      write(PUSH_KEY, null);
      changed(null);
    });
  }

  // Where the account page is, with a way back to this page.
  function accountUrl(back) {
    var u = C.prefix;
    if (back !== false) u += "?return=" + encodeURIComponent(location.pathname + location.search);
    return u;
  }

  window.CommunityNotify = {
    config: C,
    platform: platform,
    token: token,
    setToken: function (t) { setToken(t); changed(null); },
    api: api,
    account: account,
    adopt: adopt,
    signin: signin,
    changeEmail: changeEmail,
    complete: complete,
    pushState: pushState,
    enablePush: enablePush,
    disablePush: disablePush,
    refreshPush: refreshPush,
    pushOn: pushOn,
    deviceId: deviceId,
    signOut: signOut,
    accountUrl: accountUrl,
    onChange: function (fn) { listeners.push(fn); },
  };
})();
