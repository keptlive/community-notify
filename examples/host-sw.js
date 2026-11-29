// For a site on ANOTHER origin that uses the embed widget (embed.js): serve
// this file at /sw.js on that site (or wherever data-sw points). Push
// permission belongs to one origin; this line lets your own origin receive
// the notifications, shown under your site's name.
//
// Already have a service worker? Add just the importScripts line to it.
importScripts("https://notify.example.org/public/notify/sw.js");
