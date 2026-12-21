/* Household Money: keeps this Apps Script project in step with GitHub.
 *
 * Every hour it reads apps-script/bank-alerts.gs and apps-script/updater.gs from the
 * main branch of github.com/mrmitchell68/household-money. If they changed, it:
 *   1. Checks the new code first: it must load without errors, still have the main
 *      functions, and still read a sample Wells Fargo alert correctly. Bad code is refused.
 *   2. Saves a version of the code that works now, so it can go back.
 *   3. Installs the new code and points the "Money notifications" web link at it.
 *   4. Watches the next runs. If checkBankAlerts has not finished once within 20 minutes,
 *      it puts the saved version back and won't install that same code again.
 * Every step is written to the "Updates" tab of the Bank alerts log.
 *
 * Only code merged into main on GitHub is installed, so nothing changes until you merge.
 * Needs: the Google Apps Script API turned on at script.google.com/home/usersettings, and the
 * script.projects and script.deployments scopes in appsscript.json. Run installAutoUpdate once.
 * Pause it: add a Script Property AUTO_UPDATE = off.
 */

var UPDATE_RAW = "https://raw.githubusercontent.com/mrmitchell68/household-money/main/apps-script/";
var UPDATE_FILES = [{ name: "Code", path: "bank-alerts.gs" }, { name: "Updater", path: "updater.gs" }];
var UPDATE_API = "https://script.googleapis.com/v1/projects/";
var UPDATE_WATCH_MS = 20 * 60 * 1000;
var UPDATE_MAX_BYTES = 400000;

/* ---------- pure helpers (tested in tests/test_updater.js) ---------- */

function normSource(s) {
  return String(s || "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\s+$/, "") + "\n";
}

/* Returns "" if the code is safe to install, or why not. */
function codeProblem(code, updater) {
  if (!code || !updater) return "a file is missing";
  if (code.length + updater.length > UPDATE_MAX_BYTES) return "the files are too big";
  if (/^\s*</.test(code) || /^\s*</.test(updater)) return "GitHub sent a web page, not code";
  var got;
  try {
    // Load both files in a sandbox, the way Apps Script would, and hand back what matters.
    got = new Function(code + "\n;\n" + updater +
      "\n;return { check: typeof checkBankAlerts, post: typeof doPost, update: typeof autoUpdate, parse: typeof parseAlert === 'function' ? parseAlert : null, senders: typeof SENDERS !== 'undefined' ? SENDERS : null };")();
  } catch (e) {
    return "the code does not load: " + String((e && e.message) || e).slice(0, 150);
  }
  if (got.check !== "function") return "checkBankAlerts is missing";
  if (got.post !== "function") return "doPost (the web link) is missing";
  if (got.update !== "function") return "autoUpdate is missing, so updates would stop";
  if (!got.parse || !got.senders) return "parseAlert is missing";
  try {
    var wf = got.senders.filter(function (s) { return s.name === "Wells Fargo"; })[0];
    var r = got.parse({ id: "selftest", from: "Wells Fargo <alerts@notify.wellsfargo.com>",
      subject: "Your card was used for an online, phone, or mail purchase",
      text: "Card ending in 6307\nMerchant detail AMAZON MKTPLACE PMTS\nAmount $20.21" }, wf, { date: "2026-12-21", defaultWho: "Mitch" });
    if (!r || r.action !== "log" || !r.entry || r.entry.amount !== 20.21) return "it no longer reads a sample Wells Fargo purchase";
  } catch (e2) {
    return "reading a sample alert failed: " + String((e2 && e2.message) || e2).slice(0, 150);
  }
  return "";
}

/* What to do about a recent update: "wait", "keep" or "rollback". */
function updateVerdict(updatedAt, lastOkAt, now) {
  if (!updatedAt) return "keep";
  if (lastOkAt && lastOkAt > updatedAt) return "keep";
  return now - updatedAt > UPDATE_WATCH_MS ? "rollback" : "wait";
}

/* ---------- Apps Script only ---------- */

function updProps_() { return PropertiesService.getScriptProperties(); }

function updApi_(method, path, body) {
  var opts = { method: method, muteHttpExceptions: true, headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() } };
  if (body) { opts.contentType = "application/json"; opts.payload = JSON.stringify(body); }
  var res = UrlFetchApp.fetch(UPDATE_API + path, opts);
  var code = res.getResponseCode(), text = res.getContentText();
  if (code < 200 || code >= 300) {
    if (code === 403 && /has not been used|is disabled|SERVICE_DISABLED|User has not enabled/i.test(text)) {
      throw new Error("Turn on the Google Apps Script API at script.google.com/home/usersettings");
    }
    throw new Error("Apps Script API answered " + code + ": " + text.slice(0, 200));
  }
  return text ? JSON.parse(text) : {};
}

function updLog_(result, detail) {
  try {
    var ss = logSheet_().getParent();
    var sh = ss.getSheetByName("Updates");
    if (!sh) { sh = ss.insertSheet("Updates"); sh.appendRow(["When", "Result", "Details"]); sh.setFrozenRows(1); }
    sh.appendRow([new Date(), result, String(detail || "").slice(0, 500)]);
  } catch (e) {
    Logger.log("Update log failed: " + e);
  }
  Logger.log(result + ": " + detail);
}

function updHash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s).map(function (b) {
    return ("0" + (b & 255).toString(16)).slice(-2);
  }).join("").slice(0, 16);
}

/* Points every versioned web app deployment (the "Money notifications" link) at a version. */
function updDeployments_(id, version) {
  var list = updApi_("get", id + "/deployments").deployments || [];
  var moved = 0;
  list.forEach(function (d) {
    var cfg = d.deploymentConfig || {};
    if (!cfg.versionNumber) return; // the Head deployment always runs the newest code
    updApi_("put", id + "/deployments/" + d.deploymentId, { deploymentConfig: {
      scriptId: id, versionNumber: version, manifestFileName: cfg.manifestFileName || "appsscript", description: cfg.description || ""
    } });
    moved++;
  });
  return moved;
}

function updInstall_(id, files, label) {
  updApi_("put", id + "/content", { files: files });
  var v = updApi_("post", id + "/versions", { description: label.slice(0, 100) });
  var moved = updDeployments_(id, v.versionNumber);
  return { version: v.versionNumber, moved: moved };
}

function updRollBackIfNeeded_(id) {
  var p = updProps_();
  var at = Number(p.getProperty("UPDATE_AT") || 0), ok = Number(p.getProperty("LAST_RUN_OK") || 0);
  var verdict = updateVerdict(at, ok, Date.now());
  if (verdict === "wait") return "wait";
  if (verdict === "keep") { if (at) { p.deleteProperty("UPDATE_AT"); updLog_("kept", "the new code ran fine"); } return "keep"; }
  var good = Number(p.getProperty("UPDATE_GOOD_VERSION") || 0);
  if (!good) { p.deleteProperty("UPDATE_AT"); updLog_("problem", "the update has not run successfully and there is no saved version to go back to"); return "keep"; }
  var old = updApi_("get", id + "/content?versionNumber=" + good);
  var r = updInstall_(id, old.files, "Rolled back to version " + good);
  p.setProperty("UPDATE_BLOCKED", p.getProperty("UPDATE_HASH") || "");
  p.deleteProperty("UPDATE_AT");
  updLog_("rolled back", "checkBankAlerts did not finish after the update, so version " + good + " is back (now version " + r.version + "). That GitHub code won't be installed again.");
  return "rolled back";
}

/* Runs every hour. */
function autoUpdate() {
  var p = updProps_();
  if (String(p.getProperty("AUTO_UPDATE") || "").toLowerCase() === "off") return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return;
  try {
    var id = ScriptApp.getScriptId();
    if (updRollBackIfNeeded_(id) !== "keep") return;

    var remote = {};
    UPDATE_FILES.forEach(function (f) {
      var res = UrlFetchApp.fetch(UPDATE_RAW + f.path + "?nocache=" + Date.now(), { muteHttpExceptions: true, followRedirects: true });
      if (res.getResponseCode() !== 200) throw new Error("GitHub answered " + res.getResponseCode() + " for " + f.path);
      remote[f.name] = res.getContentText();
    });
    var hash = updHash_(remote.Code + "\n" + remote.Updater);
    if (hash === p.getProperty("UPDATE_BLOCKED")) return;

    var current = updApi_("get", id + "/content").files || [];
    var byName = {};
    current.forEach(function (f) { byName[f.name] = f; });
    var changed = UPDATE_FILES.some(function (f) {
      return !byName[f.name] || normSource(byName[f.name].source) !== normSource(remote[f.name]);
    });
    if (!changed) { p.setProperty("UPDATE_CHECKED", new Date().toISOString()); return; }

    var why = codeProblem(remote.Code, remote.Updater);
    if (why) {
      if (p.getProperty("UPDATE_REFUSED") !== hash) updLog_("refused", "the GitHub code was not installed because " + why);
      p.setProperty("UPDATE_REFUSED", hash);
      return;
    }

    var keep = updApi_("post", id + "/versions", { description: "Working code before auto-update" });
    var files = current.filter(function (f) {
      return !UPDATE_FILES.some(function (u) { return u.name === f.name; });
    }).concat(UPDATE_FILES.map(function (u) {
      return { name: u.name, type: "SERVER_JS", source: remote[u.name] };
    }));
    var r = updInstall_(id, files, "Auto-update from GitHub " + hash);
    p.setProperties({ UPDATE_GOOD_VERSION: String(keep.versionNumber), UPDATE_AT: String(Date.now()), UPDATE_HASH: hash });
    updLog_("updated", "installed GitHub code " + hash + " as version " + r.version + "; web links moved: " + r.moved + ". Saved version " + keep.versionNumber + " to go back to.");
  } catch (e) {
    var msg = String((e && e.message) || e);
    if (p.getProperty("UPDATE_LAST_ERROR") !== msg) updLog_("error", msg);
    p.setProperty("UPDATE_LAST_ERROR", msg);
  } finally {
    lock.releaseLock();
  }
}

/* Run once from the editor. Approve the permission screen it shows. */
function installAutoUpdate() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "autoUpdate") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("autoUpdate").timeBased().everyHours(1).create();
  updProps_().deleteProperty("UPDATE_LAST_ERROR");
  autoUpdate();
  Logger.log("Auto-update is on. It checks GitHub every hour. See the Updates tab of the Bank alerts log.");
}

if (typeof module !== "undefined") {
  module.exports = { normSource: normSource, codeProblem: codeProblem, updateVerdict: updateVerdict, UPDATE_WATCH_MS: UPDATE_WATCH_MS };
}
