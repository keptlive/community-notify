// community-notify service worker: shows each push as a notification and
// opens its link when tapped. Nothing else: no caching, no offline pages.
//
// Every push must show a notification: iPhones and Safari cancel the
// subscription of a site whose pushes show nothing.
//
// Another site can use it from its own service worker, so notifications
// arrive under that site's name (see docs/integration.md, "Other origins"):
//   importScripts('https://notify.example.org/public/notify/sw.js');
(function () {
  var C = "__COMMUNITY_NOTIFY_CONFIG__";
  var isSafari = /Safari\//.test(navigator.userAgent) && !/Chrome\/|Chromium|Edg\/|Firefox\//.test(navigator.userAgent);

  self.addEventListener("install", function () { self.skipWaiting(); });
  self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

  self.addEventListener("push", function (e) {
    var msg = {};
    try { msg = e.data.json(); } catch (err) { msg = { body: e.data ? e.data.text() : "" }; }
    // Expired while the device was off: skip it where a browser allows that.
    if (msg.expires && Date.now() > msg.expires && !isSafari) return;
    var options = { body: msg.body || "", data: { url: msg.url || null } };
    // Absolute, so it also works when another site imports this worker.
    if (msg.icon || C.icon) options.icon = msg.icon || C.icon;
    if (msg.tag) { options.tag = msg.tag; options.renotify = msg.renotify !== false; }
    e.waitUntil(self.registration.showNotification(msg.title || C.siteName, options));
  });

  self.addEventListener("notificationclick", function (e) {
    e.notification.close();
    var url = e.notification.data && e.notification.data.url;
    var href = url ? new URL(url, self.location.href).href : self.registration.scope;
    e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      // That page already open: bring it forward.
      for (var i = 0; i < list.length; i++) if (list[i].url === href && "focus" in list[i]) return list[i].focus();
      return self.clients.openWindow(href);
    }));
  });
})();
