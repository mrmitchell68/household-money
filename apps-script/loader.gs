/* Household Money bank alerts: loader. This is the only code in the Apps Script project.
 *
 * The real script is apps-script/bank-alerts.gs on the main branch of
 * github.com/mrmitchell68/household-money. This loader:
 *   1. Checks GitHub for a new copy at most every 10 minutes.
 *   2. Tests a new copy before using it: it must load without errors, have checkBankAlerts
 *      and doPost, and still read a sample Wells Fargo alert. A copy that fails is never used.
 *   3. Keeps the copy it runs, and the one before it, in Script Properties, so it keeps
 *      working if GitHub is down.
 *   4. If a new copy fails the first time checkBankAlerts runs it, goes straight back to the
 *      copy before it and never uses that new copy again.
 * Every change is written to the "Updates" tab of the Bank alerts log.
 *
 * So nobody has to paste code into this editor again: merge a pull request on GitHub and
 * both scripts pick it up within 10 minutes, including the Money notifications web link.
 * Pause updates: add a Script Property LOADER_UPDATES = off.
 */

var LOADER_URL = "https://raw.githubusercontent.com/mrmitchell68/household-money/main/apps-script/bank-alerts.gs";
var LOADER_EVERY_SEC = 600;
var LOADER_PART = 8000;
var LOADER_MAX = 300000;
var LOADER_EXPORTS = ["checkBankAlerts", "doPost", "doGet", "installTrigger", "removeTriggers", "setupPush", "listPushPhones", "parseAlert", "SENDERS", "logSheet_"];

/* ---------- pure helpers (tested in tests/test_loader.js) ---------- */

/* Runs the source in a sandbox and hands back its functions. Throws if it doesn't load. */
function loaderBuild(src) {
  var ret = LOADER_EXPORTS.map(function (n) { return JSON.stringify(n) + ": typeof " + n + " !== 'undefined' ? " + n + " : undefined"; }).join(", ");
  return new Function(String(src) + "\n;\nreturn { " + ret + " };")();
}

/* "" if the source is safe to run, or why not. */
function loaderProblem(src) {
  src = String(src || "");
  if (!src.trim()) return "the file is empty";
  if (src.length > LOADER_MAX) return "the file is too big";
  if (/^\s*</.test(src)) return "GitHub sent a web page, not code";
  var app;
  try { app = loaderBuild(src); } catch (e) { return "the code does not load: " + String((e && e.message) || e).slice(0, 150); }
  if (typeof app.checkBankAlerts !== "function") return "checkBankAlerts is missing";
  if (typeof app.doPost !== "function") return "doPost (the web link) is missing";
  if (typeof app.parseAlert !== "function" || !app.SENDERS) return "parseAlert is missing";
  try {
    var wf = app.SENDERS.filter(function (s) { return s.name === "Wells Fargo"; })[0];
    var r = app.parseAlert({ id: "selftest", from: "Wells Fargo <alerts@notify.wellsfargo.com>",
      subject: "Your card was used for an online, phone, or mail purchase",
      text: "Card ending in 6307\nMerchant detail AMAZON MKTPLACE PMTS\nAmount $20.21" }, wf, { date: "2026-12-21", defaultWho: "Mitch" });
    if (!r || r.action !== "log" || !r.entry || r.entry.amount !== 20.21) return "it no longer reads a sample Wells Fargo purchase";
  } catch (e2) {
    return "reading a sample alert failed: " + String((e2 && e2.message) || e2).slice(0, 150);
  }
  return "";
}

function loaderSplit(src, size) {
  var parts = [];
  for (var i = 0; i < src.length; i += size) parts.push(src.slice(i, i + size));
  return parts;
}

/* ---------- Apps Script only ---------- */

function loaderProps_() { return PropertiesService.getScriptProperties(); }

function loaderHash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8).map(function (b) {
    return ("0" + (b & 255).toString(16)).slice(-2);
  }).join("").slice(0, 16);
}

/* Stored copies: "CUR" (the one in use) and "PREV" (the one before). */
function loaderRead_(slot) {
  var p = loaderProps_(), n = Number(p.getProperty("LOADER_" + slot + "_N") || 0), out = "";
  for (var i = 0; i < n; i++) out += p.getProperty("LOADER_" + slot + "_" + i) || "";
  return n ? { src: out, hash: p.getProperty("LOADER_" + slot + "_HASH") || "" } : null;
}

function loaderWrite_(slot, src, hash) {
  var p = loaderProps_(), old = Number(p.getProperty("LOADER_" + slot + "_N") || 0);
  var parts = loaderSplit(src, LOADER_PART), set = {};
  parts.forEach(function (part, i) { set["LOADER_" + slot + "_" + i] = part; });
  set["LOADER_" + slot + "_N"] = String(parts.length);
  set["LOADER_" + slot + "_HASH"] = hash;
  p.setProperties(set);
  for (var i = parts.length; i < old; i++) p.deleteProperty("LOADER_" + slot + "_" + i);
}

function loaderLog_(app, result, detail) {
  try {
    var ss = app.logSheet_().getParent();
    var sh = ss.getSheetByName("Updates");
    if (!sh) { sh = ss.insertSheet("Updates"); sh.appendRow(["When", "Result", "Details"]); sh.setFrozenRows(1); }
    sh.appendRow([new Date(), result, String(detail || "").slice(0, 500)]);
  } catch (e) { /* the log is a convenience; never stop a run for it */ }
  Logger.log(result + ": " + detail);
}

/* Looks for a new copy on GitHub. Returns a message for the log, or "". */
function loaderRefresh_() {
  var p = loaderProps_();
  if (String(p.getProperty("LOADER_UPDATES") || "").toLowerCase() === "off") return "";
  var cache = CacheService.getScriptCache();
  if (cache.get("LOADER_CHECKED")) return "";
  cache.put("LOADER_CHECKED", "1", LOADER_EVERY_SEC);
  var res;
  try { res = UrlFetchApp.fetch(LOADER_URL + "?nocache=" + Date.now(), { muteHttpExceptions: true, followRedirects: true }); }
  catch (e) { return ""; }
  if (res.getResponseCode() !== 200) return "";
  var src = res.getContentText(), hash = loaderHash_(src);
  var cur = loaderRead_("CUR");
  if (cur && cur.hash === hash) return "";
  if (hash === p.getProperty("LOADER_BLOCKED") || hash === p.getProperty("LOADER_REFUSED")) return "";
  var why = loaderProblem(src);
  if (why) { p.setProperty("LOADER_REFUSED", hash); return "refused|GitHub copy " + hash + " not used because " + why; }
  if (cur) loaderWrite_("PREV", cur.src, cur.hash);
  loaderWrite_("CUR", src, hash);
  p.setProperty("LOADER_UNPROVEN", hash);
  return "updated|now using GitHub copy " + hash + (cur ? " (was " + cur.hash + ")" : "");
}

function loaderRollBack_(why) {
  var p = loaderProps_(), cur = loaderRead_("CUR"), prev = loaderRead_("PREV");
  if (!cur || !prev || prev.hash === cur.hash) return false;
  p.setProperty("LOADER_BLOCKED", cur.hash);
  loaderWrite_("CUR", prev.src, prev.hash);
  p.deleteProperty("LOADER_UNPROVEN");
  var app = loaderBuild(prev.src);
  loaderLog_(app, "rolled back", "copy " + cur.hash + " failed (" + String(why).slice(0, 200) + "), so copy " + prev.hash + " is back. " + cur.hash + " won't be used again.");
  return true;
}

var LOADER_APP_ = null;
function loaderApp_() {
  if (LOADER_APP_) return LOADER_APP_;
  var note = "";
  try { note = loaderRefresh_(); } catch (e) { note = ""; }
  var cur = loaderRead_("CUR");
  if (!cur) throw new Error("No copy of the bank alerts code yet, and GitHub could not be reached. It will try again on the next run.");
  try {
    LOADER_APP_ = loaderBuild(cur.src);
  } catch (e) {
    if (loaderRollBack_(e && e.message || e)) return loaderApp_();
    throw e;
  }
  if (note) loaderLog_(LOADER_APP_, note.split("|")[0], note.split("|")[1]);
  return LOADER_APP_;
}

/* Runs one of the real script's functions. A new copy that fails its first real run is rolled back. */
function loaderRun_(name, args) {
  var app = loaderApp_(), p = loaderProps_(), unproven = p.getProperty("LOADER_UNPROVEN");
  try {
    var out = app[name].apply(null, args || []);
    if (unproven && name === "checkBankAlerts") p.deleteProperty("LOADER_UNPROVEN");
    return out;
  } catch (e) {
    if (unproven && loaderRollBack_(e && e.message || e)) {
      LOADER_APP_ = null;
      return loaderApp_()[name].apply(null, args || []);
    }
    throw e;
  }
}

/* What the triggers, the web link and the editor's Run button call. */
function checkBankAlerts() { return loaderRun_("checkBankAlerts", []); }
function doPost(e) { return loaderRun_("doPost", [e]); }
function doGet(e) { return loaderRun_("doGet", [e]); }
function installTrigger() { return loaderRun_("installTrigger", []); }
function removeTriggers() { return loaderRun_("removeTriggers", []); }
function setupPush() { return loaderRun_("setupPush", []); }
function listPushPhones() { return loaderRun_("listPushPhones", []); }

/* Run from the editor to fetch the newest GitHub copy right away. */
function updateNow() {
  CacheService.getScriptCache().remove("LOADER_CHECKED");
  LOADER_APP_ = null;
  loaderApp_();
  var cur = loaderRead_("CUR");
  Logger.log("Using GitHub copy " + (cur ? cur.hash : "none") + ".");
}

if (typeof module !== "undefined") {
  module.exports = { loaderBuild: loaderBuild, loaderProblem: loaderProblem, loaderSplit: loaderSplit };
}
