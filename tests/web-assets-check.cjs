'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {check,finalize} = require('../scripts/web-assets');
const required = require('../scripts/web-assets.json');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'witt-assets-'));
try {
 let html = required.map(name => `<script src="/vault/${name}?v=old"></script>`).join('\n');
 for (const name of required) fs.writeFileSync(path.join(root,name), '// fixture');
 fs.writeFileSync(path.join(root,'index.html'), html);
 assert.throws(()=>check(root, html.replace(/<script[^>]*input-autocomplete[^>]*><\/script>/,'')), /Required asset omitted/);
 fs.unlinkSync(path.join(root,required[0]));
 assert.throws(()=>check(root,html),/Missing asset/);
 fs.writeFileSync(path.join(root,required[0]),'// fixture');
 finalize(root);
 let built=fs.readFileSync(path.join(root,'index.html'),'utf8');
 assert.match(built,/input-autocomplete\.[a-f0-9]{16}\.js/);
 assert.ok(!built.includes('?v=old'));
 finalize(root);assert.equal(fs.readFileSync(path.join(root,'index.html'),'utf8'),built);
 const name=built.match(/src="\/vault\/([^"?]+)/)[1];
 fs.writeFileSync(path.join(root,name),'// corrupt');
 assert.throws(()=>check(root,built,true),/hash mismatch/);
 console.log('PASS: missing scripts, absent files, stable fingerprints and corrupt assets');
} finally {fs.rmSync(root,{recursive:true,force:true});}
