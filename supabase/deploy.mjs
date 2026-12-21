// Deploys the server function through the Supabase Management API (no CLI or Docker needed):
//   SUPABASE_ACCESS_TOKEN=... node supabase/deploy.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PROJECT = 'gsalqgczyoekswljfemz';
const SLUG = 'pm-api';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'functions', SLUG);

const form = new FormData();
// verify_jwt off: the function checks its own tokens (pms_ sign-ins, pmk_ agent keys), never Supabase's.
form.append('metadata', JSON.stringify({ entrypoint_path: 'index.ts', name: SLUG, verify_jwt: false }));
for (const [f, type] of [['index.ts', 'application/typescript'], ['rules.js', 'application/javascript']]) {
  form.append('file', new Blob([fs.readFileSync(path.join(dir, f))], { type }), f);
}
const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT}/functions/deploy?slug=${SLUG}`, {
  method: 'POST', headers: { authorization: 'Bearer ' + (process.env.SUPABASE_ACCESS_TOKEN || '') }, body: form
});
const out = await res.text();
if (!res.ok) throw new Error('Deploy failed (' + res.status + '): ' + out);
const d = JSON.parse(out);
console.log('Deployed ' + SLUG + ' · version ' + d.version + ' · ' + d.status);
