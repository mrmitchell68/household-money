// Auto-updater: refuses broken code, keeps or rolls back updates. Pure Node.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const U = require("./_load_gs.js")("../apps-script/updater.gs");
const code = fs.readFileSync(path.resolve(__dirname, "../apps-script/bank-alerts.gs"), "utf8");
const updater = fs.readFileSync(path.resolve(__dirname, "../apps-script/updater.gs"), "utf8");

// The real files pass.
assert.equal(U.codeProblem(code, updater), "");

// Dec 21: Code.gs was replaced with its own file name. That must be refused.
assert.match(U.codeProblem("apps-script/bank-alerts.gs", updater), /does not load/);
// Syntax error
assert.match(U.codeProblem(code + "\nfunction (", updater), /does not load/);
// A GitHub error page instead of code
assert.match(U.codeProblem("<!DOCTYPE html><html>404</html>", updater), /web page/);
// Missing pieces
assert.match(U.codeProblem(code.replace("function checkBankAlerts(", "function checkBankAlertsOld("), updater), /checkBankAlerts/);
assert.match(U.codeProblem(code.replace("function doPost(", "function doPostOld("), updater), /doPost/);
assert.match(U.codeProblem(code, updater.replace("function autoUpdate(", "function autoUpdateOld(")), /autoUpdate/);
assert.match(U.codeProblem("", updater), /missing/);
// Code that loads but no longer reads alerts
assert.match(U.codeProblem(code.replace("function findAmountCents(text) {", "function findAmountCents(text) { return 0;"), updater), /sample Wells Fargo/);
// Top-level runtime error
assert.match(U.codeProblem("throw new Error('boom');\n" + code, updater), /does not load: boom/);

// Same code with only trailing spaces or Windows line endings is not a change.
assert.equal(U.normSource("a  \r\nb\n\n"), U.normSource("a\nb"));
assert.notEqual(U.normSource("a\nb"), U.normSource("a\nc"));

// Keep or roll back
const W = U.UPDATE_WATCH_MS, t = 1_000_000_000;
assert.equal(U.updateVerdict(0, 0, t), "keep");
assert.equal(U.updateVerdict(t, t + 5, t + 10), "keep");          // ran fine after the update
assert.equal(U.updateVerdict(t, t - 5, t + W - 1), "wait");       // not run yet, still waiting
assert.equal(U.updateVerdict(t, t - 5, t + W + 1), "rollback");   // never ran fine: go back
assert.equal(U.updateVerdict(t, 0, t + W + 1), "rollback");

console.log("updater tests: OK");
