"""Bake Google's GNM head into the one small file the avatar camera draws.

    python3 scripts/gnm-convert.py gnm_openxr_head.npz src/assets/avatar/gnm-head.bin

Run through `make gnm-head`, which downloads the input (sha256-pinned) and the
Python packages into a throwaway venv. The output is committed: nobody needs
Python to run Voxal. See docs/avatar-camera.md (*The GNM head*).

Input: GNM Head v4.0, OpenXR variant (Apache-2.0, google/gnm-v4 on Hugging
Face) — the 17,821-vertex head with 68 NAMED expressions, which is what lets a
tracker that speaks ARKit blendshapes drive it without a learned mapping.

What is changed on the way (Apache-2.0 asks that changes be stated):
  - the outer corneas are dropped, and the expressions a webcam cannot measure
    (the tongue's directions);
  - identity is cut to its first ID_COMPONENTS components;
  - expressions are stored sparse (they touch 7% of the vertices);
  - hair and eyebrows, which GNM does not have, are added: patches of its own
    skin, subdivided and pushed out along the normal, so they inherit the
    identity, the expressions and the skinning of the skin under them;
  - ambient occlusion and per-vertex material classes are baked in.

File: 'VXGH', uint32 header length, JSON header, then the arrays, each aligned
to 4 bytes. The header names every array: {type, offset, length}.
"""

import json
import struct
import sys

import numpy as np
import trimesh
from scipy.spatial import cKDTree

ID_COMPONENTS = 8
DROP_EXPR = {'tongue_left', 'tongue_right', 'tongue_up', 'tongue_down'}
DELTA_MIN = 0.0001          # metres: an expression moving a vertex less is noise

# Per-vertex classes; src/avatar/gnm-head.js colours by them.
SKIN, SOCK, GUM, TEETH, TONGUE, SCLERA, IRIS, PUPIL, LASH, HAIR, BROW, CLOTH = range(12)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def normals(v, f):
    n = np.zeros_like(v)
    fn = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    for i in range(3):
        np.add.at(n, f[:, i], fn)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def subdivide(attrs, f):
    """Midpoint subdivision of every per-vertex array in `attrs` (axis 0)."""
    e = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), axis=1)
    u, inv = np.unique(e, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    n, k = len(attrs[0]), len(f)
    ab, bc, ca = n + inv[:k], n + inv[k:2 * k], n + inv[2 * k:]
    a, b, c = f.T
    nf = np.concatenate([np.stack(t, 1) for t in ((a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca))])
    return [np.concatenate([x, (x[u[:, 0]] + x[u[:, 1]]) / 2]) for x in attrs], nf


def compact(attrs, f):
    used, inv = np.unique(f, return_inverse=True)
    return [x[used] for x in attrs], inv.reshape(f.shape)


def main(src, dst):
    z = np.load(src, allow_pickle=False)
    G = {k: g > 0.5 for k, g in zip(z['vertex_group_names'], z['vertex_groups'])}
    names = [str(n) for n in z['expression_names']]
    keep = [i for i, n in enumerate(names) if n not in DROP_EXPR]
    names = [names[i] for i in keep]
    V = z['template_vertex_positions'].astype(np.float64)
    # Vertex first, so that one fancy index takes a patch of everything.
    E = z['expression_basis'][keep].transpose(1, 0, 2).astype(np.float64)
    B = z['vertex_identity_basis'][:ID_COMPONENTS].transpose(1, 0, 2).astype(np.float64)
    W = z['skinning_weights'].T.astype(np.float64)
    F = z['triangles'].astype(np.int64)

    cls = np.full(len(V), SKIN)
    for group, c in (('mouth_sock', SOCK), ('gums', GUM), ('teeth', TEETH), ('tongue', TONGUE),
                     ('scleras', SCLERA), ('irises', IRIS), ('pupils', PUPIL)):
        cls[G[group]] = c

    # GNM's pupils are wide open (3 of the iris's 5 mm). Close them to a lit
    # room's, letting the iris follow.
    for side in ('left', 'right'):
        eye = np.flatnonzero(G[side + '_eye'] & (G['irises'] | G['pupils']))
        mid = (V[eye].min(0) + V[eye].max(0)) / 2
        d = V[eye, :2] - mid[:2]
        r = np.linalg.norm(d, axis=1)
        rp, ri = r[cls[eye] == PUPIL].max(), r.max()
        nr = np.where(r <= rp, r * 0.62, rp * 0.62 + (r - rp) * (ri - rp * 0.62) / (ri - rp))
        V[eye, :2] = mid[:2] + d * (nr / np.maximum(r, 1e-9))[:, None]

    # At rest the tongue covers the lower teeth of an open mouth: draw it back.
    V[G['tongue']] += [0, -0.007, -0.009]

    N = normals(V, F)

    # --- Soft masks painted on the skin: lips, blush -------------------------
    edges = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
    def blur(m, n):
        m = m.astype(np.float64)
        deg = np.bincount(edges.reshape(-1), minlength=len(V))
        for _ in range(n):
            s = np.bincount(edges[:, 0], m[edges[:, 1]], len(V)) + np.bincount(edges[:, 1], m[edges[:, 0]], len(V))
            m = 0.5 * m + 0.5 * s / np.maximum(deg, 1)
        return m
    lips = np.clip(blur(G['upper_lip'] | G['lower_lip'], 1) * 1.15, 0, 1)
    front = V[:, 2] > 0.05
    blush = np.exp(-(((np.abs(V[:, 0]) - 0.046) / 0.017) ** 2 + ((V[:, 1] - 0.263) / 0.014) ** 2)) * front
    blush = np.maximum(blush, 0.55 * np.exp(-((V[:, 0] / 0.012) ** 2 + ((V[:, 1] - 0.268) / 0.012) ** 2)) * front)
    blush = np.maximum(blush, 0.6 * blur(G['ears'], 2))

    # --- Ambient occlusion ----------------------------------------------------
    # The mouth is baked open: baked shut, every tooth would be black.
    jaw = names.index('jaw_drop')
    inner = np.isin(cls, (SOCK, GUM, TEETH, TONGUE))
    ext = G['eye_exteriors']
    Fa = F[~ext[F].any(1)]
    rng = np.random.default_rng(7)
    def occlusion(v, who, dist, rays=128):
        mesh = trimesh.Trimesh(v, Fa, process=False)
        n = normals(v, Fa)[who]
        d = rng.normal(size=(len(who), rays, 3))
        d /= np.linalg.norm(d, axis=2, keepdims=True)
        d = d + n[:, None, :]                       # cosine-weighted
        d /= np.maximum(np.linalg.norm(d, axis=2, keepdims=True), 1e-9)
        o = np.repeat(v[who] + n * 2e-4, rays, 0)
        loc, ri, _ = mesh.ray.intersects_location(o, d.reshape(-1, 3), multiple_hits=False)
        t = np.full(len(o), np.inf)
        t[ri] = np.linalg.norm(loc - o[ri], axis=1)
        return 1 - np.clip(1 - t / dist, 0, 1).reshape(len(who), rays).mean(1)
    ao = np.ones(len(V))
    who = np.flatnonzero(~inner & ~ext)
    ao[who] = occlusion(V, who, 0.06)
    who = np.flatnonzero(inner)
    ao[who] = occlusion(V + 0.7 * E[:, jaw], who, 0.05)
    ao = np.where(cls == SOCK, ao * 0.6, blur(ao, 1))
    ao = np.where(cls == TEETH, np.where(G['lower_teeth_and_gums'], 0.3, 0.45) + 0.5 * np.minimum(1, ao * 1.3), ao)
    # The lights cast no shadows: the back teeth would shine as if outside.
    ao = np.where(inner, ao * (0.3 + 0.7 * smoothstep(0.092, 0.122, V[:, 2])), ao)
    ao = np.where(G['eyes'], 0.62 + 0.38 * ao, ao)

    # The rim of the upper lid, where the lashes are: skin touching the eyeball.
    tree = cKDTree(V[ext])
    near, _ = tree.query(V)
    rim = G['skin'] & (near < 0.0012) & (V[:, 1] > 0.3025) & (V[:, 2] > 0.1)
    cls[rim & (cls == SKIN)] = LASH

    # --- Hair and eyebrows ------------------------------------------------------
    # A patch of skin pushed out by `lift(p)`; where the lift is negative the
    # patch is under the skin, so the outline is a smooth intersection rather
    # than the mesh's own zigzag.
    parts = []
    lifts = []
    skin = G['skin_exterior']
    def patch(mask, levels, lift, c, name):
        f = F[mask[F].all(1)]
        attrs, f = compact([V, E, B, W, N], f)
        for _ in range(levels):
            attrs, f = subdivide(attrs, f)
        v, e, b, w, n = attrs
        n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)
        # One lift per style: the styles share the patch, its identity and its
        # expressions, and differ by one number a vertex.
        t = np.stack([fn(v) for fn in lift], 1)
        live = (t.max(1)[f] > -0.0004).any(1)          # drop what is under the skin in all of them
        (v, e, b, w, n, t), f = compact([v, e, b, w, n, t], f[live])
        if len(lift) > 1:
            lifts.append((name, n, t))
        else:
            v = v + n * t
        parts.append(dict(name=name, v=v, e=e, b=b, w=w, f=f, cls=np.full(len(v), c),
                          aux=np.clip(t.max(1) / max(t.max(), 1e-6), 0, 1), ao=np.ones(len(v))))

    def hairline(v, table):
        a = np.degrees(np.arctan2(np.abs(v[:, 0]), v[:, 2] - 0.02))
        xs, ys = zip(*table)
        fine = np.linspace(0, 180, 181)
        base = np.interp(fine, xs, ys)
        k = np.hanning(17); k /= k.sum()
        base = np.convolve(np.pad(base, 8, mode='edge'), k, 'valid')
        return np.interp(a, fine, base), a

    SHORT = [(0, .357), (22, .358), (38, .353), (54, .340), (66, .318), (75, .289), (84, .289), (93, .309),
             (112, .309), (124, .262), (140, .232), (180, .222)]
    LONG = [(0, .356), (22, .352), (38, .343), (54, .325), (66, .295), (75, .272), (180, .20)]
    def hair(table, top, side, groove, part=None, fringe=0.0):
        def lift(v):
            h, a = hairline(v, table)
            # An uneven edge: a ruler-straight one reads as a helmet.
            h = h + 0.0015 * np.sin(v[:, 0] * 95 + 0.8) + 0.0006 * np.sin(v[:, 0] * 330 + 1.0)
            d = v[:, 1] - h
            up = smoothstep(0.33, 0.395, v[:, 1])
            T = side + (top - side) * up
            slope = 0.62 + fringe * smoothstep(0.03, 0.09, v[:, 2])
            if part is not None:
                T = T * (1 + 0.35 * np.clip(-(v[:, 0] - part) / 0.06, -1, 1) * up)
                T = T - 0.006 * np.exp(-((v[:, 0] - part) / 0.0045) ** 2) * up * smoothstep(-0.06, 0.02, v[:, 2])
            t = np.where(d > 0, T * (1 - np.exp(-np.maximum(d, 0) * slope / T)), np.maximum(d * 0.6, -0.002))
            s = np.sin(v[:, 0] * 420 + 7 * np.sin(v[:, 2] * 22 + v[:, 0] * 26)) * 0.65 \
                + np.sin(v[:, 0] * 760 + v[:, 2] * 50 + 3 * np.sin(v[:, 1] * 45)) * 0.35
            return t + groove * s * smoothstep(0.004, 0.013, t)
        return lift
    scalp = skin & (V[:, 1] > 0.19) & ~G['ears']
    patch(scalp, 1, [hair(SHORT, 0.014, 0.006, 0.0009), hair(SHORT, 0.022, 0.008, 0.0012, part=0.028, fringe=0.4),
                     hair(SHORT, 0.0045, 0.0030, 0.0), hair(LONG, 0.013, 0.013, 0.0008, part=-0.004)], HAIR, 'hair')

    # Long hair hangs: a curtain round the back and sides, over the ears.
    nu, nv = 72, 22
    az = np.radians(np.linspace(58, 302, nu))
    ys = np.linspace(0.352, 0.128, nv)
    grid = []
    for j, y in enumerate(ys):
        q = j / (nv - 1)
        rx = np.interp(y, [.128, .17, .22, .27, .31, .352], [.083, .092, .097, .098, .0965, .083])
        rz = np.interp(y, [.128, .17, .22, .27, .31, .352], [.074, .082, .094, .106, .112, .102])
        lock = 1 + (0.012 + 0.02 * q) * np.sin(az * 15 + 1.5 * np.sin(q * 5)) + 0.008 * np.sin(az * 37 + 3 * q)
        x, zz = np.sin(az) * rx * lock, 0.008 + np.cos(az) * rz * lock
        # The front edges curve in under the jaw.
        edge = np.exp(-((np.degrees(az) - 58) / 14) ** 2) + np.exp(-((np.degrees(az) - 302) / 14) ** 2)
        x = x * (1 - 0.10 * edge * smoothstep(0.55, 1, q))
        grid.append(np.stack([x, np.full(nu, y) + 0.004 * np.sin(az * 15) * smoothstep(0.8, 1, q), zz], 1))
    v = np.concatenate(grid)
    i, j = np.meshgrid(np.arange(nu - 1), np.arange(nv - 1))
    o = (j * nu + i).reshape(-1)
    f = np.concatenate([np.stack([o, o + nu, o + 1], 1), np.stack([o + 1, o + nu, o + nu + 1], 1)])
    _, host = cKDTree(V[scalp]).query(v)
    host = np.flatnonzero(scalp)[host]
    w = np.zeros((len(v), 4)); w[:, 1] = 0.55 + 0.45 * smoothstep(0.13, 0.24, v[:, 1]); w[:, 0] = 1 - w[:, 1]
    parts.append(dict(name='curtain', v=v, e=np.zeros((len(v),) + E.shape[1:]), b=B[host], w=w, f=f,
                      cls=np.full(len(v), HAIR), aux=0.35 + 0.4 * smoothstep(0.13, 0.3, v[:, 1]), ao=np.ones(len(v))))

    # A crew-neck shirt: GNM's own bust pushed out, then shoulders and a chest
    # grown from the bust's lower rim, which GNM does not have.
    def shirt(v):
        a = np.degrees(np.arctan2(np.abs(v[:, 0]), v[:, 2] + 0.01))
        d = np.interp(a, [0, 60, 120, 180], [0.099, 0.128, 0.150, 0.152]) - v[:, 1]
        return np.where(d > 0, 0.0055 * (1 - np.exp(-d * 1.4 / 0.0055)), d * 0.7)
    patch(skin & (V[:, 1] < 0.17), 1, [shirt], CLOTH, 'shirt')
    p = parts[-1]
    e2 = np.concatenate([p['f'][:, [0, 1]], p['f'][:, [1, 2]], p['f'][:, [2, 0]]])
    _, first, count = np.unique(np.sort(e2, 1), axis=0, return_index=True, return_counts=True)
    rim = np.unique(e2[first[count == 1]])
    rim = rim[p['aux'][rim] > 0.6]                       # the other rim is the collar, under the skin
    ang = np.arctan2(p['v'][rim, 0], p['v'][rim, 2] + 0.01)
    rim = rim[np.argsort(ang)]; ang = np.sort(ang)
    m = len(rim)
    P0 = p['v'][rim]
    out = np.stack([np.sin(ang), np.zeros(m), np.cos(ang)], 1)
    P2 = np.stack([0.198 * np.sign(out[:, 0]) * np.abs(out[:, 0]) ** 0.8, np.full(m, 0.02), -0.012 + 0.108 * out[:, 2]], 1)
    P1 = np.stack([P2[:, 0] * 0.96, P0[:, 1] - 0.012, P0[:, 2] * 0.3 + P2[:, 2] * 0.7], 1)
    rings, prev = [], rim
    f = [p['f']]
    base_n = len(p['v'])
    ts = np.linspace(0, 1, 9)[1:]
    for k, t in enumerate(list(ts) + [None]):
        rings.append(P2 + [0, -0.22, 0] if t is None else (1 - t) ** 2 * P0 + 2 * t * (1 - t) * P1 + t * t * P2)
        cur = base_n + k * m + np.arange(m)
        a1, b1 = np.roll(prev, -1), np.roll(cur, -1)
        f += [np.stack([prev, cur, a1], 1), np.stack([a1, cur, b1], 1)]
        prev = cur
    g = len(rings)
    p['f'] = np.concatenate(f)
    p['v'] = np.concatenate([p['v']] + rings)
    for k in ('e', 'b', 'w', 'cls', 'aux', 'ao'):        # carried by the rim they grew from
        p[k] = np.concatenate([p[k]] + [p[k][rim]] * g)

    def brow(v):
        x = np.abs(v[:, 0]) * 1000
        yc = np.interp(x, [12, 22, 34, 44, 54], [321.5, 325.5, 328.5, 327.0, 321.5])
        hw = np.interp(x, [9, 13, 24, 40, 56], [1.5, 3.6, 3.7, 2.6, 0.6])
        inside = 1 - ((v[:, 1] * 1000 - yc) / hw) ** 2
        ends = np.minimum((x - 10) / 3, (56 - x) / 6)
        return 0.0016 * np.clip(np.minimum(inside, ends), -0.8, 1)
    patch(skin & (V[:, 2] > 0.07) & (V[:, 1] > 0.303) & (V[:, 1] < 0.345), 2, [lambda v: brow(v)], BROW, 'brows')

    # --- Assemble ---------------------------------------------------------------
    eye_int = G['eye_interiors']
    aux = np.where((cls == SKIN) | (cls == LASH), lips, 0)
    base = [V, E, B, W, cls, aux, blush, ao]
    groups = {}
    order = [('skin', ~inner & ~G['eyes']), ('mouth', inner), ('eyes', eye_int)]
    fs, start = [], 0
    for name, m in order:
        f = F[m[F].all(1)] if name != 'skin' else F[(~inner & ~G['eyes'])[F].any(1)]
        groups[name] = [start * 3, len(f) * 3]
        fs.append(f); start += len(f)
    base, f0 = compact(base, np.concatenate(fs))
    v, e, b, w, c, x, bl, a = base
    vs, es, bs, ws, cs, xs, bls, aos, fs = [v], [e], [b], [w], [c], [x], [bl], [a], [f0]
    n = len(v)
    first = {}
    for p in parts:
        groups[p['name']] = [start * 3, len(p['f']) * 3]
        first[p['name']] = n
        start += len(p['f'])
        fs.append(p['f'] + n); n += len(p['v'])
        for lst, k in ((vs, 'v'), (es, 'e'), (bs, 'b'), (ws, 'w'), (cs, 'cls'), (xs, 'aux'), (aos, 'ao')):
            lst.append(p[k])
        bls.append(np.zeros(len(p['v'])))
    v, e, b, w = map(np.concatenate, (vs, es, bs, ws))
    c, x, bl, a, f = map(np.concatenate, (cs, xs, bls, aos, fs))
    assert n < 65536, n

    arrays, shapes = {}, []
    pscale = np.abs(v).max() / 32767
    arrays['position'] = np.round(v / pscale).astype('<i2')
    arrays['index'] = f.astype('<u2')
    # Only the neck/head split is stored: every eye vertex belongs wholly to its eye.
    arrays['headWeight'] = np.round(np.clip(1 - w[:, 0], 0, 1) * 255).astype('u1')
    arrays['eye'] = np.where(w[:, 2] > .5, 1, np.where(w[:, 3] > .5, 2, 0)).astype('u1')
    arrays['cls'] = c.astype('u1')
    for k, m in (('aux', x), ('blush', bl), ('ao', a)):
        arrays[k] = np.round(np.clip(m, 0, 1) * 255).astype('u1')
    idx, dlt, at = [], [], 0
    for i, name in enumerate(names):
        d = e[:, i]
        on = np.flatnonzero(np.abs(d).max(1) > DELTA_MIN)
        s = max(np.abs(d).max() / 32767, 1e-12)
        idx.append(on.astype('<u2')); dlt.append(np.round(d[on] / s).astype('<i2'))
        shapes.append([name, at, len(on), float(s)]); at += len(on)
    arrays['shapeIndex'] = np.concatenate(idx)
    arrays['shapeDelta'] = np.concatenate(dlt)
    name, hn, ht = lifts[0]
    arrays['hairNormal'] = np.round(hn * 127).astype('i1')
    arrays['hairLift'] = np.round(ht.T * 1e6).astype('<i2')        # micrometres, one row a style
    iscale = [float(np.abs(b[:, i]).max() / 127) for i in range(ID_COMPONENTS)]
    arrays['identity'] = np.stack([np.round(b[:, i] / iscale[i]) for i in range(ID_COMPONENTS)]).astype('i1')

    head = dict(
        source='GNM Head v4.0 (OpenXR variant), Google LLC, Apache-2.0; modified for Voxal',
        vertices=int(n), positionScale=float(pscale), identityScale=iscale, shapes=shapes, groups=groups,
        hair=dict(first=first['hair'], count=len(hn), styles=ht.shape[1]),
        joints=np.round(z['template_joint_positions'], 6).tolist(),
        jointIdentity=np.round(z['joint_identity_basis'][:ID_COMPONENTS], 7).tolist(), arrays={})
    blob = b''
    for k, arr in arrays.items():
        raw = arr.tobytes()
        head['arrays'][k] = [arr.dtype.str[1:], len(blob), int(arr.size)]
        blob += raw + b'\0' * (-len(raw) % 4)
    js = json.dumps(head, separators=(',', ':')).encode()
    js += b' ' * (-len(js) % 4)
    with open(dst, 'wb') as out:
        out.write(b'VXGH' + struct.pack('<I', len(js)) + js + blob)
    print(f'{dst}: {n} vertices, {len(f)} triangles, {len(names)} expressions, {(8 + len(js) + len(blob)) / 1e6:.2f} MB')
    for k, r in head['arrays'].items():
        print('  ', k, r)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
