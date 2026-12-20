// Money app push notifications: VAPID signing, the phone list, and the hub's web app actions.
// Pure Node. Google's Apps Script services are replaced by small fakes, and every signature is
// checked with Node's own crypto, so a bad signature from the hand-written P-256 code fails here.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const props = {};
const fetched = [];
let pushStatus = 201;
const s8 = (b) => Array.from(b, (x) => (x > 127 ? x - 256 : x));
const u8 = (a) => Buffer.from(a.map((x) => x & 255));
global.Utilities = {
  DigestAlgorithm: { SHA_256: "sha256" },
  computeDigest: (alg, bytes) => s8(crypto.createHash("sha256").update(u8(bytes)).digest()),
  computeHmacSha256Signature: (v, k) => s8(crypto.createHmac("sha256", u8(k)).update(u8(v)).digest()),
  newBlob: (s) => ({ getBytes: () => s8(Buffer.from(String(s), "utf8")) }),
  base64EncodeWebSafe: (b) => u8(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_"),
  base64DecodeWebSafe: (s) => s8(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64")),
  getUuid: () => crypto.randomUUID()
};
global.PropertiesService = { getScriptProperties: () => ({
  getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); }
}) };
global.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
global.UrlFetchApp = { fetch: (url, o) => { fetched.push({ url, o }); return { getResponseCode: () => pushStatus }; } };
global.ContentService = { MimeType: { JSON: "json" }, createTextOutput: (t) => ({ setMimeType: () => t }) };
global.Logger = { log: () => {} };

const B = require("./_load_gs.js")("../apps-script/bank-alerts.gs");
const b64u = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const pubKeyObj = (pub) => {
  const raw = b64u(pub);
  assert.equal(raw.length, 65); assert.equal(raw[0], 4);
  return crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
};

// 1. Keys and signatures agree with Node's crypto, many times over.
for (let i = 0; i < 8; i++) {
  const k = B.makeVapidKeys_();
  const pk = pubKeyObj(k.pub);
  // Our public key must be the one Node derives from our private key.
  const priv = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", d: k.priv, x: pk.export({ format: "jwk" }).x, y: pk.export({ format: "jwk" }).y }, format: "jwk" });
  const msg = Buffer.from("hello " + i + " " + crypto.randomUUID());
  const sig = Buffer.from(B.es256Sign_([...b64u(k.priv)], [...msg]));
  assert.equal(sig.length, 64);
  assert.ok(crypto.verify("sha256", msg, { key: pk, dsaEncoding: "ieee-p1363" }, sig), "Node accepts our signature");
  assert.ok(B.es256Verify_([...b64u(k.pub)], [...msg], [...sig]), "our verify accepts our signature");
  const nodeSig = crypto.sign("sha256", msg, { key: priv, dsaEncoding: "ieee-p1363" });
  assert.ok(B.es256Verify_([...b64u(k.pub)], [...msg], [...nodeSig]), "our verify accepts Node's signature");
  const bad = Buffer.from(sig); bad[10] ^= 1;
  assert.equal(B.es256Verify_([...b64u(k.pub)], [...msg], [...bad]), false);
}

// 2. The VAPID token.
const keys = B.makeVapidKeys_();
const jwt = B.vapidJwt_("https://web.push.apple.com/QGuQyavXutnMH8vKt", keys.priv, 1766000000);
const [h, p, s] = jwt.split(".");
assert.deepEqual(JSON.parse(b64u(h)), { typ: "JWT", alg: "ES256" });
const claims = JSON.parse(b64u(p));
assert.equal(claims.aud, "https://web.push.apple.com");
assert.equal(claims.exp, 1766000000 + 12 * 3600);
assert.match(claims.sub, /^https:\/\//);
assert.ok(crypto.verify("sha256", Buffer.from(h + "." + p), { key: pubKeyObj(keys.pub), dsaEncoding: "ieee-p1363" }, b64u(s)));

// 3. Push addresses: only real push services.
assert.ok(B.pushEndpointOk("https://fcm.googleapis.com/fcm/send/abcDEF123:xyz"));
assert.ok(B.pushEndpointOk("https://web.push.apple.com/QGuQyavXutnMH8vKt"));
assert.equal(B.pushEndpointOk("https://evil.com/fcm.googleapis.com/x/abcdefgh"), false);
assert.equal(B.pushEndpointOk("https://fcm.googleapis.com.evil.com/abcdefghij"), false);
assert.equal(B.pushEndpointOk("http://fcm.googleapis.com/fcm/send/abcdefgh"), false);
assert.equal(B.pushEndpointOk("https://script.google.com/macros/s/x/exec"), false);

// 4. The message text.
let m = B.pushMessage([
  { kind: "Spending", amount: 54.17, category: "Groceries" },
  { kind: "Spending", amount: 1000, category: "Needs review" },
  { kind: "Income", amount: 146.53, category: "" }
]);
assert.equal(m.title, "3 new from bank emails");
assert.equal(m.body, "$1,054.17 spent · $146.53 received · 1 needs a category. Tap to review.");
assert.equal(m.hash, "#/from-email");
m = B.pushMessage([{ kind: "Spending", amount: 5, category: "Needs review" }, { kind: "Spending", amount: 6, category: "Needs review" }]);
assert.equal(m.title, "2 new from bank emails");
assert.match(m.body, /2 need a category/);

// 5. The hub's web app actions.
props.SYNC_KEY = "the-sync-key-123";
assert.equal(B.handlePush({ action: "pushKey" }).ok, false, "no keys yet");
props.VAPID_PRIVATE = keys.priv; props.VAPID_PUBLIC = keys.pub;
assert.deepEqual(B.handlePush({ action: "pushKey" }), { ok: true, publicKey: keys.pub });

const phone = "Abcdefghijklmnopqrstuv12";
const ep = "https://fcm.googleapis.com/fcm/send/phone-one-abc";
assert.equal(B.handlePush({ action: "pushSubscribe", key: "wrong", phoneId: phone, endpoint: ep }).ok, false);
assert.equal(B.handlePush({ action: "pushSubscribe", phoneId: phone, endpoint: ep }).ok, false);
assert.equal(B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone, endpoint: "https://evil.com/abcdefghijk" }).ok, false);
assert.equal(B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: "short", endpoint: ep }).ok, false);
assert.equal(B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone, endpoint: ep, label: "iPhone" }).ok, true);
assert.equal(B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone, endpoint: ep }).ok, true, "again: no duplicate");
const phone2 = "Zyxwvutsrqponmlkjihgfedc98";
assert.equal(B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone2, endpoint: "https://web.push.apple.com/tonya-phone-abc" }).ok, true);
assert.equal(JSON.parse(props.PUSH_PHONES).length, 2);
assert.ok(!props.PUSH_PHONES.includes(props.SYNC_KEY), "the sync key is never stored with the phones");

// Test push goes to that one phone only, and it then reads the test text.
fetched.length = 0;
assert.equal(B.handlePush({ action: "pushTest", phoneId: "Unknownphone12345678901" }).ok, false);
assert.equal(B.handlePush({ action: "pushTest", phoneId: phone }).ok, true);
assert.equal(fetched.length, 1);
assert.equal(fetched[0].url, ep);
assert.equal(fetched[0].o.payload, "", "the push carries no data");
assert.equal(fetched[0].o.headers.TTL, "86400");
assert.match(fetched[0].o.headers.Authorization, new RegExp("^vapid t=[^ ]+, k=" + keys.pub + "$"));
let latest = B.handlePush({ action: "pushLatest", phoneId: phone });
assert.equal(latest.title, "Money notifications work");
assert.equal(B.handlePush({ action: "pushLatest", phoneId: phone }).ok, false, "test text is shown once");

// Notify from the other person's script: needs the sync key, reaches both phones.
fetched.length = 0;
assert.equal(B.handlePush({ action: "pushNotify", key: "nope", title: "x" }).ok, false);
let res = B.handlePush({ action: "pushNotify", key: props.SYNC_KEY, title: "2 new from bank emails", body: "$9.00 spent. Tap to review.", hash: "javascript:alert(1)" });
assert.equal(res.ok, true); assert.equal(res.result.sent, 2); assert.equal(fetched.length, 2);
latest = B.handlePush({ action: "pushLatest", phoneId: phone2 });
assert.deepEqual(latest, { ok: true, title: "2 new from bank emails", body: "$9.00 spent. Tap to review.", hash: "#/from-email" });

// A phone the push service says is gone is dropped.
pushStatus = 410;
B.handlePush({ action: "pushNotify", key: props.SYNC_KEY, title: "t" });
assert.equal(JSON.parse(props.PUSH_PHONES).length, 0);
pushStatus = 201;

// Renew and unsubscribe use the phone's own code, not the sync key.
B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone, endpoint: ep });
assert.equal(B.handlePush({ action: "pushRenew", phoneId: phone, endpoint: "https://evil.com/abcdefghijk" }).ok, false);
assert.equal(B.handlePush({ action: "pushRenew", phoneId: phone, endpoint: "https://fcm.googleapis.com/fcm/send/new-one" }).ok, true);
assert.equal(JSON.parse(props.PUSH_PHONES)[0].endpoint, "https://fcm.googleapis.com/fcm/send/new-one");
assert.equal(B.handlePush({ action: "pushUnsubscribe", phoneId: phone }).ok, true);
assert.equal(JSON.parse(props.PUSH_PHONES).length, 0);
assert.equal(B.handlePush({ action: "somethingElse", key: props.SYNC_KEY }).ok, false);

// The second person's script forwards to the hub with the sync key.
delete props.VAPID_PRIVATE; delete props.VAPID_PUBLIC;
props.PUSH_HUB_URL = "https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAAAAhub/exec";
fetched.length = 0;
B.notifyPhones_([{ kind: "Spending", amount: 12.5, category: "Groceries" }]);
assert.equal(fetched.length, 1);
assert.equal(fetched[0].url, props.PUSH_HUB_URL);
const fwd = JSON.parse(fetched[0].o.payload);
assert.equal(fwd.action, "pushNotify"); assert.equal(fwd.key, props.SYNC_KEY); assert.equal(fwd.title, "1 new from bank emails");
fetched.length = 0;
B.notifyPhones_([]);
props.PUSH_HUB_URL = "https://evil.com/exec";
B.notifyPhones_([{ kind: "Spending", amount: 1, category: "x" }]);
assert.equal(fetched.length, 0, "nothing sent with no entries or a bad hub link");

// hm-v1.17.0: shared "Looks right". Either phone on the list can send and read it.
for (let n = 0; n < 6; n++) delete props["REVIEWED_" + n];
B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone, endpoint: ep });
B.handlePush({ action: "pushSubscribe", key: props.SYNC_KEY, phoneId: phone2, endpoint: "https://web.push.apple.com/tonya-phone-abc" });
assert.equal(B.handlePush({ action: "reviewedSync", phoneId: "Unknownphone12345678901", ids: ["bank-1"] }).ok, false, "unknown phone refused");
let rv = B.handlePush({ action: "reviewedSync", phoneId: phone, ids: ["bank-aaa", "bank-bbb", "bad id!", 7] });
assert.equal(rv.ok, true);
assert.deepEqual(Object.keys(rv.reviewed).sort(), ["bank-aaa", "bank-bbb"], "bad ids dropped");
const firstAt = rv.reviewed["bank-aaa"];
rv = B.handlePush({ action: "reviewedSync", phoneId: phone2, ids: [] });
assert.deepEqual(Object.keys(rv.reviewed).sort(), ["bank-aaa", "bank-bbb"], "other phone sees them");
rv = B.handlePush({ action: "reviewedSync", phoneId: phone2, ids: ["bank-aaa", "bank-ccc"] });
assert.equal(rv.reviewed["bank-aaa"], firstAt, "first review time kept");
assert.ok(rv.reviewed["bank-ccc"]);
assert.equal(B.handlePush({ action: "reviewedSync", key: props.SYNC_KEY }).ok, true, "sync key also works");
// Old ones (over 60 days) drop off, and it stays under the property size limit.
const stored = JSON.parse(props.REVIEWED_0); stored["bank-old"] = 1000; props.REVIEWED_0 = JSON.stringify(stored);
for (let batch = 0; batch < 5; batch++) {
  const many = []; for (let i = 0; i < 300; i++) many.push("bank-" + String(batch * 300 + i).padStart(16, "0"));
  rv = B.handlePush({ action: "reviewedSync", phoneId: phone, ids: many });
}
assert.ok(!rv.reviewed["bank-old"], "60-day limit");
for (let n = 0; n < 6; n++) assert.ok(props["REVIEWED_" + n].length <= 8500, "each part fits in one Script Property");
assert.ok(Object.keys(rv.reviewed).length > 1300, "room for about 1,400: " + Object.keys(rv.reviewed).length);
assert.ok(rv.reviewed["bank-0000000000001200"] && rv.reviewed["bank-0000000000001499"] && props.REVIEWED_5.length > 100, "spread across parts and read back");

console.log("push tests passed");
