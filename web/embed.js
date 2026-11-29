// community-notify embed: a "Get notifications" button for another website
// (a news site, say) whose readers follow topics here.
//
//   <script src="https://notify.example.org/public/notify/embed.js"
//           data-topics="breaking,agendas" async></script>
//
// Push permission belongs to one origin. For readers to subscribe without
// leaving the page, and to see notifications under the site's own name, the
// site serves a service worker on its own origin with this one line:
//   importScripts('https://notify.example.org/public/notify/sw.js');
// (default path /sw.js; set data-sw="/path.js" for another). Without it, the
// button opens the hosted page on the notification site instead.
// The site must also be on the notification server's embedOrigins list.
//
// Options on the script tag: data-topics (comma-separated topic ids),
// data-label, data-label-on, data-sw, data-target="#selector" to use your own
// button. Script API: window.CommunityNotifyEmbed.subscribe(), .unsubscribe(),
// .state, and a "community-notify-embed:change" event on document.
(function () {
  "use strict";
  var C = "__COMMUNITY_NOTIFY_CONFIG__";
  var script = document.currentScript;
  var origin = C.baseUrl;
  var topics = String(script.getAttribute("data-topics") || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  var swPath = script.getAttribute("data-sw") || "/sw.js";
  var hosted = origin + C.prefix + (topics.length ? "?topic=" + encodeURIComponent(topics[0]) : "");
  var KEY = "community-notify-embed:" + origin + ":" + topics.join(",");
  var labels = { off: script.getAttribute("data-label") || "Get notifications", on: script.getAttribute("data-label-on") || "Notifications on" };
  var api = { state: "off", topics: topics, subscribe: subscribe, unsubscribe: unsubscribe };
  window.CommunityNotifyEmbed = api;
  var button, own = false;

  var store = {
    get: function () { try { return localStorage.getItem(KEY); } catch (e) { return null; } },
    set: function (v) { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) {} },
  };
  function keyBytes(s) {
    var b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    return Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
  }
  function post(route, body) {
    return fetch(origin + C.prefix + "api/embed/" + route, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || "community-notify: " + r.status);
        return d;
      });
    });
  }

  function setState(state) {
    api.state = state;
    if (button) {
      if (!own) button.textContent = state === "on" ? labels.on : state === "busy" ? "One moment..." : labels.off;
      button.disabled = state === "busy";
      button.setAttribute("aria-pressed", String(state === "on"));
    }
    document.dispatchEvent(new CustomEvent("community-notify-embed:change", { detail: { state: state, topics: topics } }));
  }

  // The site can receive pushes itself only if its service worker pulls in ours.
  var native = null;
  function canGoNative() {
    if (native) return native;
    native = (function () {
      var ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      var installed = navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
      if (!C.publicKey || !("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return Promise.resolve(false);
      if (ios && !installed) return Promise.resolve(false);
      return fetch(swPath, { cache: "no-store" }).then(function (r) {
        if (!r.ok || !/javascript/.test(r.headers.get("content-type") || "")) return false;
        return r.text().then(function (t) { return t.indexOf(origin + C.prefix + "sw.js") >= 0; });
      }).catch(function () { return false; });
    })();
    return native;
  }

  function sameKey(buf, bytes) {
    if (!buf) return true; // older browsers don't say; the server will refuse a wrong one
    var a = new Uint8Array(buf);
    if (a.length !== bytes.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== bytes[i]) return false;
    return true;
  }
  // This page's subscription, made with the notification server's key. One
  // made with another key belongs to something else on this site (its own
  // push, say): it is left alone, and the hosted page is used instead.
  function subscription(ask) {
    return (ask ? Notification.requestPermission() : Promise.resolve(Notification.permission)).then(function (p) {
      if (p !== "granted") return null;
      var bytes = keyBytes(C.publicKey);
      return navigator.serviceWorker.register(swPath).then(function () { return navigator.serviceWorker.ready; }).then(function (reg) {
        return reg.pushManager.getSubscription().then(function (sub) {
          if (sub && !sameKey(sub.options && sub.options.applicationServerKey, bytes))
            throw new Error("community-notify: this site already has a push subscription made with another key; using the hosted page instead");
          return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
        });
      });
    });
  }

  function subscribe(quiet) {
    return canGoNative().then(function (ok) {
      if (!ok) { if (!quiet) window.open(hosted, "_blank", "noopener"); return; }
      setState("busy");
      return subscription(!quiet).then(function (sub) {
        if (!sub) { store.set(null); return setState("off"); }
        return post("subscribe", { subscription: sub.toJSON(), topics: topics, refresh: quiet === true }).then(function () {
          store.set("1");
          setState("on");
        });
      }).catch(function (err) {
        console.error(err);
        setState("off");
        if (!quiet) window.open(hosted, "_blank", "noopener");
      });
    });
  }

  function unsubscribe() {
    setState("busy");
    return navigator.serviceWorker.getRegistration(swPath).then(function (reg) {
      return reg && reg.pushManager.getSubscription();
    }).then(function (sub) {
      if (!sub) return;
      var j = sub.toJSON();
      return post("unsubscribe", { endpoint: j.endpoint, auth: j.keys && j.keys.auth, topics: topics });
    }).catch(function (err) { console.error(err); }).then(function () {
      store.set(null);
      setState("off");
    });
  }

  // A plain button: takes the page's own font and text colour.
  var STYLE = "font:inherit;font-weight:600;line-height:1.2;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;" +
    "min-height:44px;padding:0 18px;cursor:pointer;display:inline-flex;align-items:center;gap:8px;";

  function mount() {
    var target = script.getAttribute("data-target");
    button = target ? document.querySelector(target) : null;
    own = !!button;
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "community-notify-button";
      button.style.cssText = STYLE;
      if (script.parentNode && script.parentNode !== document.head) script.parentNode.insertBefore(button, script.nextSibling);
      else {
        button.style.cssText += "position:fixed;right:16px;bottom:16px;z-index:2147483000;background:Canvas;color:CanvasText;";
        document.body.appendChild(button);
      }
    }
    button.addEventListener("click", function () { return api.state === "on" ? unsubscribe() : subscribe(false); });
    setState(store.get() ? "on" : "off");
    // A returning reader: hand the subscription over again, quietly, so a
    // renewed one keeps working.
    if (store.get() && "Notification" in window && Notification.permission === "granted") subscribe(true);
    else if (store.get()) { store.set(null); setState("off"); }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
