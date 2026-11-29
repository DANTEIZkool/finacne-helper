// Needed so the site can be installed as an app and show notifications from the page.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((list) => list[0] ? list[0].focus() : self.clients.openWindow("/")));
});
