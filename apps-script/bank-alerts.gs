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
var MARKETING_SENDER = /(?:^|[^a-z])(rewards?|offers?|marketing|promo(?:tions)?|communications?|news(?:letter)?|deals|benefits)(?:[^a-z]|$)/i;
var MARKETING_SUBJECT = /\b(offer|rewards?|bonus|earn|exclusive|pre-?approved|congratulations|with your name on it|you(?:'|\u2019)re invited|limited time|upgrade|apply now|points)\b/i;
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
  var m = labeled || text.match(/\$\s?([\d,]+\.\d{2})/);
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
    [subject, /\btransaction with\s+(.+)$/i],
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

/* Returns { action: "log"|"skip"|"check", reason, entry } with entry in the app's sync shape. */
function parseAlert(msg, sender, opts) {
  opts = opts || {};
  var subject = squash(msg.subject);
  var text = squash(msg.text);
  var all = subject + "\n" + text;
  var fromAddr = String(msg.from || "").toLowerCase().replace(/^.*</, "").replace(/>.*$/, "");
  if (MARKETING_SENDER.test(fromAddr) || MARKETING_SUBJECT.test(subject)) {
    return { action: "skip", reason: "ad or newsletter, not a transaction alert" };
  }
  var head = subject + "\n" + text.slice(0, 600);
  var clearDeposit = !sender.card && STRONG_DEPOSIT.some(function (p) { return p.test(head); });
  for (var i = 0; i < SKIP_PATTERNS.length; i++) {
    if (clearDeposit && !ALWAYS_SKIP.some(function (p) { return p.source === SKIP_PATTERNS[i].source; })) continue;
    if (SKIP_PATTERNS[i].test(subject) || SKIP_PATTERNS[i].test(text.slice(0, 600))) {
      return { action: "skip", reason: "not a purchase or deposit (" + SKIP_PATTERNS[i].source.replace(/\\b/g, "") + ")" };
    }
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
  var errors = {};
  for (var i = 0; i < rows.length; i++) {
    // In preview, everything already in the log is done. Once live, "preview" rows
    // are looked at one more time so they get sent; "error" rows are retried.
    var result = results[i][0];
    if (!rows[i][0]) continue;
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

/* Main job. Run by the 5-minute trigger, or by hand from the editor. */
function checkBankAlerts() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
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
      var e = r.entry || {};
      var result = r.action;
      if (r.action === "log") {
        if (!live) result = "preview";
        else {
          try { send_(e); result = "sent"; pushed.push("$" + e.amount.toFixed(2) + " \u00b7 " + e.note.replace(" (auto)", "")); }
          catch (err) { sheet.appendRow(row.concat(["error", String(err.message || err), e.kind, e.amount, e.category, e.note, id])); return; }
        }
      }
      sheet.appendRow(row.concat([result, r.reason, e.kind || "", e.amount || "", e.category || "", e.note || "", id]));
    }
    if (live) push_(pushed);
  } finally {
    lock.releaseLock();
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
  module.exports = { parseAlert: parseAlert, senderFor: senderFor, dkimPasses: dkimPasses, htmlToText: htmlToText,
    findMerchant: findMerchant, findAmountCents: findAmountCents, findLast4: findLast4, guessCategory: guessCategory, SENDERS: SENDERS };
}
