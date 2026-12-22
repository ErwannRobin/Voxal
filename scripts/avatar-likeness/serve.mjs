// Reads a file a page asked for, and nothing outside `root`.
import fs from 'node:fs';
import path from 'node:path';

export function readUnder(root, urlPath) {
  const base = path.resolve(root);
  let file;
  try { file = path.resolve(base, '.' + decodeURIComponent(urlPath)); } catch { return null; }
  if (!file.startsWith(base + path.sep)) return null;
  try { return fs.readFileSync(file); } catch { return null; }
}
