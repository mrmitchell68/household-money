/* Household Money: bank and card alert emails -> Money app.
 *
 * What it does, every 5 minutes, inside your own Google account:
 *   1. Looks in Gmail (read-only) for transaction alert emails from your banks and cards.
 *   2. Checks each email is really from that bank (Gmail's DKIM check must pass for the
 *      bank's own domain), so a fake "Chase" email cannot add entries.
 *   3. Reads the amount, store, card ending, and whether it is spending or a deposit.
 *   4. Sends it to the shared sheet through your existing Household Money web app, the same
 *      way the phones do. The app shows it on both phones the next time they sync.
 *   5. Writes every email it looked at to a "Bank alerts log" spreadsheet, with what it did.
 *
 * It never sends, deletes, labels or changes an email, and it cannot move money.
 * No bank passwords are used anywhere. Nothing secret is written in this file: the sync
 * address and key live in Project Settings -> Script Properties.
 *
 * Script Properties (Project Settings -> Script Properties):
 *   SYNC_URL       the Household Money web app link ending in /exec        (required)
 *   SYNC_KEY       the sync key                                             (required)
 *   MODE           "preview" (default) only writes the log. "live" also sends to the app.
 *   DEFAULT_WHO    Mitch or Tonya: who a deposit belongs to when its account is not listed
 *   WHO_BY_ACCOUNT optional, e.g. {"1234":"Mitch","5678":"Tonya"} (last 4 digits)
 *   PUSHOVER_USER, PUSHOVER_TOKEN   optional phone alerts through Pushover
 *   PUSH_DETAIL    "false" (default) says only "2 new transactions logged".
 *                  "true" adds amount and store (Pushover then sees those).
 *   VAPID_PUBLIC, VAPID_PRIVATE, PUSH_PHONES   Money app notifications (made by setupPush)
 *   PUSH_HUB_URL   on the second person's script: the push hub's /exec link
 *
 * Setup: see apps-script/BANK-ALERTS.md.
 */

var SENDERS = [
  { name: "Chase",        domains: ["chase.com"],        card: true },
  { name: "Citi",         domains: ["citi.com", "citibank.com"], card: true },
  { name: "Capital One",  domains: ["capitalone.com"],   card: true },
  { name: "Wells Fargo",  domains: ["wellsfargo.com"],   card: false },
  { name: "SECU",         domains: ["ncsecu.org"],       card: false },
  { name: "SC State CU",  domains: ["scscu.com"],        card: false }
];

var LOOKBACK = "newer_than:3d";
var LOG_NAME = "Bank alerts log";
var MAX_PER_RUN = 40;

/* Words that mean "not a purchase or deposit to log". Payments to a card, transfers
   between your own accounts and statements would double count or are not money in/out. */
var SKIP_PATTERNS = [
  /\bdeclined\b/i, /\bstatement\b/i, /\bpayment (?:is )?(?:due|scheduled|posted|received|confirmation|reminder)\b/i,
  /\bthank you for your payment\b/i, /\bautopay\b/i, /\btransfer(?:red)?\b/i, /\bbalance (?:alert|is|below|above)\b/i,
  /\bpassword\b/i, /\bsign[- ]?on\b/i, /\bsign[- ]?in\b/i, /\bnew device\b/i, /\bprofile\b/i, /\bverification code\b/i,
  /\bpayment to (?:your )?(?:chase|citi|capital one|card|credit card)\b/i, /\bcredit card payment\b/i,
  /\baccount update\b/i, /\bdaily (?:balance|summary)\b/i, /\bcontact information\b/i
];
/* Ads and newsletters from the same banks. Their sender names or subjects give them away. */
var MARKETING_SENDER = /(?:^|[^a-z])(rewards?|offers?|marketing|promo(?:tions)?|communications?|news(?:letter)?|deals|benefits|media)(?:[^a-z]|$)/i;
var MARKETING_SUBJECT = /\b(offer|rewards?|bonus|earn|exclusive|pre-?approved|congratulations|with your name on it|you(?:'|\u2019)re invited|limited time|upgrade|apply now|points|rates? as low as|apr|loan rates?)\b/i;
/* A payment from one of your accounts to another account at the same bank (a card or loan
   there) is money moving between your own accounts, not spending. */
var OWN_ACCOUNT_PAYMENT = /\b(?:wells fargo|chase|citi|capital one|secu|state credit union)\s*(?:\.{2,}|\*{2,}|x{2,})\s?\d{4}\b/i;
var DEPOSIT_PATTERNS = [/\bdirect deposit\b/i, /\bdeposit (?:was |has been )?(?:posted|made|received)\b/i, /\bdeposit alert\b/i, /\bpayroll\b/i,
  /\bgot paid\b/i, /\bdeposit amount\b/i, /\bdeposit is available\b/i, /\bearly pay day\b/i];
/* A clear deposit alert (Wells Fargo "You just got paid early!" also shows "Available balance") is not
   skipped for mentioning the balance. Transfers and declines are still skipped. */
var STRONG_DEPOSIT = [/\bgot paid\b/i, /\bdeposit amount\b/i, /\bdirect deposit\b/i, /\bdeposit (?:was |has been )?(?:posted|made|received)\b/i];
var ALWAYS_SKIP = [/\bdeclined\b/i, /\btransfer(?:red)?\b/i];
var REFUND_PATTERNS = [/\brefund\b/i, /\breturn(?:ed)? credit\b/i, /\bcredit (?:was )?posted\b/i];

/* A small first guess. Anything not matched goes to "Needs review" in the app. */
var CATEGORY_WORDS = [
  ["Groceries", ["food lion", "harris teeter", "walmart", "wal-mart", "aldi", "lidl", "publix", "kroger", "ingles", "costco", "sams club", "sam's club", "piggly", "bi-lo", "lowes foods", "trader joe", "whole foods", "dollar general", "family dollar"]],
  ["Phones", ["verizon", "at&t", "att*", "t-mobile", "tmobile", "cricket", "boost mobile"]],
  ["Utilities", ["duke energy", "dominion", "piedmont natural", "spectrum", "xfinity", "water", "sewer", "electric", "santee cooper"]],
  ["Medical", ["cvs", "walgreens", "pharmacy", "hospital", "medical", "dental", "dds", "urgent care", "clinic", "labcorp", "quest diag"]],
  ["Online", ["amazon", "amzn", "paypal", "ebay", "etsy", "temu", "shein", "apple.com", "google *", "netflix", "hulu", "spotify"]]
];
var REVIEW_CATEGORY = "Needs review";

/* ---------- pure helpers (tested in tests/test_bank_alerts.js) ---------- */

function domainMatches(domain, allowed) {
  domain = String(domain || "").toLowerCase().replace(/^@/, "");
  return allowed.some(function (d) { return domain === d || domain.slice(-(d.length + 1)) === "." + d; });
}

function senderFor(fromHeader) {
  var m = String(fromHeader || "").match(/@([A-Za-z0-9.-]+)>?\s*$/);
  if (!m) return null;
  for (var i = 0; i < SENDERS.length; i++) {
    if (domainMatches(m[1], SENDERS[i].domains)) return SENDERS[i];
  }
  return null;
}

/* Gmail records its own DKIM check in Authentication-Results. We need a dkim=pass
   signed by the bank's domain. A look-alike sender fails this. */
function dkimPasses(authResults, sender) {
  var text = [].concat(authResults || []).join(" ; ");
  var re = /dkim=pass[^;]*?header\.(?:i|d)=@?([A-Za-z0-9.-]+)/gi;
  var m;
  while ((m = re.exec(text))) {
    if (domainMatches(m[1], sender.domains)) return true;
  }
  return false;
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|td|th|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#36;/g, "$");
}

function squash(s) {
  return String(s || "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

function findAmountCents(text) {
  // "Deposit amount:" / "Amount" label first, even when the dollar figure is on the next line;
  // never a balance ("Available balance: $422.44").
  var labeled = text.match(/\b(?:Deposit |Transaction |Purchase )?Amount\b[^$\d]{0,20}\$\s?([\d,]+\.\d{2})/i);
  var m = labeled || text.match(/\$\s?([\d,]+\.\d{2})/) || text.match(/\b(?:charge|purchase|payment|withdrawal|debit|deposit|transaction|amount)\s+(?:of|for)\s+([\d,]+\.\d{2})\b/i);
  if (!m) return 0;
  return Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
}

function cleanMerchant(s) {
  s = String(s || "").replace(/\s+/g, " ").replace(/^[\s:#-]+|[\s.,;:-]+$/g, "");
  s = s.replace(/\s+(?:on|for|in the amount)\b.*$/i, "");
  if (!s || s.length < 2 || /^\$|^\d+$/.test(s)) return "";
  return s.slice(0, 40);
}

function findMerchant(subject, text) {
  var patterns = [
    [text, /\bMerchant(?: detail| name| description)?\s*:?\s*\n?\s*([^\n]+?)(?=\s+(?:Amount|Date|Time|Card|Account|Transaction|Location)\b|\n|$)/i],
    [subject, /\btransaction with\s+(.+)$/i], [text, /\bcharge of\s+\$?[\d,]+\.\d{2}\s+at\s+(.+?)(?=\s+on\s+\d|\s+has been|[,\n]|$)/i],
    [text, /\bat\s+([A-Za-z0-9][^,\n]{1,40}?),\s+a\s+(?:pending|purchase|charge)/i],
    [text, /\b(?:made|charged|used|purchase|transaction)\b(?:[^.\n]|\.\d){0,40}?\bat\s+([A-Za-z0-9][^,.\n]{1,40}?)(?=\s+(?:on|for|was|has|with|using)\b|[,.\n]|$)/i],
    [subject, /\bat\s+([A-Za-z0-9][^,.]{1,40}?)$/i],
    [text, /\b(?:Description|Payee|From)\s*:?\s*\n?\s*([^\n]+?)(?=\s+(?:Amount|Date|Account)\b|\n|$)/i]
  ];
  for (var i = 0; i < patterns.length; i++) {
    var m = String(patterns[i][0] || "").match(patterns[i][1]);
    var name = m && cleanMerchant(m[1]);
    if (name) return name;
  }
  return "";
}

function findLast4(text) {
  var m = text.match(/(?:ending(?: in)?|last four digits(?: of)?|card|account)\s*(?:number\s*)?[:#]?\s*(?:x+|\*+|\.{2,}|-)?\s*(\d{4})\b/i) ||
          text.match(/(?:\.{2,}|\*{2,}|x{2,})\s?(\d{4})\b/i);
  return m ? m[1] : "";
}

function guessCategory(merchant) {
  var m = String(merchant || "").toLowerCase();
  for (var i = 0; i < CATEGORY_WORDS.length; i++) {
    if (CATEGORY_WORDS[i][1].some(function (w) { return m.indexOf(w) !== -1; })) return CATEGORY_WORDS[i][0];
  }
  return REVIEW_CATEGORY;
}

/* Checks that cleared, from a bank's daily summary email (Wells Fargo "Here's the rundown":
 * a "Checks posted" section with lines like "Check # 101 $25.00"). Checks never get an
 * email of their own, so this is the only place they show up. */
function findPostedChecks(text) {
  var m = /\bchecks posted\b([\s\S]*?)(?=\bas of \d|\bdeposits\b|\bwithdrawals\b|\bnote about balances\b|$)/i.exec(String(text || ""));
  if (!m) return [];
  var out = [], seen = {}, re = /\bcheck\s*(?:#|no\.?|number)\s*(\d{1,8})\s*,?\s*\$\s?([\d,]+\.\d{2})/gi, c;
  while ((c = re.exec(m[1]))) {
    var cents = Math.round(Number(c[2].replace(/,/g, "")) * 100);
    if (cents > 0 && cents < 10000000 && !seen[c[1]]) { seen[c[1]] = true; out.push({ number: c[1], cents: cents }); }
  }
  return out;
}

function summaryAccount(text) {
  var m = /\bfor account\s*(?:\.{2,}|\*{2,}|x{2,}|ending in\s*)(\d{4})\b/i.exec(String(text || ""));
  return m ? m[1] : "";
}

/* Returns { action: "log"|"skip"|"check", reason, entry, entries } with entries in the app's sync shape.
 * Most emails give one entry; a daily summary can give one per check. */
function parseAlert(msg, sender, opts) {
  opts = opts || {};
  var subject = squash(msg.subject);
  var text = squash(msg.text);
  var all = subject + "\n" + text;
  var fromAddr = String(msg.from || "").toLowerCase().replace(/^.*</, "").replace(/>.*$/, "");
  if (MARKETING_SENDER.test(fromAddr) || MARKETING_SUBJECT.test(subject)) {
    return { action: "skip", reason: "ad or newsletter, not a transaction alert" };
  }
  var checks = sender.card ? [] : findPostedChecks(text);
  if (checks.length) {
    var acct = summaryAccount(text);
    var at = sender.name + (acct ? " " + acct : "");
    var entries = checks.map(function (c) {
      return {
        id: "bank-check-" + (acct || msg.id) + "-" + c.number, date: opts.date || "", kind: "Spending", who: "",
        category: REVIEW_CATEGORY, amount: c.cents / 100, note: ("Check #" + c.number + " \u00b7 " + at + " (auto)").slice(0, 200), receipt: ""
      };
    });
    return { action: "log", reason: checks.length === 1 ? "check posted" : checks.length + " checks posted", entry: entries[0], entries: entries };
  }
  var head = subject + "\n" + text.slice(0, 600);
  var clearDeposit = !sender.card && STRONG_DEPOSIT.some(function (p) { return p.test(head); });
  for (var i = 0; i < SKIP_PATTERNS.length; i++) {
    if (clearDeposit && !ALWAYS_SKIP.some(function (p) { return p.source === SKIP_PATTERNS[i].source; })) continue;
    if (SKIP_PATTERNS[i].test(subject) || SKIP_PATTERNS[i].test(text.slice(0, 600))) {
      return { action: "skip", reason: "not a purchase or deposit (" + SKIP_PATTERNS[i].source.replace(/\\b/g, "") + ")" };
    }
  }
  if (/\bpayment\b/i.test(subject) && OWN_ACCOUNT_PAYMENT.test(text)) {
    return { action: "skip", reason: "payment to your own account at the bank, not spending" };
  }
  var cents = findAmountCents(all);
  if (!cents) return { action: "skip", reason: "no dollar amount, so not a transaction alert" };
  var deposit = !sender.card && DEPOSIT_PATTERNS.some(function (p) { return p.test(all); });
  var refund = REFUND_PATTERNS.some(function (p) { return p.test(subject); });
  if (refund) return { action: "check", reason: "looks like a refund; add it by hand if you want it counted" };
  var merchant = findMerchant(subject, text);
  var last4 = findLast4(all);
  var date = opts.date || "";
  var where = sender.name + (last4 ? " " + last4 : "");
  if (deposit) {
    var whoMap = opts.whoByAccount || {};
    var who = whoMap[last4] || opts.defaultWho || "";
    if (who !== "Mitch" && who !== "Tonya") return { action: "check", reason: "deposit, but DEFAULT_WHO is not set to Mitch or Tonya" };
    return { action: "log", reason: "deposit", entry: {
      id: "bank-" + msg.id, date: date, kind: "Income", who: who, category: "",
      amount: cents / 100, note: ("Deposit \u00b7 " + where + " (auto)").slice(0, 200), receipt: ""
    } };
  }
  if (!merchant && !/\b(purchase|transaction|charge|debit card|card was used|withdrawal)\b/i.test(all)) {
    return { action: "check", reason: "could not tell if this is a purchase" };
  }
  return { action: "log", reason: "spending", entry: {
    id: "bank-" + msg.id, date: date, kind: "Spending", who: "", category: guessCategory(merchant),
    amount: cents / 100, note: ((merchant || "Card purchase") + " \u00b7 " + where + " (auto)").slice(0, 200), receipt: ""
  } };
}

/* ---------- Gmail, sheet and sending (Apps Script only) ---------- */

function props_() { return PropertiesService.getScriptProperties(); }

function setting_(key, fallback) {
  var v = props_().getProperty(key);
  return v == null || v === "" ? fallback : v;
}

function logSheet_() {
  var p = props_();
  var id = p.getProperty("LOG_SHEET_ID");
  var ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create(LOG_NAME);
    p.setProperty("LOG_SHEET_ID", ss.getId());
    ss.getSheets()[0].setName("Log").appendRow(["Checked at", "Email date", "From", "Subject", "Result", "Why", "Kind", "Amount", "Category", "Note", "Gmail id"]);
    ss.getSheets()[0].setFrozenRows(1);
  }
  return ss.getSheetByName("Log") || ss.getSheets()[0];
}

function seenIds_(sheet, live) {
  var last = sheet.getLastRow();
  var out = {};
  if (last < 2) return out;
  var rows = sheet.getRange(2, 11, last - 1, 1).getValues();
  var results = sheet.getRange(2, 5, last - 1, 1).getValues();
  var errors = {}, noAmount = {}, whys = sheet.getRange(2, 6, last - 1, 1).getValues();
  for (var i = 0; i < rows.length; i++) {
    // In preview, everything already in the log is done. Once live, "preview" rows
    // are looked at one more time so they get sent; "error" rows are retried.
    var result = results[i][0];
    if (!rows[i][0]) continue; if (result === "skip" && /^no dollar amount/.test(whys[i][0])) { /* read once more, so a reader fix can pick it up */ noAmount[rows[i][0]] = (noAmount[rows[i][0]] || 0) + 1; if (noAmount[rows[i][0]] >= 2) out[rows[i][0]] = true; continue; }
    if (result === "error") {   // retried up to 3 times, then left for you to check
      errors[rows[i][0]] = (errors[rows[i][0]] || 0) + 1;
      if (errors[rows[i][0]] >= 3) out[rows[i][0]] = true;
      continue;
    }
    if (result === "preview" && live) continue;
    out[rows[i][0]] = true;
  }
  return out;
}

function header_(msg, name) {
  var hs = (msg.payload && msg.payload.headers) || [];
  var out = [];
  hs.forEach(function (h) { if (String(h.name).toLowerCase() === name.toLowerCase()) out.push(h.value); });
  return out;
}

function bodyText_(payload) {
  var plain = [], html = [];
  (function walk(part) {
    if (!part) return;
    if (part.body && part.body.data) {
      var s = decodePart_(part.body.data);
      if (part.mimeType === "text/plain") plain.push(s);
      else if (part.mimeType === "text/html") html.push(s);
    }
    (part.parts || []).forEach(walk);
  })(payload);
  return plain.length ? plain.join("\n") : htmlToText(html.join("\n"));
}

/* Gmail's body data can arrive as bytes or as base64url text without padding. */
function decodePart_(data) {
  try {
    if (Array.isArray(data)) return Utilities.newBlob(data).getDataAsString();
    var t = String(data).replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    while (t.length % 4) t += "=";
    return Utilities.newBlob(Utilities.base64Decode(t)).getDataAsString();
  } catch (e) {
    return "";
  }
}

function ymd_(ms) {
  return Utilities.formatDate(new Date(Number(ms)), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function send_(entry) {
  var url = setting_("SYNC_URL", "");
  var key = setting_("SYNC_KEY", "");
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/.test(url) || !key) {
    throw new Error("Set SYNC_URL and SYNC_KEY in Script Properties.");
  }
  var body = {};
  Object.keys(entry).forEach(function (k) { body[k] = entry[k]; });
  body.token = key;
  var res = UrlFetchApp.fetch(url, {
    method: "post", contentType: "text/plain;charset=utf-8", payload: JSON.stringify(body),
    muteHttpExceptions: true, followRedirects: true
  });
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error("Sheet answered " + code);
}

function push_(lines) {
  var user = setting_("PUSHOVER_USER", ""), token = setting_("PUSHOVER_TOKEN", "");
  if (!user || !token || !lines.length) return;
  var detail = setting_("PUSH_DETAIL", "false") === "true";
  var message = detail ? lines.join("\n") : (lines.length === 1 ? "1 new transaction logged in Money." : lines.length + " new transactions logged in Money.");
  UrlFetchApp.fetch("https://api.pushover.net/1/messages.json", {
    method: "post", muteHttpExceptions: true,
    payload: { token: token, user: user, title: "Household Money", message: message }
  });
}

/* ---------------------------------------------------------------------------------
 * Phone notifications from the Money app itself (Web Push). Optional.
 *
 * One script is the "push hub" (Mitch's). It keeps the list of phones that turned on
 * notifications and sends each one a push when bank emails add transactions.
 * The other script (Tonya's) sets PUSH_HUB_URL and asks the hub to send.
 *
 * The push carries no data. Apple and Google only see "wake up the Money app". The app then
 * asks this hub for the text ("3 new from bank emails ...") with its own phone code.
 *
 * Hub setup: run setupPush once, then Deploy -> New deployment -> Web app,
 * Execute as: Me, Who has access: Anyone. Each phone pastes that /exec link in
 * Settings -> Notifications. Details: apps-script/BANK-ALERTS.md, step 7.
 *
 * Script Properties used here:
 *   VAPID_PUBLIC, VAPID_PRIVATE  made by setupPush on the hub. Never share VAPID_PRIVATE.
 *   PUSH_PHONES                  phones that turned notifications on (kept by the hub)
 *   PUSH_HUB_URL                 on the other script only: the hub's /exec link
 * --------------------------------------------------------------------------------- */

var PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^web\.push\.apple\.com$/, /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/, /^android\.googleapis\.com$/];
var PUSH_MAX_PHONES = 10;
var PUSH_SUBJECT = "https://mrmitchell68.github.io/household-money/";
var REVIEW_HASH = "#/from-email";

/* ---- P-256 ECDSA (ES256) for the VAPID signature. Apps Script has no built-in ECDSA. ---- */
/* BigInt(0) and not 0n: the Apps Script editor refuses to save BigInt literals. */
var BN0 = BigInt(0), BN1 = BigInt(1), BN2 = BigInt(2), BN3 = BigInt(3), BN4 = BigInt(4), BN8 = BigInt(8);
var EC_P = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
var EC_N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
var EC_B = BigInt("0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b");
var EC_G = [BigInt("0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296"),
  BigInt("0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5")];

function ecMod_(a, m) { var r = a % m; return r < BN0 ? r + m : r; }
function ecInv_(a, m) {
  var lo = BN1, hi = BN0, low = ecMod_(a, m), high = m;
  while (low > BN1) { var q = high / low; var t1 = hi - lo * q, t2 = high - low * q; hi = lo; high = low; lo = t1; low = t2; }
  return ecMod_(lo, m);
}
/* Points in Jacobian form [X, Y, Z]; null is the point at infinity. */
function ecDouble_(P) {
  if (!P || P[1] === BN0) return null;
  var p = EC_P, X = P[0], Y = P[1], Z = P[2];
  var YY = Y * Y % p, S = BN4 * X * YY % p, ZZ = Z * Z % p;
  var M = BN3 * (X - ZZ) * (X + ZZ) % p;
  var X3 = ecMod_(M * M - BN2 * S, p);
  var Y3 = ecMod_(M * (S - X3) - BN8 * YY * YY, p);
  var Z3 = BN2 * Y * Z % p;
  return [X3, Y3, Z3];
}
function ecAdd_(P, Q) {
  if (!P) return Q; if (!Q) return P;
  var p = EC_P;
  var Z1Z1 = P[2] * P[2] % p, Z2Z2 = Q[2] * Q[2] % p;
  var U1 = P[0] * Z2Z2 % p, U2 = Q[0] * Z1Z1 % p;
  var S1 = P[1] * Q[2] % p * Z2Z2 % p, S2 = Q[1] * P[2] % p * Z1Z1 % p;
  if (U1 === U2) return S1 === S2 ? ecDouble_(P) : null;
  var H = ecMod_(U2 - U1, p), R = ecMod_(S2 - S1, p);
  var HH = H * H % p, HHH = H * HH % p, V = U1 * HH % p;
  var X3 = ecMod_(R * R - HHH - BN2 * V, p);
  var Y3 = ecMod_(R * (V - X3) - S1 * HHH, p);
  var Z3 = P[2] * Q[2] % p * H % p;
  return [X3, Y3, Z3];
}
function ecMul_(k, pt) {
  var R = null, Q = [pt[0], pt[1], BN1];
  while (k > BN0) { if (k & BN1) R = ecAdd_(R, Q); Q = ecDouble_(Q); k >>= BN1; }
  if (!R) return null;
  var zi = ecInv_(R[2], EC_P), zi2 = zi * zi % EC_P;
  return [R[0] * zi2 % EC_P, R[1] * zi2 % EC_P * zi % EC_P];
}
function ecOnCurve_(pt) {
  var x = pt[0], y = pt[1];
  return ecMod_(y * y - (x * x * x - BN3 * x + EC_B), EC_P) === BN0;
}

function bytesToBig_(b) { var h = "0x0"; for (var i = 0; i < b.length; i++) h += ("0" + (b[i] & 255).toString(16)).slice(-2); return BigInt(h); }
function bigToBytes_(n, len) {
  var h = n.toString(16); while (h.length < len * 2) h = "0" + h;
  var out = []; for (var i = 0; i < len; i++) out.push(parseInt(h.substr(i * 2, 2), 16)); return out;
}
function signed_(b) { return b.map(function (x) { x &= 255; return x > 127 ? x - 256 : x; }); }
function unsigned_(b) { return Array.prototype.map.call(b, function (x) { return x & 255; }); }
function sha256_(bytes) { return unsigned_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, signed_(bytes))); }
function hmac_(key, bytes) { return unsigned_(Utilities.computeHmacSha256Signature(signed_(bytes), signed_(key))); }
function utf8_(s) { return unsigned_(Utilities.newBlob(String(s)).getBytes()); }
function b64u_(bytes) { return Utilities.base64EncodeWebSafe(signed_(bytes)).replace(/=+$/, ""); }
function unb64u_(s) { return unsigned_(Utilities.base64DecodeWebSafe(String(s).replace(/=+$/, ""))); }

/* RFC 6979 nonce, so no random number is needed to sign. */
function rfc6979K_(d, h1) {
  var x = bigToBytes_(d, 32), h = bigToBytes_(ecMod_(bytesToBig_(h1), EC_N), 32);
  var V = [], K = [], i;
  for (i = 0; i < 32; i++) { V.push(1); K.push(0); }
  K = hmac_(K, V.concat([0], x, h)); V = hmac_(K, V);
  K = hmac_(K, V.concat([1], x, h)); V = hmac_(K, V);
  while (true) {
    V = hmac_(K, V);
    var k = bytesToBig_(V);
    if (k > BN0 && k < EC_N) return k;
    K = hmac_(K, V.concat([0])); V = hmac_(K, V);
  }
}

function es256Sign_(privBytes, msgBytes) {
  var d = bytesToBig_(privBytes), h1 = sha256_(msgBytes), e = bytesToBig_(h1);
  var k = rfc6979K_(d, h1);
  var R = ecMul_(k, EC_G), r = ecMod_(R[0], EC_N);
  var s = ecMod_(ecInv_(k, EC_N) * (e + r * d), EC_N);
  if (s > EC_N / BN2) s = EC_N - s;
  return bigToBytes_(r, 32).concat(bigToBytes_(s, 32));
}

function es256Verify_(pubBytes, msgBytes, sig) {
  var Q = [bytesToBig_(pubBytes.slice(1, 33)), bytesToBig_(pubBytes.slice(33, 65))];
  var r = bytesToBig_(sig.slice(0, 32)), s = bytesToBig_(sig.slice(32, 64)), e = bytesToBig_(sha256_(msgBytes));
  if (r <= BN0 || r >= EC_N || s <= BN0 || s >= EC_N || !ecOnCurve_(Q)) return false;
  var w = ecInv_(s, EC_N);
  var A = ecMul_(ecMod_(e * w, EC_N), EC_G), B = ecMul_(ecMod_(r * w, EC_N), Q);
  var Ja = A ? [A[0], A[1], BN1] : null, Jb = B ? [B[0], B[1], BN1] : null;
  var S = ecAdd_(Ja, Jb);
  if (!S) return false;
  var zi = ecInv_(S[2], EC_P);
  return ecMod_(S[0] * zi * zi % EC_P, EC_N) === r;
}

function makeVapidKeys_() {
  var seed = [];
  for (var i = 0; i < 6; i++) seed = seed.concat(utf8_(Utilities.getUuid()));
  seed = seed.concat(utf8_(String(Date.now()) + Math.random()));
  var d = ecMod_(bytesToBig_(sha256_(seed)), EC_N - BN1) + BN1;
  var Q = ecMul_(d, EC_G);
  return { priv: b64u_(bigToBytes_(d, 32)), pub: b64u_([4].concat(bigToBytes_(Q[0], 32), bigToBytes_(Q[1], 32))) };
}

function vapidJwt_(endpoint, priv, nowSec) {
  var m = /^(https:\/\/[^\/]+)/.exec(endpoint);
  var head = b64u_(utf8_(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  var body = b64u_(utf8_(JSON.stringify({ aud: m[1], exp: nowSec + 12 * 3600, sub: PUSH_SUBJECT })));
  var sig = es256Sign_(unb64u_(priv), utf8_(head + "." + body));
  return head + "." + body + "." + b64u_(sig);
}

/* ---- Phones and messages ---- */
function pushEndpointOk(endpoint) {
  var m = /^https:\/\/([a-z0-9.-]+)\/[^\s]{8,}$/i.exec(String(endpoint || ""));
  if (!m || String(endpoint).length > 1000) return false;
  var host = m[1].toLowerCase();
  return PUSH_HOSTS.some(function (re) { return re.test(host); });
}
function phoneIdOk_(id) { return /^[A-Za-z0-9_-]{22,64}$/.test(String(id || "")); }

function pushPhones_() {
  try { var list = JSON.parse(setting_("PUSH_PHONES", "[]")); return Array.isArray(list) ? list : []; } catch (e) { return []; }
}
function savePushPhones_(list) {
  PropertiesService.getScriptProperties().setProperty("PUSH_PHONES", JSON.stringify(list.slice(-PUSH_MAX_PHONES)));
}

/* What the phones show after a run. entries are the ones sent to the app. */
function pushMessage(entries) {
  var spent = 0, got = 0, review = 0, n = entries.length;
  entries.forEach(function (e) {
    var cents = Math.round(Number(e.amount) * 100) || 0;
    if (e.kind === "Income") got += cents; else spent += cents;
    if (e.kind !== "Income" && e.category === REVIEW_CATEGORY) review++;
  });
  var money = function (c) { return "$" + (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ","); };
  var parts = [];
  if (spent) parts.push(money(spent) + " spent");
  if (got) parts.push(money(got) + " received");
  if (review) parts.push(review === 1 ? "1 needs a category" : review + " need a category");
  return {
    title: n === 1 ? "1 new from bank emails" : n + " new from bank emails",
    body: (parts.length ? parts.join(" \u00b7 ") + ". " : "") + "Tap to review.",
    hash: REVIEW_HASH
  };
}

function cleanMessage_(m) {
  m = m || {};
  var hash = String(m.hash || REVIEW_HASH);
  return {
    title: String(m.title || "Money").slice(0, 80),
    body: String(m.body || "").slice(0, 200),
    hash: /^#\/[A-Za-z0-9\/?=&%._-]*$/.test(hash) ? hash : REVIEW_HASH,
    at: Date.now()
  };
}

/* Sends a push with no data to each phone. Phones the push service says are gone are removed. */
function sendPushAll_(message, onlyPhoneId) {
  var priv = setting_("VAPID_PRIVATE", ""), pub = setting_("VAPID_PUBLIC", "");
  if (!priv || !pub) throw new Error("Run setupPush first.");
  var lock = LockService.getScriptLock();
  var locked = lock.tryLock(20000);
  try {
    var phones = pushPhones_(), now = Math.floor(Date.now() / 1000), keep = [], sent = 0;
    var msg = cleanMessage_(message);
    if (!onlyPhoneId) PropertiesService.getScriptProperties().setProperty("PUSH_LATEST", JSON.stringify(msg));
    phones.forEach(function (ph) {
      if (onlyPhoneId && ph.id !== onlyPhoneId) { keep.push(ph); return; }
      if (onlyPhoneId) ph.pending = msg;
      var code = 0;
      try {
        var res = UrlFetchApp.fetch(ph.endpoint, {
          method: "post", muteHttpExceptions: true, followRedirects: false, payload: "",
          headers: { TTL: "86400", Urgency: "normal", Topic: "money-bank", Authorization: "vapid t=" + vapidJwt_(ph.endpoint, priv, now) + ", k=" + pub }
        });
        code = res.getResponseCode();
      } catch (err) { code = 0; }
      if (code === 404 || code === 410) return;
      if (code >= 200 && code < 300) sent++;
      ph.lastCode = code;
      keep.push(ph);
    });
    if (locked) savePushPhones_(keep);
    return { sent: sent, phones: keep.length };
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* Called after a run that sent entries to the app. */
function notifyPhones_(entries) {
  if (!entries.length) return;
  var msg = pushMessage(entries);
  if (setting_("VAPID_PRIVATE", "")) { sendPushAll_(msg); return; }
  var hub = setting_("PUSH_HUB_URL", "");
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/.test(hub)) return;
  UrlFetchApp.fetch(hub, {
    method: "post", contentType: "text/plain;charset=utf-8", muteHttpExceptions: true, followRedirects: true,
    payload: JSON.stringify({ action: "pushNotify", key: setting_("SYNC_KEY", ""), title: msg.title, body: msg.body, hash: msg.hash })
  });
}

/* Web app: what the phones and the other script call. */
function handlePush(req) {
  req = req || {};
  var key = setting_("SYNC_KEY", "");
  var keyOk = !!key && typeof req.key === "string" && req.key === key;
  var phones, i;
  switch (req.action) {
    case "pushKey":
      return setting_("VAPID_PUBLIC", "") ? { ok: true, publicKey: setting_("VAPID_PUBLIC", "") } : { ok: false, error: "Run setupPush in this script first." };
    case "pushSubscribe": {
      if (!keyOk) return { ok: false, error: "The sync key does not match." };
      if (!pushEndpointOk(req.endpoint) || !phoneIdOk_(req.phoneId)) return { ok: false, error: "This phone's push address was not accepted." };
      var lock = LockService.getScriptLock();
      if (!lock.tryLock(20000)) return { ok: false, error: "Busy. Try again in a minute." };
      try {
        phones = pushPhones_().filter(function (p) { return p.id !== req.phoneId && p.endpoint !== req.endpoint; });
        phones.push({ id: req.phoneId, endpoint: req.endpoint, label: String(req.label || "").slice(0, 40), added: Date.now() });
        savePushPhones_(phones);
      } finally { lock.releaseLock(); }
      return { ok: true };
    }
    case "pushRenew":
    case "pushUnsubscribe":
    case "pushLatest":
    case "pushTest": {
      if (!phoneIdOk_(req.phoneId)) return { ok: false, error: "Unknown phone." };
      var known = pushPhones_().some(function (p) { return p.id === req.phoneId; });
      if (!known) return { ok: false, error: "This phone is not on the list. Turn notifications on again." };
      if (req.action === "pushTest") {
        var r = sendPushAll_({ title: "Money notifications work", body: "You'll get one like this when bank emails add transactions.", hash: REVIEW_HASH }, req.phoneId);
        return { ok: r.sent > 0, error: r.sent ? "" : "The push service did not accept it." };
      }
      if (req.action === "pushRenew" && !pushEndpointOk(req.endpoint)) return { ok: false, error: "This phone's push address was not accepted." };
      var lk = LockService.getScriptLock();
      if (!lk.tryLock(20000)) return { ok: false, error: "Busy. Try again in a minute." };
      try {
        phones = pushPhones_();
        for (i = 0; i < phones.length && phones[i].id !== req.phoneId; i++) {}
        if (i === phones.length) return { ok: false, error: "This phone is not on the list. Turn notifications on again." };
        if (req.action === "pushLatest") {
          var pending = phones[i].pending, latest = null;
          try { latest = JSON.parse(setting_("PUSH_LATEST", "null")); } catch (e) {}
          var show = pending && (!latest || pending.at >= latest.at) ? pending : latest;
          if (pending) { delete phones[i].pending; savePushPhones_(phones); }
          return show ? { ok: true, title: show.title, body: show.body, hash: show.hash } : { ok: false };
        }
        if (req.action === "pushUnsubscribe") phones.splice(i, 1);
        else phones[i].endpoint = req.endpoint;
        savePushPhones_(phones);
        return { ok: true };
      } finally { lk.releaseLock(); }
    }
    case "pushNotify":
      if (!keyOk) return { ok: false, error: "The sync key does not match." };
      return { ok: true, result: sendPushAll_({ title: req.title, body: req.body, hash: req.hash }) };
    case "reviewedSync": {
      // Shared "Looks right" list, so reviewing on one phone counts on both.
      // A phone on the notifications list (or anyone with the sync key) sends the ids it just
      // reviewed and gets back every id either phone has reviewed.
      var allowed = keyOk || (phoneIdOk_(req.phoneId) && pushPhones_().some(function (p) { return p.id === req.phoneId; }));
      if (!allowed) return { ok: false, error: "This phone is not on the list. Turn notifications on again." };
      var ids = (Array.isArray(req.ids) ? req.ids : []).filter(reviewedIdOk_).slice(0, 300);
      if (!ids.length) return { ok: true, reviewed: loadReviewed_() };
      var lr = LockService.getScriptLock();
      if (!lr.tryLock(20000)) return { ok: false, error: "Busy. Try again in a minute." };
      try {
        var map = loadReviewed_(), now = Math.floor(Date.now() / 1000);
        ids.forEach(function (id) { if (!map[id]) map[id] = now; });
        map = saveReviewed_(map, now);
        return { ok: true, reviewed: map };
      } finally { lr.releaseLock(); }
    }
  }
  return { ok: false, error: "Unknown action." };
}

/* Reviewed bank-email entries: { "bank-<id>": unix seconds }, in Script Properties REVIEWED_0..5.
   One property holds 9 KB, so the list is split across up to 6 of them (about 1,400 entries).
   Kept 60 days. Phones keep their own copy too, so dropping an old id here never un-reviews anything. */
var REVIEWED_DAYS = 60, REVIEWED_PARTS = 6, REVIEWED_PART_CHARS = 8500;
function reviewedIdOk_(id) { return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(id); }
function loadReviewed_() {
  var out = {};
  for (var n = 0; n < REVIEWED_PARTS; n++) {
    var part = {};
    try { part = JSON.parse(setting_("REVIEWED_" + n, "{}")) || {}; } catch (e) { part = {}; }
    Object.keys(part).forEach(function (id) { if (reviewedIdOk_(id) && typeof part[id] === "number") out[id] = part[id]; });
  }
  return out;
}
function saveReviewed_(map, nowSec) {
  var cutoff = nowSec - REVIEWED_DAYS * 86400;
  var order = {};
  Object.keys(map).forEach(function (id, i) { order[id] = i; });
  // Newest first (ties: the ones just added), so the oldest drop if it's full.
  var ids = Object.keys(map).filter(function (id) { return map[id] >= cutoff; })
    .sort(function (a, b) { return (map[b] - map[a]) || (order[b] - order[a]); });
  var keep = {}, parts = [], cur = {}, len = 2;
  ids.forEach(function (id) {
    var add = JSON.stringify(id).length + String(map[id]).length + 2;
    if (len + add > REVIEWED_PART_CHARS) { parts.push(cur); cur = {}; len = 2; }
    if (parts.length >= REVIEWED_PARTS) return;
    cur[id] = map[id]; keep[id] = map[id]; len += add;
  });
  if (parts.length < REVIEWED_PARTS) parts.push(cur);
  for (var n = 0; n < REVIEWED_PARTS; n++) props_().setProperty("REVIEWED_" + n, JSON.stringify(parts[n] || {}));
  return keep;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function doPost(e) {
  var req = {};
  try { req = JSON.parse((e && e.postData && e.postData.contents) || "{}"); } catch (err) { return jsonOut_({ ok: false, error: "Bad request." }); }
  try { return jsonOut_(handlePush(req)); } catch (err) { return jsonOut_({ ok: false, error: String(err.message || err) }); }
}
function doGet(e) {
  var action = e && e.parameter && e.parameter.action;
  if (action === "pushKey") return jsonOut_(handlePush({ action: "pushKey" }));
  return jsonOut_({ ok: true, app: "Money bank alerts", push: !!setting_("VAPID_PUBLIC", "") });
}

/* Run once on the hub script (Mitch's). Safe to run again: it keeps existing keys. */
function setupPush() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty("VAPID_PRIVATE")) {
    var k = makeVapidKeys_();
    props.setProperty("VAPID_PRIVATE", k.priv);
    props.setProperty("VAPID_PUBLIC", k.pub);
  }
  var test = utf8_("self-test " + Date.now());
  var sig = es256Sign_(unb64u_(props.getProperty("VAPID_PRIVATE")), test);
  if (!es256Verify_(unb64u_(props.getProperty("VAPID_PUBLIC")), test, sig)) throw new Error("Push key self-test failed. Do not deploy; tell Claude.");
  Logger.log("Push keys are ready and the self-test passed. Next: Deploy -> New deployment -> Web app " +
    "(Execute as: Me, Who has access: Anyone). Paste the /exec link in the Money app: Settings -> Notifications.");
}

/* Run by hand to see which phones get notifications. */
function listPushPhones() {
  var phones = pushPhones_();
  Logger.log(phones.length + " phone(s): " + phones.map(function (p) {
    return (p.label || "phone") + " (" + p.endpoint.split("/")[2] + ", added " + new Date(p.added).toDateString() + ")";
  }).join("; "));
}

/* Main job. Run by the 5-minute trigger, or by hand from the editor. */
function checkBankAlerts() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  var sentEntries = [];
  try {
    var live = setting_("MODE", "preview") === "live";
    var whoByAccount = {};
    try { whoByAccount = JSON.parse(setting_("WHO_BY_ACCOUNT", "{}")) || {}; } catch (e) {}
    var opts = { defaultWho: setting_("DEFAULT_WHO", ""), whoByAccount: whoByAccount };
    var sheet = logSheet_();
    var seen = seenIds_(sheet, live);
    var froms = SENDERS.map(function (s) { return s.domains.join(" OR "); }).join(" OR ");
    var q = "from:(" + froms + ") " + LOOKBACK;
    var list = Gmail.Users.Messages.list("me", { q: q, maxResults: MAX_PER_RUN });
    var ids = (list.messages || []).map(function (m) { return m.id; }).filter(function (id) { return !seen[id]; });
    var pushed = [];
    ids.reverse().forEach(function (id) {
      try { handleMessage_(id); }
      catch (err) { sheet.appendRow([new Date(), "", "", "", "error", "could not read this email: " + String(err.message || err), "", "", "", "", id]); }
    });
    function handleMessage_(id) {
      var msg = Gmail.Users.Messages.get("me", id, { format: "full" });
      var from = header_(msg, "From")[0] || "";
      var subject = header_(msg, "Subject")[0] || "";
      var row = [new Date(), new Date(Number(msg.internalDate)), from, subject];
      var sender = senderFor(from);
      if (!sender) { sheet.appendRow(row.concat(["skip", "not a listed bank", "", "", "", "", id])); return; }
      if (!dkimPasses(header_(msg, "Authentication-Results"), sender)) {
        sheet.appendRow(row.concat(["blocked", "failed Gmail's DKIM check for " + sender.domains[0] + "; possible fake", "", "", "", "", id]));
        return;
      }
      var r = parseAlert({ id: id, from: from, subject: subject, text: bodyText_(msg.payload) }, sender, {
        date: ymd_(msg.internalDate), defaultWho: opts.defaultWho, whoByAccount: opts.whoByAccount
      });
      var list = r.entries || [r.entry || {}];
      list.forEach(function (e) {
        var result = r.action;
        if (r.action === "log") {
          if (!live) result = "preview";
          else {
            try { send_(e); result = "sent"; sentEntries.push(e); pushed.push("$" + e.amount.toFixed(2) + " \u00b7 " + e.note.replace(" (auto)", "")); }
            catch (err) { sheet.appendRow(row.concat(["error", String(err.message || err), e.kind, e.amount, e.category, e.note, id])); return; }
          }
        }
        sheet.appendRow(row.concat([result, r.reason, e.kind || "", e.amount || "", e.category || "", e.note || "", id]));
      });
    }
    if (live) push_(pushed);
    // Marks a good run (kept for checks on the update history).
    props_().setProperty("LAST_RUN_OK", String(Date.now()));
  } finally {
    lock.releaseLock();
  }
  // After the lock is released, because sending a push takes the same lock.
  if (sentEntries.length) {
    try { notifyPhones_(sentEntries); } catch (err) { Logger.log("Phone notification failed: " + (err.message || err)); }
  }
}

function installTrigger() {
  removeTriggers();
  ScriptApp.newTrigger("checkBankAlerts").timeBased().everyMinutes(5).create();
  checkBankAlerts();
  Logger.log("Running every 5 minutes. Log: " + logSheet_().getParent().getUrl());
}

function removeTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "checkBankAlerts") ScriptApp.deleteTrigger(t);
  });
}

if (typeof module !== "undefined") {
  module.exports = { parseAlert: parseAlert, findPostedChecks: findPostedChecks, summaryAccount: summaryAccount, senderFor: senderFor, dkimPasses: dkimPasses, htmlToText: htmlToText,
    findMerchant: findMerchant, findAmountCents: findAmountCents, findLast4: findLast4, guessCategory: guessCategory, SENDERS: SENDERS,
    pushMessage: pushMessage, pushEndpointOk: pushEndpointOk, handlePush: handlePush, es256Sign_: es256Sign_, es256Verify_: es256Verify_,
    makeVapidKeys_: makeVapidKeys_, vapidJwt_: vapidJwt_, notifyPhones_: notifyPhones_ };
}
