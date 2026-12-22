#!/usr/bin/env node
//
// Copy MediaPipe's vision_bundle.mjs with its usage logger switched off.
//
//   node scripts/seg-patch.mjs <vision_bundle.mjs from node_modules> <destination>
//
// Since 1.2.0 every MediaPipe task POSTs usage metrics to
// https://odml.pa.googleapis.com/v1/log, once a minute and again when it is
// closed, and the package has no option to turn that off. Called by
// seg-assets.sh, so web, desktop and the mobile apps (which fetch this file from
// web.voxal.app) all get the patched copy. See "MediaPipe's usage logger" in
// docs/video-effects.md.
//
// The patterns are minified code, so they only fit the pinned version. Anything
// unexpected is an error and writes nothing: a build must stop rather than ship
// the logger. After a bump, find the new patterns (search the bundle for
// `odml.pa`), and check with tests/e2e/unit-seg-telemetry.spec.js.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const LOG_HOST = 'odml.pa.googleapis.com';

const PATCHES = [
  {
    // The logger's own "a send failed, stop logging" state, from the start:
    // nothing is queued, no timer runs, and flush() returns at once.
    what: 'the logger starts stopped',
    from: 'this.h=setInterval(()=>{this.flush()},6e4)',
    to: 'this.error=Error("usage logging removed by Voxal")',
  },
  {
    // And no address, should a send ever be reached: data: never leaves the page.
    what: 'the logging address',
    from: `url:"https://${LOG_HOST}/v1/log"`,
    to: 'url:"data:,"',
  },
];

export function patchBundle(source) {
  let out = source;
  for (const { what, from, to } of PATCHES) {
    const found = out.split(from).length - 1;
    if (found !== 1) throw new Error(`${what}: expected the pattern once, found it ${found} times: ${from}`);
    out = out.replace(from, () => to);
  }
  if (out.includes(LOG_HOST)) throw new Error(`${LOG_HOST} is still in the patched bundle`);
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [src, dst] = process.argv.slice(2);
  if (!src || !dst) {
    console.error('usage: node scripts/seg-patch.mjs <source> <destination>');
    process.exit(2);
  }
  try {
    fs.writeFileSync(dst, patchBundle(fs.readFileSync(src, 'utf8')));
  } catch (e) {
    // Never leave an earlier, possibly unpatched, copy behind to be shipped.
    fs.rmSync(dst, { force: true });
    console.error(`✗ MediaPipe's usage logger could not be removed: ${e.message}`);
    console.error('  The bundle has changed; update PATCHES in scripts/seg-patch.mjs.');
    process.exit(1);
  }
}
