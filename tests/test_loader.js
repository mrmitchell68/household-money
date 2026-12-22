const assert = require("assert");
const fs = require("fs");
const path = require("path");
const L = require("../apps-script/loader.gs");
const real = fs.readFileSync(path.join(__dirname, "../apps-script/bank-alerts.gs"), "utf8");

assert.equal(L.loaderProblem(real), "", "the real script must pass");
const app = L.loaderBuild(real);
["checkBankAlerts", "doPost", "doGet", "installTrigger", "removeTriggers", "setupPush", "listPushPhones", "logSheet_"].forEach(n =>
  assert.equal(typeof app[n], "function", n));

const bad = {
  "file name only": "apps-script/bank-alerts.gs",
  "empty": "  ",
  "web page": "<!DOCTYPE html><html>404</html>",
  "syntax error": real + "\nfunction (",
  "no checkBankAlerts": real.replace("function checkBankAlerts(", "function checkBankAlertsX("),
  "no doPost": real.replace("function doPost(", "function doPostX("),
  "broken amounts": real.replace("function findAmountCents(text) {", "function findAmountCents(text) { return null;"),
  "throws on load": "throw new Error('boom');\n" + real,
};
for (const [name, src] of Object.entries(bad)) assert.notEqual(L.loaderProblem(src), "", name + " must be refused");

const parts = L.loaderSplit(real, 8000);
assert.equal(parts.join(""), real);
assert(parts.every(p => p.length <= 8000));
console.log("loader tests passed (" + parts.length + " parts)");
