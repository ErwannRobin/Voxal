"""Bake what the photo head needs beside gnm-head.bin: src/assets/avatar/gnm-photo.bin.

    python3 scripts/gnm-photo.py gnm_openxr_head.npz glr-metadata.json \
        scripts/avatar-likeness/fit-map.bin src/assets/avatar/gnm-head.bin src/assets/avatar/gnm-photo.bin

Run by `make gnm-photo`; the output is committed. See docs/avatar-lookalike.md.

Inputs, all Apache-2.0 from Google: GNM Head v4.0 (OpenXR variant) and the
landmark table of GLR-small v4.0. fit-map.bin is our own: which GNM point each
of MediaPipe's landmarks lies on (scripts/avatar-likeness/landmark_table.py).
Vertices are numbered as in gnm-head.bin, which must be baked from the same model.

What is changed (Apache-2.0 asks that changes be stated): identity is cut to
its first ID_COMPONENTS head components and stored as int8; texture coordinates
are those of GNM's skin, stretched so that the face gets most of the picture.

File: as gnm-head.bin, with the magic 'VXGP'.
"""

import json
import struct
import sys

import numpy as np
from scipy.spatial import cKDTree

ID_COMPONENTS = 32
CENTRE_V, STRETCH = 0.565, 2.0     # of the face in GNM's texture; how much larger it gets
NONE = 65535


def read(path, magic):
    raw = open(path, 'rb').read()
    assert raw[:4] == magic, path
    n = struct.unpack('<I', raw[4:8])[0]
    head = json.loads(raw[8:8 + n])
    return head, {k: np.frombuffer(raw, '<' + t if t[-1] != '1' else t, c, 8 + n + o) for k, (t, o, c) in head['arrays'].items()}


def stretch(x):
    return x * (1 + STRETCH) / (1 + STRETCH * np.abs(x))


def main(src, glr, fitmap, headfile, dst):
    z = np.load(src, allow_pickle=False)
    G = {str(k): g > 0.5 for k, g in zip(z['vertex_group_names'], z['vertex_groups'])}
    V, F, U = z['template_vertex_positions'].astype(np.float64), z['triangles'].astype(np.int64), z['triangle_uvs'].astype(np.float64)
    head, a = read(headfile, b'VXGH')

    # gnm-convert.py keeps the vertices of these triangles, in their order.
    inner = G['mouth_sock'] | G['gums'] | G['teeth'] | G['tongue']
    skin = (~inner & ~G['eyes'])[F].any(1)
    used = np.unique(np.concatenate([F[skin], F[inner[F].all(1)], F[G['eye_interiors'][F].all(1)]]))
    n = len(used)
    base = a['position'].reshape(-1, 3) * head['positionScale']
    outside = G['skin_exterior'][used]
    assert np.abs(base[:n][outside] - V[used][outside]).max() < 1e-4, 'not the same head as gnm-head.bin'
    baked = np.full(len(V), NONE)
    baked[used] = np.arange(n)

    # The skin with its texture: a vertex on the seam at the back is there twice.
    f, uv = baked[F[skin]], U[skin]
    key = np.concatenate([f.reshape(-1, 1), np.round(uv.reshape(-1, 2) * 1e5).astype(np.int64)], 1)
    _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    t = uv.reshape(-1, 2)[first]
    x = stretch((t[:, 0] - 0.5) / 0.5)
    dy = t[:, 1] - CENTRE_V
    y = np.where(dy > 0, stretch(dy / (1 - CENTRE_V)), stretch(dy / CENTRE_V))
    lo, hi = y.min(), y.max()
    t = np.stack([0.5 + 0.495 * x, 0.005 + 0.99 * (y - lo) / (hi - lo)], 1)

    B = z['vertex_identity_basis'][:ID_COMPONENTS][:, used].astype(np.float64)
    scale = np.abs(B).max((1, 2)) / 127
    # Hair, brows, clothes grow out of the skin: each follows the point under it.
    _, host = cKDTree(np.where(outside[:, None], V[used], 9)).query(base[n:])

    table = np.array(json.load(open(glr))['signatures'][0]['tasks'][0]['landmarks']['landmark_indices'])
    # Eyes, teeth and tongue turn and move by themselves: only the skin is fitted.
    glr_at = np.where(G['skin_exterior'][table], baked[table], NONE)
    _, m = read(fitmap, b'VXLK')
    d, mp_at = cKDTree(np.where(outside[:, None], V[used], 9)).query(m['ref'].reshape(-1, 3))
    assert d.max() < 1e-4, d.max()

    # Where only skin is expected: the face without eyes, brows and lips.
    face = G['hockey_mask'][used]
    zone = np.zeros(n, 'u1')
    zone[face] = 1
    zone[G['upper_lip'][used] | G['lower_lip'][used]] = 2
    zone[~outside] = 3

    arrays = dict(
        identity=np.round(B / scale[:, None, None]).astype('i1'), host=host.astype('<u2'),
        skinVertex=key[first, 0].astype('<u2'), skinUv=np.round(t * 65535).astype('<u2'), skinIndex=inv.reshape(-1).astype('<u2'),
        glr=glr_at.astype('<u2'), mediapipe=mp_at.astype('<u2'), zone=zone)
    out = dict(source='GNM Head v4.0 and GLR-small v4.0 tables, Google LLC, Apache-2.0; modified for Voxal',
               base=int(n), components=ID_COMPONENTS, identityScale=scale.tolist(),
               jointIdentity=np.round(z['joint_identity_basis'][:ID_COMPONENTS], 7).tolist(), arrays={})
    blob = b''
    for k, arr in arrays.items():
        raw = arr.tobytes()
        out['arrays'][k] = [arr.dtype.str[1:], len(blob), int(arr.size)]
        blob += raw + b'\0' * (-len(raw) % 4)
    js = json.dumps(out, separators=(',', ':')).encode()
    js += b' ' * (-len(js) % 4)
    with open(dst, 'wb') as o:
        o.write(b'VXGP' + struct.pack('<I', len(js)) + js + blob)
    print(f'{dst}: {n} vertices, {len(first)} with texture, {(glr_at != NONE).sum()} of {len(table)} GLR points, {(8 + len(js) + len(blob)) / 1e6:.2f} MB')


if __name__ == '__main__':
    main(*sys.argv[1:])
