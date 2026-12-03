'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const required = require('./web-assets.json');
const refs = /\b(src|href)=(['"])(\/vault\/[^'"?#]+)(?:\?[^'"]*)?\2/g;
function check(root, html, fingerprinted = false) {
 const seen = new Set();
 for (const match of html.matchAll(refs)) {
  const name = match[3].slice(7);
  if (!/\.(js|css)$/.test(name)) continue;
  const file = path.resolve(root, name);
  if (!file.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(file)) throw new Error(`Missing asset: ${name}`);
  const fingerprint = name.match(/\.([a-f0-9]{16})\.(js|css)$/);
  if (fingerprint && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0,16) !== fingerprint[1]) throw new Error(`Asset hash mismatch: ${name}`);
  const original = fingerprinted ? name.replace(/\.[a-f0-9]{16}(?=\.(js|css)$)/, '') : name;
  if (seen.has(original)) throw new Error(`Duplicate asset: ${original}`);
  seen.add(original);
 }
 for (const name of required) if (!seen.has(name)) throw new Error(`Required asset omitted: ${name}`);
}
function finalize(root) {
 const file = path.join(root, 'index.html');
 let html = fs.readFileSync(file, 'utf8');
 check(root, html, true);
 html = html.replace(refs, (all, attr, quote, url) => {
  if (!/\.(js|css)$/.test(url) || /\.[a-f0-9]{16}\.(js|css)$/.test(url)) return all;
  const source = path.join(root, url.slice(7));
  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0,16);
  const target = source.replace(/\.(js|css)$/, `.${hash}.$1`);
  fs.copyFileSync(source, target);
  return `${attr}=${quote}${url.replace(/\.(js|css)$/, `.${hash}.$1`)}${quote}`;
 });
 check(root, html, true);
 fs.writeFileSync(file, html);
 console.log('PASS: required scripts, styles and content-addressed assets');
}
if (require.main === module) {
 const root = path.resolve(process.argv[2] || 'web-dist');
 if (process.argv.includes('--check')) check(root, fs.readFileSync(path.join(root,'index.html'),'utf8'), true);
 else finalize(root);
}
module.exports = {check, finalize};
