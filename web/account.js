// The account page: sign in or sign up by email, notifications on this
// device, topics, email settings, devices, admin sends and sign-out. Built on
// window.CommunityNotify (client.js). Text only ever goes in with
// textContent, never as HTML.
(function () {
  "use strict";
  var N = window.CommunityNotify;
  var C = N.config;
  var $ = function (id) { return document.getElementById(id); };
  var me = null; // the account, while signed in
  var pending = null; // { id, email } after a sign-in email went out
  var emailPending = null; // { id, email } after a change-of-address email
  var watch = null;

  function show(id, on) { var el = $(id); if (el) el.hidden = !on; }
  function status(text, isError) {
    var el = $("cn-status");
    el.textContent = text || "";
    el.className = "cn-status" + (isError ? " cn-error" : "");
    el.hidden = !text;
    if (text) el.scrollIntoView({ block: "nearest" });
  }
  function busy(button, on) { if (button) { button.disabled = on; button.setAttribute("aria-busy", String(on)); } }
  function fail(e) { status(e && e.message ? e.message : "Something went wrong. Please try again.", true); }
  function el(tag, text, cls) {
    var e = document.createElement(tag);
    if (text != null) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }
  function steps(list) {
    var ol = el("ol");
    list.forEach(function (s) { ol.appendChild(el("li", s)); });
    return ol;
  }
  function fill(box, nodes) {
    box.textContent = "";
    nodes.forEach(function (n) { box.appendChild(typeof n === "string" ? el("p", n) : n); });
    box.hidden = !nodes.length;
  }
  var device = function () { return N.platform.ipad ? "iPad" : (N.platform.ios || N.platform.android) ? "phone" : "computer"; };

  // A return path from ?return=, same site only. Parsed the way the browser
  // will parse it (tabs and newlines dropped, "\\" read as "/"), then only
  // its path, query and fragment are kept.
  var params = new URLSearchParams(location.search);
  var back = null;
  try {
    var u = params.get("return") ? new URL(params.get("return"), location.origin) : null;
    if (u && u.origin === location.origin) back = u.pathname + u.search + u.hash;
  } catch (e) { back = null; }
  // "/x/..//host" resolves to the path "//host", which a link would open as
  // another site.
  if (back && /^\/[\/\\]/.test(back)) back = null;
  if (back) {
    $("cn-return").href = back;
    $("cn-return").textContent = "Back to " + C.siteName;
    show("cn-return", true);
  }
  var wantTopic = params.get("topic");

  // --- help when notifications can't be turned on with one tap ---
  function blockedHelp() {
    var again = "Then " + (device() === "computer" ? "click" : "tap") + " Turn on notifications again.";
    var p = N.platform, host = location.host;
    if (p.ios) return [steps(["Open Settings, then Notifications, then " + C.siteName + ", and switch Allow Notifications on.", "Close " + C.siteName + " and open it again. " + again])];
    if (p.android && p.browser === "samsung") return [steps(["Menu (three lines), then Settings, then Sites and downloads, then Notifications.", "Find " + host + " and switch it on.", again])];
    if (p.android && p.browser === "firefox") return [steps(["Tap the lock at the left of the address bar.", "Set Notification to Allowed.", again])];
    if (p.android) return [steps(["Tap the icon at the left of the address bar.", "Tap Permissions, then Notifications, and choose Allow. No such row? Tap Reset permissions and reload.", again])];
    if (p.browser === "firefox") return [steps(["Click the icon at the left of the address bar.", "Next to Send notifications, remove Blocked.", "Reload this page. " + again])];
    if (p.browser === "safari") return [steps(["Safari, then Settings, then Websites, then Notifications.", "Set " + host + " to Allow.", "Reload this page. " + again])];
    return [steps(["Click the icon at the left of the address bar.", "Switch Notifications on (or open Site settings and choose Allow).", "Reload this page. " + again])];
  }
  // iPhone and iPad: notifications only come to a Home Screen web app.
  function iosHelp() {
    var p = N.platform, d = p.ipad ? "iPad" : "iPhone";
    if (p.iosOld) return ["This " + d + " needs iOS 16.4 or newer for notifications: Settings, then General, then Software Update. Email works on any phone."];
    if (p.inApp) return ["The browser inside this app cannot add pages to the Home Screen, which an " + d + " needs for notifications. Open this page in Safari instead (the menu usually has Open in Safari)."];
    if (p.installed) return [steps(["Open Settings, then Notifications, then " + C.siteName + ", and switch Allow Notifications on.", "Close " + C.siteName + " and open it again."])];
    var share = p.browser === "chrome-ios" ? "Tap Share in the address bar at the top." : p.browser === "firefox-ios" ? "Tap the menu (three lines), then Share." : p.browser === "edge-ios" ? "Tap the menu at the bottom, then Share." : p.ipad ? "Tap Share at the top right (a square with an arrow pointing up)." : "Tap Share at the bottom of the screen (a square with an arrow pointing up).";
    return ["On " + d + ", notifications come to a Home Screen app:", steps([share, "Scroll down and tap Add to Home Screen.", "Keep Open as Web App on and tap Add.", "Open " + C.siteName + " from your Home Screen, come back to this page and tap Turn on notifications."]), "You sign in once more in the Home Screen app: it keeps its own storage. Needs iOS 16.4 or newer."];
  }
  function helpFor(state) {
    if (state === "denied") return ["Notifications are blocked for this site on this " + device() + "."].concat(blockedHelp());
    if (state === "ios" || state === "inapp") return iosHelp();
    if (state === "none") return [C.push ? "This browser cannot get notifications from this site." + (C.email ? " Email works instead." : "") : "This site does not send phone notifications."];
    return [];
  }

  // --- signed out ---
  function showSignedOut() {
    me = null;
    show("cn-signed-in", false);
    show("cn-code-step", false);
    show("cn-signed-out", true);
    $("cn-title").textContent = "Your account";
    if (!C.email) {
      $("cn-signin-form").hidden = true;
      status("Sign-in by email is not set up on this site. You can still turn on notifications on this device.");
    }
    N.pushState().then(function (s) {
      show("cn-push-only", s === "ready" && C.signups);
      if (s !== "ready" && !C.email) fill($("cn-push-only-help"), helpFor(s));
    });
  }

  $("cn-signin-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = e.target.querySelector("button");
    var email = $("cn-email").value.trim();
    if (!email) return status("Enter your email address.", true);
    busy(btn, true);
    status("");
    N.signin(email, $("cn-name").value.trim(), back).then(function (r) {
      pending = { id: r.id, email: r.email };
      $("cn-sent-to").textContent = "We sent a link and a code to " + r.email + ". Tap the link, or type the code here. Both work for 15 minutes.";
      show("cn-signed-out", false);
      show("cn-code-step", true);
      $("cn-code").value = "";
      $("cn-code").focus();
    }, fail).then(function () { busy(btn, false); });
  });

  $("cn-code-form").addEventListener("submit", function (e) {
    e.preventDefault();
    if (!pending) return showSignedOut();
    var btn = e.target.querySelector("button");
    var code = $("cn-code").value.replace(/\D/g, "");
    if (code.length !== 6) return status("The code has 6 digits.", true);
    busy(btn, true);
    N.complete({ id: pending.id, code: code }).then(function (r) {
      pending = null;
      signedIn(r, r.isNew ? "Welcome. Your account is ready." : "Welcome back" + (r.name ? ", " + r.name : "") + ".");
    }, function (err) {
      fail(err);
      if (err.status === 410 || err.status === 429) { pending = null; showSignedOut(); }
    }).then(function () { busy(btn, false); });
  });

  $("cn-different").addEventListener("click", function () {
    pending = null;
    status("");
    showSignedOut();
    $("cn-email").focus();
  });

  $("cn-push-only-btn").addEventListener("click", function (e) {
    var btn = e.target;
    busy(btn, true);
    N.enablePush({ topics: wantTopic && topicIds().indexOf(wantTopic) >= 0 ? [wantTopic] : undefined }).then(function (r) {
      if (r.denied) return fill($("cn-push-only-help"), helpFor("denied"));
      if (r.dismissed) return status("Notifications were not turned on. Tap the button again when you are ready.");
      signedIn(r, "Notifications are on. A first one is on its way to this " + device() + ".");
    }, fail).then(function () { busy(btn, false); });
  });

  // --- opened from an emailed link (#signin=... or #confirm=...). The page
  // first shows which address the link is for, then one tap finishes, so
  // mail scanners that open links can't use it up. The token is in the
  // fragment, which a browser never sends to a server. ---
  function fromLink() {
    var h = new URLSearchParams(location.hash.slice(1));
    var kind = h.get("signin") ? "signin" : h.get("confirm") ? "confirm" : null;
    if (!kind) return false;
    var t = h.get(kind);
    history.replaceState(null, "", location.pathname + location.search);
    var confirming = kind === "confirm";
    var btn = $("cn-finish-btn");
    $("cn-finish-title").textContent = confirming ? "Confirm your email" : "Finish signing in";
    $("cn-finish-text").textContent = "Checking the link.";
    btn.textContent = confirming ? "Confirm this address" : "Sign in";
    btn.hidden = true;
    show("cn-signed-out", false);
    show("cn-finish", true);
    N.api("signin-complete", { token: t, kind: kind, peek: true }).then(function (p) {
      $("cn-finish-text").textContent = confirming
        ? "Use " + p.email + " as the email address of your account? Only if you asked for this yourself, in this browser."
        : "Sign in to " + C.siteName + " as " + p.email + " on this " + device() + "? Only if you asked for this email yourself.";
      btn.hidden = false;
    }, function (err) {
      show("cn-finish", false);
      fail(err);
      start();
    });
    btn.onclick = function () {
      busy(btn, true);
      N.complete({ token: t, kind: kind }).then(function (r) {
        show("cn-finish", false);
        signedIn(r, confirming ? "Your email address is confirmed." : r.isNew ? "Welcome. Your account is ready." : "Welcome back" + (r.name ? ", " + r.name : "") + ".");
      }, function (err) {
        show("cn-finish", false);
        fail(err);
        start();
      }).then(function () { busy(btn, false); });
    };
    return true;
  }

  // --- signed in ---
  function signedIn(a, note) {
    me = a;
    status("");
    show("cn-signed-out", false);
    show("cn-code-step", false);
    show("cn-finish", false);
    show("cn-signed-in", true);
    $("cn-title").textContent = a.name ? "Hello, " + a.name : "Your account";
    var w = $("cn-welcome");
    w.textContent = note || "";
    w.hidden = !note;
    render();
  }

  function topicIds() { return (C.topics || []).map(function (t) { return t.id; }); }

  function render() {
    var a = me;
    if (!a) return;
    // Email
    var et = $("cn-email-text");
    if (a.emailVerified) {
      et.textContent = a.emailOff ? a.email + ". Email is off: you unsubscribed." : "Notifications and sign-in links go to " + a.email + ".";
      $("cn-new-email-label").textContent = "Change to another address";
      $("cn-email-btn").textContent = "Send a confirmation link";
    } else {
      et.textContent = C.email ? "No email yet. Add one to sign in on other devices and to get email." : "Email is not set up on this site.";
      $("cn-new-email-label").textContent = "Your email";
      $("cn-email-btn").textContent = "Email me a link";
    }
    show("cn-email-form", C.email);
    show("cn-email-on", a.emailVerified && a.emailOff);
    $("cn-prefer").value = a.prefer || "auto";
    $("cn-profile-name").value = a.name || "";
    // Topics
    var box = $("cn-topics");
    while (box.children.length > 1) box.removeChild(box.lastChild);
    (C.topics || []).forEach(function (t) {
      var label = el("label", null, "cn-check");
      var input = el("input");
      input.type = "checkbox";
      input.value = t.id;
      input.checked = a.topics.indexOf(t.id) >= 0;
      input.addEventListener("change", saveTopics);
      label.appendChild(input);
      var span = el("span", t.name);
      if (t.description) span.appendChild(el("small", t.description, "cn-muted"));
      label.appendChild(span);
      box.appendChild(label);
    });
    show("cn-topics-card", (C.topics || []).length > 0);
    // Devices
    var list = $("cn-devices");
    list.textContent = "";
    var mine = N.deviceId();
    a.devices.forEach(function (d) {
      var li = el("li");
      var names = { iphone: "iPhone or iPad", android: "Android", mac: "Mac", windows: "Windows", linux: "Linux", other: "A browser" };
      li.appendChild(el("span", (names[d.platform] || "A browser") + (d.id === mine ? " (this device)" : "") + ", added " + new Date(d.created).toLocaleDateString()));
      var rm = el("button", "Remove", "cn-small");
      rm.type = "button";
      rm.addEventListener("click", function () {
        busy(rm, true);
        N.api("push-remove", { deviceId: d.id }).then(function (r) {
          me = r;
          if (d.id === mine) N.disablePush().catch(function () {});
          render();
        }, fail).then(function () { busy(rm, false); });
      });
      li.appendChild(rm);
      list.appendChild(li);
    });
    show("cn-devices-card", a.devices.length > 0);
    // This device
    N.pushState().then(function (s) {
      var on = N.pushOn() && a.devices.some(function (d) { return d.id === N.deviceId(); });
      var ps = $("cn-push-state"), t = $("cn-push-toggle");
      ps.textContent = on ? "On. You get notifications on this " + device() + "." : s === "ready" ? "Off on this " + device() + "." : "";
      ps.hidden = !ps.textContent; // no empty gap above the button
      t.textContent = on ? "Turn off on this " + device() : "Turn on notifications";
      show("cn-push-toggle", on || s === "ready" || s === "denied");
      fill($("cn-push-help"), on ? [] : helpFor(s));
      show("cn-test", a.devices.length > 0 || (a.emailVerified && !a.emailOff));
    });
    // Admin
    show("cn-admin", !!a.admin);
    if (a.admin) loadAdmin();
  }

  function saveTopics() {
    var chosen = [].slice.call($("cn-topics").querySelectorAll("input:checked")).map(function (i) { return i.value; });
    N.api("topics", { topics: chosen }).then(function (r) { me = r; status("Saved."); }, fail);
  }

  $("cn-push-toggle").addEventListener("click", function (e) {
    var btn = e.target;
    busy(btn, true);
    var on = N.pushOn();
    var go = on
      ? N.disablePush().then(function () { return N.account(); }).then(function (a) { if (a) me = a; status("Notifications are off on this " + device() + "."); })
      : N.enablePush({ topics: wantTopic && topicIds().indexOf(wantTopic) >= 0 ? [wantTopic] : undefined }).then(function (r) {
          if (r.denied) { fill($("cn-push-help"), helpFor("denied")); return; }
          if (r.dismissed) { status("Notifications were not turned on. Tap the button again when you are ready."); return; }
          me = r;
          status("Notifications are on. A first one is on its way.");
        });
    go.then(render, function (e) {
      // The steps for a blocked site no longer apply once the browser itself
      // could not sign up: show only what went wrong.
      if (e && e.code === "push-unavailable") fill($("cn-push-help"), []);
      fail(e);
    }).then(function () { busy(btn, false); });
  });

  $("cn-test").addEventListener("click", function (e) {
    var btn = e.target;
    busy(btn, true);
    N.api("test", {}).then(function (r) {
      var parts = [];
      if (r.push && r.push.accepted) parts.push("to " + r.push.accepted + " device" + (r.push.accepted > 1 ? "s" : ""));
      if (r.email === "sent") parts.push("by email");
      status("Sent " + parts.join(" and ") + ".");
    }, fail).then(function () { busy(btn, false); });
  });

  $("cn-prefer").addEventListener("change", function (e) {
    N.api("account", { prefer: e.target.value }).then(function (r) { me = r; status("Saved."); }, fail);
  });
  $("cn-name-save").addEventListener("click", function () {
    N.api("account", { name: $("cn-profile-name").value.trim() }).then(function (r) { me = r; $("cn-title").textContent = r.name ? "Hello, " + r.name : "Your account"; status("Saved."); }, fail);
  });
  $("cn-email-on").addEventListener("click", function () {
    N.api("account", { emailOn: true }).then(function (r) { me = r; render(); status("Email is back on."); }, fail);
  });

  $("cn-email-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("cn-email-btn");
    var email = $("cn-new-email").value.trim();
    if (!email) return status("Enter an email address.", true);
    busy(btn, true);
    // No email yet: a plain sign-in, and this device-only account takes the
    // address. With one: a change, confirmed by the new address.
    var ask = me.emailVerified ? N.changeEmail(email, back) : N.signin(email, me.name, back);
    ask.then(function (r) {
      emailPending = { id: r.id, email: r.email, change: me.emailVerified };
      $("cn-email-sent").textContent = "We sent a link and a code to " + r.email + ". Type the code here, or open the link in this browser.";
      show("cn-email-code", true);
      $("cn-email-code-input").focus();
      // If the link is opened in another tab of this browser, notice it here.
      clearInterval(watch);
      var until = Date.now() + 15 * 60e3;
      watch = setInterval(function () {
        if (Date.now() > until || !emailPending) return clearInterval(watch);
        N.account().then(function (a) {
          if (a && a.emailVerified && a.email === emailPending.email) { clearInterval(watch); emailPending = null; show("cn-email-code", false); me = a; render(); status("Your email address is confirmed."); }
        }).catch(function () {});
      }, 5000);
    }, fail).then(function () { busy(btn, false); });
  });

  $("cn-email-code-form").addEventListener("submit", function (e) {
    e.preventDefault();
    if (!emailPending) return;
    var code = $("cn-email-code-input").value.replace(/\D/g, "");
    if (code.length !== 6) return status("The code has 6 digits.", true);
    N.complete({ id: emailPending.id, code: code }).then(function (r) {
      clearInterval(watch);
      emailPending = null;
      show("cn-email-code", false);
      $("cn-new-email").value = "";
      signedIn(r, "Your email address is confirmed.");
    }, fail);
  });

  $("cn-signout").addEventListener("click", function (e) {
    busy(e.target, true);
    N.signOut().then(function () {
      status("You are signed out on this device.");
      showSignedOut();
    }).then(function () { busy(e.target, false); });
  });
  $("cn-delete").addEventListener("click", function (e) {
    if (!window.confirm("Delete your account? This cannot be undone.")) return;
    busy(e.target, true);
    N.disablePush().catch(function () {}).then(function () {
      return N.api("delete", { confirm: true });
    }).then(function () {
      N.setToken(null);
      status("Your account is deleted.");
      showSignedOut();
    }, fail).then(function () { busy(e.target, false); });
  });

  // --- admin ---
  function loadAdmin() {
    N.api("admin/overview").then(function (o) {
      $("cn-admin-counts").textContent = o.accounts + " accounts, " + o.withEmail + " with email, " + o.devices + " devices." +
        (o.topics.length ? " Followers: " + o.topics.map(function (t) { return t.name + " " + t.followers; }).join(", ") + "." : "");
      var sel = $("cn-admin-topic");
      sel.textContent = "";
      o.topics.forEach(function (t) {
        var opt = el("option", t.name + " (" + t.followers + ")");
        opt.value = t.id;
        sel.appendChild(opt);
      });
      $("cn-admin-form").hidden = !o.topics.length;
    }, fail);
  }
  // How the newest send went (sends run in the background).
  function showLast() {
    N.api("admin/overview").then(function (o) {
      var m = (o.recent || [])[0];
      if (!m) return;
      var s = m.stats || {};
      $("cn-admin-result").textContent = m.status === "sending" ? "Still sending. Reload this page in a minute to see how it went."
        : "Sent to " + (s.delivered || 0) + " of " + (s.accounts || 0) + " followers (" + (s.push_accepted || 0) + " devices, " + (s.email_sent || 0) + " emails)." + (m.error ? " " + m.error + "." : "");
    }, function () {});
  }
  $("cn-admin-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = e.target.querySelector("button");
    busy(btn, true);
    N.api("admin/send", {
      topic: $("cn-admin-topic").value,
      title: $("cn-admin-title").value,
      body: $("cn-admin-body").value,
      url: $("cn-admin-url").value.trim(),
    }).then(function (m) {
      // The send runs in the background; the overview shows how it went.
      $("cn-admin-result").textContent = m.duplicate ? "That message was already sent." : "Sending now.";
      if (!m.duplicate) setTimeout(function () { loadAdmin(); showLast(); }, 3000);
    }, fail).then(function () { busy(btn, false); });
  });

  // --- start ---
  function start() {
    N.account().then(function (a) {
      if (a) {
        signedIn(a, "");
        N.refreshPush();
      } else showSignedOut();
    }, function (e) { fail(e); showSignedOut(); });
  }
  if (!fromLink()) start();
})();
