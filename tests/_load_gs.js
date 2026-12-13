// Node won't require a .gs file directly; load it as plain JS.
const fs = require("node:fs"), path = require("node:path"), Module = require("node:module");
module.exports = (rel) => {
  const file = path.resolve(__dirname, rel);
  const m = new Module(file, module);
  m.filename = file;
  m._compile(fs.readFileSync(file, "utf8"), file);
  return m.exports;
};
