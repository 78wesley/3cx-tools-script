#!/usr/bin/env node
// Builds 3cx-tools.user.js, the file Tampermonkey installs and updates from GitHub, from the files in src/:
//   src/header.js      the userscript header (@name, @version, @match, ...) and the notes under it
//   src/NNN-name.js    the code, in the order of their numbers. Together they are one script inside one function: what a
//                      file declares at its top level, every other file can use, and nothing leaks into the page. Code
//                      that runs while the script loads can only use what files with a lower number declare. Numbers go
//                      in steps of ten, so a new file fits in between.
// The build indents each file by two spaces into that function, checks that @version and VERSION agree and that the
// result is valid JavaScript (a syntax error is reported with its file and line in src/), and writes the file only when
// it changes. No packages needed: plain Node.js.
//
//   node build.js                   build once
//   node build.js --watch           build again whenever a file in src/ changes
//   node build.js --check           only check that 3cx-tools.user.js is what src/ builds (exit code 1 if not)
//   node build.js --copy-to <file>  also write the build there, such as a Windows folder for the development userscript
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, 'src');
const OUT = path.join(__dirname, '3cx-tools.user.js');
const PART = /^\d{3}-[a-z0-9-]+\.js$/;

const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '');

function build() {
  const files = fs.readdirSync(SRC).filter((f) => PART.test(f)).sort();
  const stray = fs.readdirSync(SRC).filter((f) => f.endsWith('.js') && f !== 'header.js' && !PART.test(f));
  if (stray.length) throw new Error(`these files in src/ don't have a name like 123-name.js: ${stray.join(', ')}`);
  const head = `${read('header.js')}\n\n(function () {\n  'use strict';\n  if (window.top !== window.self) return; // never inside iframes\n\n`;
  // Where each file starts in the build, to name the file and line of an error
  const starts = [];
  let line = head.split('\n').length;
  const parts = files.map((f) => {
    const text = read(f).split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
    starts.push([line, f]);
    line += text.split('\n').length + 1; // and the blank line after it
    return text;
  });
  const out = `${head}${parts.join('\n\n')}\n})();`;
  const where = (n) => { const s = starts.filter(([at]) => at <= n).pop(); return s ? `src/${s[1]}:${n - s[0] + 1}` : `src/header.js:${n}`; };

  const meta = /^\/\/ @version\s+(\S+)/m.exec(read('header.js'))?.[1], code = /^ {2}const VERSION = '([^']+)';/m.exec(out)?.[1];
  if (!meta || meta !== code) throw new Error(`@version in src/header.js (${meta}) and VERSION in the code (${code}) must be the same`);
  try {
    new vm.Script(out, { filename: 'build' });
  } catch (e) {
    const n = Number(/build:(\d+)/.exec(e.stack)?.[1]);
    throw new Error(`${e.message}${n ? ` at ${where(n)}` : ''}`);
  }
  return { out, files };
}

function write(copyTo) {
  const t = Date.now();
  try {
    const { out, files } = build();
    const same = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === out;
    if (!same) fs.writeFileSync(OUT, out);
    if (copyTo) fs.writeFileSync(copyTo, out);
    console.log(`${new Date().toLocaleTimeString()} ${same ? 'unchanged' : 'built'}: 3cx-tools.user.js from ${files.length} files${copyTo ? `, copied to ${copyTo}` : ''} (${Date.now() - t} ms)`);
    return true;
  } catch (e) {
    console.error(`${new Date().toLocaleTimeString()} not built: ${e.message}`);
    return false;
  }
}

const args = process.argv.slice(2);
const copyTo = args.includes('--copy-to') ? args[args.indexOf('--copy-to') + 1] : null;
if (args.includes('--copy-to') && !copyTo) { console.error('--copy-to needs a file name'); process.exit(2); }

if (args.includes('--check')) {
  try {
    const { out } = build();
    const now = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (now === out) { console.log('3cx-tools.user.js is up to date with src/.'); process.exit(0); }
    console.error('3cx-tools.user.js is not what src/ builds. Run: node build.js');
    process.exit(1);
  } catch (e) {
    console.error(`src/ does not build: ${e.message}`);
    process.exit(1);
  }
} else if (args.includes('--watch')) {
  write(copyTo);
  let timer = null;
  fs.watch(SRC, () => { clearTimeout(timer); timer = setTimeout(() => write(copyTo), 100); });
  console.log('Watching src/ (Ctrl+C to stop).');
} else {
  process.exit(write(copyTo) ? 0 : 1);
}
