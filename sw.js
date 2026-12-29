/* Household Money service worker.
   cache-bust: hm-v1.18.1
   A service worker cannot network-first its own script. Bump VERSION to refresh the shell.
   The page posts "skipWaiting" so an update takes control. This file is not put in the cache.
   Bill reminders are checked while the page is open (on load and on a timer).
   Bank-email notifications come as an empty push from the bank alerts script (the hub).
   The worker then asks the hub for the text with this phone's own code, which the page keeps
   in the "hm-push" cache. It never has the sync key. A push always shows a notification,
   because phones turn off push for apps that get one without showing anything. */
const VERSION = "hm-v1.18.1";
const SHELL_CACHE = VERSION + "-shell";
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./vendor/tesseract/tesseract.min.js",
  "./vendor/tesseract/worker.min.js",
  "./vendor/tesseract/tesseract-core.wasm.js",
  "./vendor/tesseract/tesseract-core-simd.wasm.js",
  "./vendor/tesseract/tesseract-core-lstm.wasm.js",
  "./vendor/tesseract/tesseract-core-simd-lstm.wasm.js",
  "./vendor/tessdata/eng.traineddata.gz"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(async (url) => {
      const res = await fetch(new Request(url, { cache: "reload" }));
      if (!res.ok) throw new Error("Failed to cache " + url);
      await cache.put(url, res);
    }));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith("hm-v") && key !== SHELL_CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data === "skipWaiting" || (data && data.type === "skipWaiting")) self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Leave sw.js to the browser. Do not store it in the cache.
  if (url.pathname.endsWith("/sw.js")) return;

  if (req.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match("./index.html") || await cache.match("./");
      const network = fetch(req).then((res) => {
        if (res.ok) cache.put("./index.html", res.clone());
        return res;
      }).catch(() => null);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      return (await network) || new Response("Offline and not cached yet. Open this page once while online.", {
        status: 503,
        headers: { "Content-Type": "text/plain" }
      });
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) {
      event.waitUntil(network);
      return cached;
    }
    return (await network) || new Response("", { status: 504 });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  let hash = typeof data.hash === "string" && data.hash.indexOf("#/") === 0 ? data.hash : "#/";
  // Bank-email notifications open the home screen; its banner links to the review list.
  if (hash.indexOf("#/from-email") === 0) hash = "#/";
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of list) {
      if (client.url.indexOf(self.registration.scope) !== 0) continue;
      client.postMessage({ type: "openHash", hash: hash });
      if ("focus" in client) return client.focus();
    }
    if (self.clients.openWindow) {
      const url = new URL("./index.html" + hash, self.registration.scope);
      return self.clients.openWindow(url.href);
    }
  })());
});

const PUSH_CACHE = "hm-push";
const PUSH_CONFIG_URL = "./__push-config";
const HUB_PATTERN = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/;

async function readPushConfig() {
  try {
    const cache = await caches.open(PUSH_CACHE);
    const res = await cache.match(PUSH_CONFIG_URL);
    if (!res) return null;
    const cfg = await res.json();
    return cfg && HUB_PATTERN.test(cfg.hub || "") && cfg.phoneId ? cfg : null;
  } catch (e) {
    return null;
  }
}

async function hubPost(cfg, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(cfg.hub, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function b64urlToBytes(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let msg = { title: "New from bank emails", body: "Tap to review them in Money.", hash: "#/from-email" };
    try {
      const cfg = await readPushConfig();
      if (cfg) {
        const data = await hubPost(cfg, { action: "pushLatest", phoneId: cfg.phoneId });
        if (data && data.ok && typeof data.title === "string") {
          msg = {
            title: data.title.slice(0, 80),
            body: String(data.body || "").slice(0, 200),
            hash: typeof data.hash === "string" && data.hash.indexOf("#/") === 0 ? data.hash : msg.hash
          };
        }
      }
    } catch (e) {}
    await self.registration.showNotification(msg.title, {
      body: msg.body,
      tag: "hm-bank",
      renotify: true,
      icon: "./icons/icon-192.png",
      badge: "./icons/icon-192.png",
      data: { hash: msg.hash }
    });
  })());
});

// The push service can replace this phone's push address. Tell the hub the new one.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const cfg = await readPushConfig();
    if (!cfg || !cfg.publicKey) return;
    let sub = event.newSubscription;
    if (!sub) {
      sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(cfg.publicKey) });
    }
    await hubPost(cfg, { action: "pushRenew", phoneId: cfg.phoneId, endpoint: sub.endpoint });
  })().catch(() => {}));
});
