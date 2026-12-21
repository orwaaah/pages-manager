// Builds the app for hosting: node app/build.mjs [outDir]  (default: dist)
// Puts rules.js (the same file the server uses) into the page, stamps a version, and copies the
// service worker, the manifest and the icons.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || path.join(here, '..', 'dist'));
let html = fs.readFileSync(path.join(here, 'index.html'), 'utf8');
const rules = fs.readFileSync(path.join(here, '..', 'supabase', 'functions', 'pm-api', 'rules.js'), 'utf8')
  .replace(/^export /gm, '');
if (html.split('/*RULES*/').length !== 2) throw new Error('index.html: expected one /*RULES*/');
html = html.replace('/*RULES*/', () => rules);
const version = crypto.createHash('sha256').update(html).digest('hex').slice(0, 12);
html = html.replace('</head>', `<script>window.PM_VERSION = '${version}';</script>\n</head>`);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'icons'), { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.writeFileSync(path.join(out, 'sw.js'), fs.readFileSync(path.join(here, 'sw.js'), 'utf8').replace('__VERSION__', version));
fs.copyFileSync(path.join(here, 'manifest.webmanifest'), path.join(out, 'manifest.webmanifest'));
// A shared card's page (Share link in the app): opened by anyone with its link, without the app.
fs.copyFileSync(path.join(here, 'share.html'), path.join(out, 'share.html'));
for (const f of fs.readdirSync(path.join(here, 'icons'))) fs.copyFileSync(path.join(here, 'icons', f), path.join(out, 'icons', f));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
console.log('Built ' + out + ' (version ' + version + ')');
