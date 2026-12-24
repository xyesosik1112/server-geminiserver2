self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Network-first passthrough so Chrome treats this as an installable PWA
self.addEventListener("fetch", () => {});
