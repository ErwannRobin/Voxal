// Google's GLR-small face tracker, TFLite → ONNX (docs/avatar-lookalike.md, Landmarks).
//
//   node scripts/tongue-convert.mjs model.tflite out.onnx
//
// Why not run the .tflite: LiteRT.js 2.6.0 takes the whole model on WebGPU and
// returns WRONG points (much the same face whatever the picture), with no error.
// ONNX Runtime Web, which the matting engines already use, gives the right ones.
//
// No dependency, on purpose: it runs in the web deploy (scripts/tongue-fetch.sh),
// where there is no Python. It reads the few TFLite fields it needs and writes
// the few ONNX ones, knows only the operations this model uses, and stops on
// anything else. The output is a pure function of the input, so it has a pinned
// sha256 too.
//
// Two changes besides the format: the picture goes in as float32 0-255 (the model's
// first step was that cast), and the weights are stored as float16 and widened when the
// session loads, which halves the download and moves no point by a visible amount.
import fs from 'node:fs';

const [, , IN, OUT] = process.argv;
if (!IN || !OUT) { console.error('usage: node scripts/tongue-convert.mjs model.tflite out.onnx'); process.exit(1); }
const buf = fs.readFileSync(IN);

// --- FlatBuffers, read only -------------------------------------------------
const field = (t, id) => {
  const vt = t - buf.readInt32LE(t), at = 4 + id * 2;
  const o = at < buf.readUInt16LE(vt) ? buf.readUInt16LE(vt + at) : 0;
  return o ? t + o : 0;
};
const ref = (p) => p + buf.readUInt32LE(p);
const u8 = (t, id, d = 0) => { const p = field(t, id); return p ? buf.readUInt8(p) : d; };
const i32 = (t, id, d = 0) => { const p = field(t, id); return p ? buf.readInt32LE(p) : d; };
const table = (t, id) => { const p = field(t, id); return p ? ref(p) : 0; };
const vec = (t, id, read, size) => {
  const p = field(t, id);
  if (!p) return [];
  const v = ref(p);
  return Array.from({ length: buf.readUInt32LE(v) }, (_, i) => read(v + 4 + i * size));
};
const tables = (t, id) => vec(t, id, ref, 4);
const ints = (t, id) => vec(t, id, (p) => buf.readInt32LE(p), 4);

const model = ref(0);
const codes = tables(model, 1).map((c) => Math.max(u8(c, 0), i32(c, 3)));
const graph = tables(model, 2)[0];
const buffers = tables(model, 4);
const FLOAT32 = 0, INT32 = 2;
const tensors = tables(graph, 0).map((t, i) => {
  const p = field(buffers[i32(t, 2)], 0), v = p ? ref(p) : 0;
  return { name: 't' + i, shape: ints(t, 0), type: u8(t, 1), data: v ? buf.subarray(v + 4, v + 4 + buf.readUInt32LE(v)) : null };
});

// --- Protocol buffers, write only -------------------------------------------
const varint = (n) => { const o = []; let v = BigInt.asUintN(64, BigInt(n)); do { const b = Number(v & 127n); v >>= 7n; o.push(v ? b | 128 : b); } while (v); return Buffer.from(o); };
const num = (id, n) => Buffer.concat([varint(id << 3), varint(n)]);
const len = (id, b) => { b = typeof b === 'string' ? Buffer.from(b) : b; return Buffer.concat([varint(id << 3 | 2), varint(b.length), b]); };
const msg = (...parts) => Buffer.concat(parts.flat());

const DT = { f32: 1, i64: 7, f16: 10 };
const nodes = [], inits = [];
let made = 0;
const fresh = () => 'x' + made++;
const attr = (name, v) => len(5, Array.isArray(v)
  ? msg(len(1, name), v.map((x) => num(8, x)), num(20, 7))
  : msg(len(1, name), num(3, v), num(20, 2)));
function node(op, inputs, attrs = {}, output = fresh()) {
  nodes.push(len(1, msg(inputs.map((i) => len(1, i)), len(2, output), len(3, output + '_' + op), len(4, op), Object.entries(attrs).map(([k, v]) => attr(k, v)))));
  return output;
}
const init = (name, type, shape, raw) => { inits.push(len(5, msg(shape.map((d) => num(1, d)), num(2, type), len(8, name), len(9, raw)))); return name; };
const int64s = (list) => { const b = Buffer.alloc(list.length * 8); list.forEach((v, i) => b.writeBigInt64LE(BigInt(v), i * 8)); return init(fresh(), DT.i64, [list.length], b); };

// float32 → float16, to nearest, ties to even.
const f32 = new Float32Array(1), bits = new Uint32Array(f32.buffer);
function half(v) {
  f32[0] = v;
  const s = bits[0] >>> 16 & 0x8000, e = (bits[0] >>> 23 & 255) - 112, m = bits[0] & 0x7fffff;
  if (e >= 31) throw new Error('weight does not fit in float16: ' + v);
  if (e < -10) return s;
  const full = e > 0 ? e << 23 | m : m | 0x800000, shift = e > 0 ? 13 : 14 - e;
  const q = full >>> shift, rest = full & (1 << shift) - 1, mid = 1 << shift - 1;
  return s | q + (rest > mid || (rest === mid && q & 1) ? 1 : 0);
}

const floats = (t) => new Float32Array(Uint8Array.from(t.data).buffer);
// Large tensors as float16 + Cast (folded when the session loads); the rest as is.
function weights(values, shape) {
  if (values.length < 64) return init(fresh(), DT.f32, shape, Buffer.from(values.buffer, values.byteOffset, values.byteLength));
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeUInt16LE(half(v), i * 2));
  return node('Cast', [init(fresh(), DT.f16, shape, b)], { to: DT.f32 });
}
const seen = new Map();
function use(i) {
  const t = tensors[i];
  if (!t.data) return t.name;
  if (t.type !== FLOAT32) throw new Error('constant of type ' + t.type);
  if (!seen.has(i)) seen.set(i, weights(floats(t), t.shape));
  return seen.get(i);
}
function permuted(values, shape, perm) {
  const out = new Float32Array(values.length), to = perm.map((p) => shape[p]);
  const strides = shape.map((_, i) => shape.slice(i + 1).reduce((a, b) => a * b, 1));
  const at = new Array(shape.length).fill(0);
  for (let i = 0; i < out.length; i++) {
    out[i] = values[perm.reduce((s, p, k) => s + at[k] * strides[p], 0)];
    for (let k = at.length - 1; k >= 0 && ++at[k] === to[k]; k--) at[k] = 0;
  }
  return weights(out, to);
}
const consts = (i) => { const d = tensors[i].data; if (tensors[i].type !== INT32) throw new Error('expected int32'); return Array.from({ length: d.length / 4 }, (_, k) => d.readInt32LE(k * 4)); };

const plain = { 0: 'Add', 18: 'Mul', 41: 'Sub', 42: 'Div', 47: 'Exp', 57: 'Min', 63: 'LessOrEqual', 64: 'Where', 101: 'Abs', 158: 'Sign' };
// An operation's built-in activation: none or a RELU, which becomes its own node.
function activated(kind, output, make) {
  if (kind > 1) throw new Error('fused activation ' + kind);
  if (kind) node('Relu', [make(undefined)], {}, output); else make(output);
}
const none = (o, id) => { if (o && u8(o, id)) throw new Error('fused activation'); };
const input = ints(graph, 1)[0], outputs = ints(graph, 2);
let picture = null;

function conv(ins, out, o, deep) {
  const x = tensors[ins[0]], w = tensors[ins[1]], y = tensors[out];
  const stride = [i32(o, 2, 1), i32(o, 1, 1)], dil = deep ? [i32(o, 6, 1), i32(o, 5, 1)] : [i32(o, 5, 1), i32(o, 4, 1)];
  const kernel = w.shape.slice(1, 3);
  const pad = [0, 1].map((k) => u8(o, 0) ? 0 : Math.max(0, (y.shape[k + 1] - 1) * stride[k] + (kernel[k] - 1) * dil[k] + 1 - x.shape[k + 1]));
  const before = pad.map((p) => p >> 1);
  const c = node('Conv', [
    node('Transpose', [use(ins[0])], { perm: [0, 3, 1, 2] }),
    permuted(floats(w), w.shape, deep ? [3, 0, 1, 2] : [0, 3, 1, 2]),
    ...(ins[2] >= 0 ? [use(ins[2])] : []),
  ], { kernel_shape: kernel, strides: stride, dilations: dil, group: deep ? x.shape[3] : 1, pads: [...before, pad[0] - before[0], pad[1] - before[1]] });
  activated(u8(o, deep ? 4 : 3), y.name, (to) => node('Transpose', [c], { perm: [0, 2, 3, 1] }, to));
}

for (const op of tables(graph, 3)) {
  const code = codes[i32(op, 0)], ins = ints(op, 1), out = ints(op, 2)[0], y = tensors[out], o = table(op, 4);
  if (plain[code]) {
    activated(o && code <= 42 ? u8(o, 0) : 0, y.name, (to) => node(plain[code], ins.map(use), {}, to));
    continue;
  }
  switch (code) {
    case 53:    // CAST: only the picture's, which now comes in as float32
      if (ins[0] !== input || y.type !== FLOAT32) throw new Error('unexpected CAST');
      picture = y;
      break;
    case 2: none(o, 1); node('Concat', ins.map(use), { axis: i32(o, 0) }, y.name); break;
    case 3: conv(ins, out, o, false); break;
    case 4: conv(ins, out, o, true); break;
    case 9: {   // FULLY_CONNECTED
      none(o, 0);
      const w = tensors[ins[1]];
      let x = use(ins[0]);
      if (!u8(o, 2) && tensors[ins[0]].shape.length !== 2) x = node('Reshape', [x, int64s([-1, w.shape[1]])]);
      const bias = ins[2] >= 0;
      const m = node('MatMul', [x, permuted(floats(w), w.shape, [1, 0])], {}, bias ? undefined : y.name);
      if (bias) node('Add', [m, use(ins[2])], {}, y.name);
      break;
    }
    case 22: node('Reshape', [use(ins[0]), int64s(y.shape)], {}, y.name); break;
    case 25: node('Softmax', [use(ins[0])], { axis: -1 }, y.name); break;
    case 39: node('Transpose', [use(ins[0])], { perm: consts(ins[1]) }, y.name); break;
    case 40: node('ReduceMean', [use(ins[0]), int64s(consts(ins[1]))], { keepdims: u8(o, 0) }, y.name); break;
    case 76: node('Reciprocal', [node('Sqrt', [use(ins[0])])], {}, y.name); break;
    case 126: { // BATCH_MATMUL
      const side = (i, adj) => {
        const n = tensors[i].shape.length, perm = Array.from({ length: n }, (_, k) => k < n - 2 ? k : 2 * n - 3 - k);
        return adj ? node('Transpose', [use(i)], { perm }) : use(i);
      };
      node('MatMul', [side(ins[0], u8(o, 0)), side(ins[1], u8(o, 1))], {}, y.name);
      break;
    }
    case 150: {
      const a = u8(o, 0);
      nodes.push(len(1, msg(len(1, use(ins[0])), len(2, y.name), len(3, y.name + '_Gelu'), len(4, 'Gelu'), a ? len(5, msg(len(1, 'approximate'), len(4, 'tanh'), num(20, 3))) : [])));
      break;
    }
    default: throw new Error('operation ' + code + ' is not handled');
  }
}

const value = (id, name, shape) => len(id, msg(len(1, name), len(2, len(1, msg(num(1, DT.f32), len(2, msg(shape.map((d) => len(1, num(1, d))))))))));
// The points (1 x 729 x 2, pixels of the 448 px picture) and their variances.
const named = outputs.map((i) => [tensors[i].shape[2] === 2 ? 'points' : 'variances', tensors[i]]);
named.forEach(([name, t]) => node('Identity', [t.name], {}, name));
fs.writeFileSync(OUT, msg(
  num(1, 9), len(2, 'voxal tongue-convert'),
  len(7, msg(nodes, len(2, 'glr_head_small'), inits, value(11, picture.name, picture.shape), named.map(([name, t]) => value(12, name, t.shape)))),
  len(8, msg(len(1, ''), num(2, 20))),
));
