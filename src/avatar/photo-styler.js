// Has a photo (photo.js) drawn over in a style, away from the page's thread. The worker
// lives a while after the last one: somebody who tries styles tries several.
let worker = null, timer = null, count = 0;
const waiting = new Map(), KEPT = 24, kept = new Map(), LIVES_MS = 20000;

function close() {
  clearTimeout(timer);
  if (worker) worker.terminate();
  worker = null;
  waiting.forEach(({ no }) => no(new Error('closed')));
  waiting.clear();
}

function open() {
  worker = new Worker(new URL('photo-worker.js', import.meta.url), { type: 'module' });
  const fail = (e) => { waiting.forEach(({ no }) => no(e)); waiting.clear(); close(); };
  worker.onerror = (e) => fail(new Error(e.message || 'worker'));
  worker.onmessage = ({ data }) => {
    if (data.type === 'failed') fail(new Error(data.error));
    if (data.type !== 'styled') return;
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (w) w.ok(data.bytes);
    clearTimeout(timer);
    if (!waiting.size) timer = setTimeout(close, LIVES_MS);
  };
  worker.postMessage({ type: 'load', assets: new URL('../assets/', import.meta.url).href, glr: false });
}

// photo: { id, bytes }; glasses: whether the person wears some. → Promise of the bytes of its drawing
export function drawPhoto(photo, style, glasses = false) {
  const key = [photo.id, style, !!glasses].join(' ');
  if (kept.has(key)) return kept.get(key);
  if (!worker) open();
  clearTimeout(timer);
  const id = ++count, made = new Promise((ok, no) => { waiting.set(id, { ok, no }); worker.postMessage({ type: 'style', id, bytes: photo.bytes, style, glasses: !!glasses }); });
  kept.set(key, made);
  made.catch(() => kept.delete(key));
  if (kept.size > KEPT) kept.delete(kept.keys().next().value);
  return made;
}
