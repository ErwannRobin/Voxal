// The photo of the "looks like me" avatar as it goes between people: whose head it
// is (Google's 32 identity numbers), the face at rest, and the picture of the skin and
// the hair, a JPEG laid out for the 3D head. docs/avatar-lookalike.md. No imports, no DOM.
//
// Bytes: version, how many identity numbers, how many of the resting face, the style
// it is drawn in, those numbers (one signed byte each), then the JPEG.

export const VERSION = 1;
// The picture, in px: the skin, SIDE x SIDE, and under it the hair seen from the front
// (photo-hair.js), HAIR x HAIR: its colours, and beside them how much of each place is hair.
export const SIDE = 1024, HAIR = 512, HIGH = SIDE + HAIR;
export const MAX_BYTES = 131072;      // main.js holds the same limit: AVATAR_PHOTO_BYTES
// A place in this list travels: it only grows at its end. photo-look.js draws them.
export const PHOTO_STYLES = ['natural', 'film', 'comic', 'manga', 'clear', 'yellow', 'blue', 'paint', 'sketch', 'pop', 'statue'];
const HEAD = 4, K = 32, IDENTITY = 4, HABIT = 1.5;   // what a byte's 127 stands for

// The expressions of the resting face, in the wire's order: the head file's own.
export const restingShapes = (head) => head.shapes.map((s) => s[0]).filter((n) => !n.startsWith('tongue'));

const pack = (v, range) => Math.max(-127, Math.min(127, Math.round(v / range * 127))) & 255;
const unpack = (b, range) => Math.max(-127, b > 127 ? b - 256 : b) / 127 * range;

// skin: RGBA, SIDE x SIDE; hair: { pixels: RGBA, HAIR x HAIR } or null → the whole
// picture's pixels
export function layOut(skin, hair) {
  const out = new Uint8ClampedArray(SIDE * HIGH * 4);
  out.set(skin);
  for (let y = 0; y < HAIR; y++) for (let x = 0; x < HAIR; x++) {
    const from = 4 * (y * HAIR + x), to = 4 * ((SIDE + y) * SIDE + x), a = hair ? hair.pixels[from + 3] : 0;
    for (let c = 0; c < 3; c++) { out[to + c] = hair ? hair.pixels[from + c] : 0; out[to + 4 * HAIR + c] = a; }
    out[to + 3] = out[to + 4 * HAIR + 3] = 255;
  }
  return out;
}

// jpeg: Uint8Array. → Uint8Array
export function encodePhoto({ identity, habit, jpeg, style = 'natural' }, names) {
  const at = HEAD + K + names.length, out = new Uint8Array(at + jpeg.length);
  out[0] = VERSION; out[1] = K; out[2] = names.length; out[3] = Math.max(0, PHOTO_STYLES.indexOf(style));
  for (let k = 0; k < K; k++) out[HEAD + k] = pack(identity[k] || 0, IDENTITY);
  names.forEach((n, i) => { out[HEAD + K + i] = pack(habit[n] || 0, HABIT); });
  out.set(jpeg, at);
  return out;
}

// The size a JPEG says it has, or null: read before it is decoded, since a few
// kilobytes can unpack into gigabytes.
export function jpegSize(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b[i + 7] << 8 | b[i + 8], b[i + 5] << 8 | b[i + 6]];
    if (m === 0xda || m === 0xd9) return null;
    i += 2 + (b[i + 2] << 8 | b[i + 3]);
  }
  return null;
}

// From another device: anything unexpected is null, and every number is in range.
// → { identity: [32], habit: { name: weight }, style, jpeg: Uint8Array }
export function decodePhoto(bytes, names) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_BYTES || bytes.length < HEAD || bytes[0] !== VERSION || bytes[1] !== K) return null;
  const n = bytes[2], style = PHOTO_STYLES[bytes[3]], jpeg = bytes.subarray(HEAD + K + n), size = jpegSize(jpeg);
  if (!style || !size || size[0] !== SIDE || size[1] !== HIGH) return null;
  const habit = {};
  // Another build's list of expressions: the face at rest is left out.
  if (n === names.length) names.forEach((name, i) => { habit[name] = unpack(bytes[HEAD + K + i], HABIT); });
  return { identity: Array.from({ length: K }, (_, k) => unpack(bytes[HEAD + k], IDENTITY)), habit, style, jpeg };
}
