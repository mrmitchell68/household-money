// Service worker push handler: shows the hub's text, and still shows a notification when the
// hub can't be reached (phones turn off push for apps that get one without showing anything).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

async function runPush({ config, hubAnswer, hubFails }) {
  const handlers = {}, shown = [], posted = [];
  const cacheStore = {};
  if (config) cacheStore["./__push-config"] = JSON.stringify(config);
  const ctx = {
    self: {
      addEventListener: (t, fn) => { handlers[t] = fn; },
      registration: { showNotification: async (title, o) => { shown.push({ title, ...o }); }, scope: "https://x/" },
      location: { origin: "https://x" }
    },
    caches: { open: async () => ({ match: async (k) => (cacheStore[k] ? { json: async () => JSON.parse(cacheStore[k]) } : undefined) }) },
    fetch: async (url, o) => {
      posted.push({ url, body: JSON.parse(o.body) });
      if (hubFails) throw new Error("offline");
      return { json: async () => hubAnswer };
    },
    AbortController, setTimeout, clearTimeout, atob, URL, Request: function () {}, Response: function () {}
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + "/../sw.js", "utf8"), ctx);
  let p;
  handlers.push({ waitUntil: (x) => { p = x; } });
  await p;
  return { shown, posted };
}

(async () => {
  const cfg = { hub: "https://script.google.com/macros/s/HUBHUBHUBHUBHUBHUBHUBHUB/exec", phoneId: "Abcdefghijklmnopqrstuv12", publicKey: "x" };
  let r = await runPush({ config: cfg, hubAnswer: { ok: true, title: "2 new from bank emails", body: "$9.00 spent. Tap to review.", hash: "#/from-email" } });
  assert.deepEqual(r.posted, [{ url: cfg.hub, body: { action: "pushLatest", phoneId: cfg.phoneId } }]);
  assert.equal(r.shown.length, 1);
  assert.equal(r.shown[0].title, "2 new from bank emails");
  assert.equal(r.shown[0].body, "$9.00 spent. Tap to review.");
  assert.equal(r.shown[0].data.hash, "#/from-email");

  r = await runPush({ config: cfg, hubFails: true });
  assert.equal(r.shown.length, 1); assert.equal(r.shown[0].title, "New from bank emails");

  r = await runPush({ config: cfg, hubAnswer: { ok: true, title: "x", hash: "javascript:alert(1)" } });
  assert.equal(r.shown[0].data.hash, "#/from-email");

  r = await runPush({ config: null });
  assert.equal(r.posted.length, 0); assert.equal(r.shown.length, 1);

  r = await runPush({ config: { ...cfg, hub: "https://evil.com/exec" } });
  assert.equal(r.posted.length, 0, "only a script.google.com link is called");
  console.log("service worker push tests passed");
})().catch((e) => { console.error(e); process.exit(1); });

// Tapping a bank-email notification opens the home screen, in an open app or a new window.
(async () => {
  for (const open of [true, false]) {
    const handlers = {}, posted = [], opened = [];
    const client = { url: "https://x/index.html#/settings", postMessage: (m) => posted.push(m), focus: async () => "focused" };
    const ctx = {
      self: {
        addEventListener: (t, fn) => { handlers[t] = fn; },
        registration: { scope: "https://x/" },
        clients: { matchAll: async () => (open ? [client] : []), openWindow: async (u) => opened.push(u) },
        location: { origin: "https://x" }
      },
      caches: {}, fetch: async () => ({}), AbortController, setTimeout, clearTimeout, atob, URL, Request: function () {}, Response: function () {}
    };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(__dirname + "/../sw.js", "utf8"), ctx);
    let p;
    handlers.notificationclick({ notification: { close() {}, data: { hash: "#/from-email" } }, waitUntil: (x) => { p = x; } });
    await p;
    if (open) assert.equal(JSON.stringify(posted), JSON.stringify([{ type: "openHash", hash: "#/" }]));
    else assert.equal(JSON.stringify(opened), JSON.stringify(["https://x/index.html#/"]));
  }
  console.log("notification tap opens home: OK");
})();
