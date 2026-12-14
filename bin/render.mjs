// Render a WAV from the command line.
//   node bin/render.mjs --seed 7 --seconds 180 --bpm 140 --key D --scale minor --out out/   (or --minutes 3)
//   node bin/render.mjs --layers heart=1,drone=1,am=1.5,broadcast=1,tape=0.6
//   node bin/render.mjs --all            (every layer at level 1)
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const SJ = require(join(dirname(fileURLToPath(import.meta.url)), '..', 'engine.js'));

const args = process.argv.slice(2), opt = {}, layers = {};
let out = '.', all = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i], v = args[i + 1];
  if (a === '--all') { all = true; continue; }
  if (a === '--out') { out = v; i++; continue; }
  if (a === '--layers') { for (const kv of v.split(',')) { const [k, l] = kv.split('='); layers[k] = l === undefined ? 1 : +l; } i++; continue; }
  if (a.startsWith('--')) { opt[a.slice(2)] = isNaN(+v) ? v : +v; i++; }
}
if (all) for (const l of SJ.LAYERS) if (!(l.id in layers)) layers[l.id] = 1;
opt.layers = layers;
const res = SJ.render(opt, (m, f) => process.stderr.write(`\r${String(Math.round(f * 100)).padStart(3)}%  ${m.padEnd(24)}`));
process.stderr.write('\n');
mkdirSync(out, { recursive: true });
const name = `smooth-jazz_${res.info.seed}_${res.info.bpm}bpm.wav`;
writeFileSync(join(out, name), Buffer.from(SJ.toWav(res, res.info.seed)));
console.log(JSON.stringify({ file: join(out, name), ...res.info, chords: undefined }, null, 1));
