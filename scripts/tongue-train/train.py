"""Train the avatar camera's tongue network and write the file the app loads.

    python3 scripts/tongue-train/train.py <work folder>                 all photographs -> src/assets/avatar/tongue.bin
    python3 scripts/tongue-train/train.py <work folder> --test 0        without a quarter of them, then measured on it (0-3)

<work folder>/mouths.npz comes from data.py. Quarter of an hour on four processor cores.
Needs: pip install torch torchvision numpy opencv-python-headless. See docs/avatar-camera.md, Tongue.

A picture of 64 x 64 px -> three numbers: how surely the tongue is out (a logit)
and where its tip is (mouth frame, from the crop's centre). Depthwise separable
convolutions, 77,000 weights, 3.2 million multiplications.

Some hundred tongues are few to learn from. So a large network that already knows
photographs (ResNet-18, ImageNet) learns them first, and the small one learns from
its opinion as well, also about the mouths nobody labelled. The large one is not
shipped.

People hardly ever photograph a tongue that points up: some twenty of these. So
more are made (moved()): a tongue that hangs, turned over and blended into a mouth
without one. Other pieces of faces are blended in the same way and stay "in", and
tongues as they hang, so that a seam by itself says nothing.
"""

import argparse
import hashlib
import json
import os
import struct
import time

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../src/assets/avatar/tongue.bin')
SIZE, SPAN, DOWN = 64, 1.15, 0.18       # as in src/avatar/tongue.js
REGION = 1.7                            # as in data.py
STEM = 24
BLOCKS = [(24, 36, 2), (36, 36, 1), (36, 72, 2), (72, 72, 1), (72, 72, 1), (72, 144, 2), (144, 144, 1), (144, 144, 1)]
TEACHER_SIZE = 96
TIP = 0.3               # both networks answer with the tip divided by this


def conv(i, o, k, stride, groups=1):
    return nn.Sequential(nn.Conv2d(i, o, k, stride, k // 2, groups=groups, bias=False), nn.BatchNorm2d(o))


class Block(nn.Module):
    def __init__(self, i, o, stride):
        super().__init__()
        self.dw = conv(i, i, 3, stride, i)
        self.pw = conv(i, o, 1, 1)
        self.keep = i == o and stride == 1

    def forward(self, x):
        y = F.relu(self.pw(F.relu(self.dw(x))))
        return x + y if self.keep else y


class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.stem = conv(3, STEM, 3, 2)
        self.blocks = nn.Sequential(*[Block(*b) for b in BLOCKS])
        self.drop = nn.Dropout(0.1)
        self.fc = nn.Linear(BLOCKS[-1][1] * 2, 3)

    def forward(self, x):
        x = self.blocks(F.relu(self.stem(x)))
        half = x.shape[2] // 2          # a tongue that is out is mostly in the lower half
        return self.fc(self.drop(torch.cat([x[:, :, :half].mean((2, 3)), x[:, :, half:].mean((2, 3))], 1)))


def normalize(x):
    d = x - x.mean((2, 3), keepdim=True)
    return d / (d.pow(2).mean((1, 2, 3), keepdim=True).sqrt() + 6)


def sample(crops, a, size):
    return F.grid_sample(crops, F.affine_grid(a, (len(crops), 3, size, size), align_corners=False), align_corners=False)


def plain(crops, size=SIZE):
    """The network's input as the app makes it."""
    k = SPAN / REGION
    return normalize(sample(crops.float(), torch.tensor([[k, 0, 0], [0, k, 0]]).expand(len(crops), 2, 3), size))


def augment(x, tip, size=SIZE):
    """The same mouths by another camera, in another light; the tips move along."""
    n = len(x)
    x = x.float()

    def r(a, b):
        return torch.rand(n) * (b - a) + a

    def each(a, b):
        return r(a, b).view(n, 1, 1, 1)

    turn, k = r(-0.22, 0.22), SPAN / REGION * torch.exp(r(-0.2, 0.2))
    tx, ty = r(-0.07, 0.07) * 2 / REGION, r(-0.07, 0.07) * 2 / REGION
    kx = k * torch.exp(r(-0.08, 0.08)) * torch.where(torch.rand(n) < 0.5, -1.0, 1.0)     # half of them mirrored
    c, s = torch.cos(turn), torch.sin(turn)
    a = torch.stack([kx * c, -k * s, tx, kx * s, k * c, ty], 1).view(n, 2, 3)
    if torch.rand(1) < 0.5:             # a face far from the camera
        q = int(torch.randint(28, 90, (1,)))
        x = F.interpolate(F.interpolate(x, size=(q, q), mode='area'), size=x.shape[2:], mode='bilinear', align_corners=False)
    z = sample(x, a, size) * torch.exp(torch.randn(n, 3, 1, 1) * 0.12)
    z = 255 * (z.clamp(0, 255) / 255).pow(torch.exp(each(-0.45, 0.45)))
    grey = z.mean(1, keepdim=True)
    z = grey + (z - grey) * torch.where(torch.rand(n, 1, 1, 1) < 0.06, torch.zeros(n, 1, 1, 1), each(0.4, 1.4))
    line = torch.linspace(-1, 1, size)
    z = z * torch.exp(each(-0.9, 0.35) + each(-0.4, 0.4) * line + each(-0.3, 0.3) * line[:, None])
    z = z.clamp(0, 255) + torch.randn_like(z) * each(0, 9) * (torch.rand(n, 1, 1, 1) < 0.6)
    if torch.rand(1) < 0.3:             # something held in front
        for i in range(0, n, 4):
            w = int(torch.randint(6, 22, (1,)))
            u, v = torch.randint(0, size - w, (2,))
            if torch.rand(1) < 0.67:
                z[i, :, u:u + w, v:v + w] = torch.rand(3, 1, 1) * 255
    p = tip / (REGION / 2) - torch.stack([tx, ty], 1)
    return normalize(z.clamp(0, 255)), torch.linalg.solve(a[:, :, :2], p.unsqueeze(-1)).squeeze(-1) * (SPAN / 2)


def tongue_mask(crop, tip, k, line):
    """The tongue's own outline in a crop, 0-1: what has its colour, near the way from the mouth to the tip."""
    px = len(crop)
    start, end = np.array([px / 2 + tip[0] * 0.2 * k, line + 0.02 * k]), np.array([px / 2, line]) + tip * k

    def tube(r, past):
        way = (end - start) / (np.linalg.norm(end - start) + 1e-6)
        stop = end + way * (past - r) * k
        if np.dot(stop - start, way) < 0:
            stop = start
        m = np.zeros((px, px), np.uint8)
        cv2.line(m, tuple(int(round(v)) for v in start), tuple(int(round(v)) for v in stop), 1, max(1, int(2 * r * k)))
        return m
    m = np.full((px, px), cv2.GC_BGD, np.uint8)
    m[tube(0.25, 0.10) > 0] = cv2.GC_PR_BGD
    m[tube(0.15, 0.04) > 0] = cv2.GC_PR_FGD
    m[tube(0.06, -0.02) > 0] = cv2.GC_FGD
    m[:int(line - 0.02 * k)] = cv2.GC_BGD
    cv2.grabCut(cv2.cvtColor(crop, cv2.COLOR_RGB2LAB), m, None, np.zeros((1, 65)), np.zeros((1, 65)), 4, cv2.GC_INIT_WITH_MASK)
    m = ((m == cv2.GC_FGD) | (m == cv2.GC_PR_FGD)).astype(np.uint8)
    m = cv2.morphologyEx(cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    return cv2.GaussianBlur(cv2.dilate(m, np.ones((3, 3), np.uint8)).astype(np.float32), (0, 0), 0.8)


def moved(crops, labels, tips, use, kind, n):
    """n mouths made of two each. kind: 'up' (a tongue, turned over), 'down' (as it hangs), 'none' (no tongue, either way)."""
    px = crops.shape[1]
    k, line = px / REGION, px / 2 - DOWN * px / REGION       # px of one S; the mouth's place in a crop
    onto = np.where(use & (labels == 0))[0]
    hangs = np.where(use & (labels == 1) & (tips[:, 1] > 0.17) & (np.abs(tips[:, 0]) < 0.35))[0]
    masks, made, at = {}, [], []
    while len(made) < n:
        a, b = np.random.choice(hangs), np.random.choice(onto)
        if a not in masks:
            masks[a] = tongue_mask(crops[a], tips[a].astype(float), k, line)
        mask, tip = masks[a], tips[a].astype(float)
        if not 0.012 < mask.mean() < 0.12:          # found nothing, or half the face
            continue
        # Of 'none': the same outline, filled with somebody's lips, teeth and chin.
        piece = crops[np.random.choice(onto) if kind == 'none' else a]
        over = kind == 'up' or kind == 'none' and np.random.rand() < 0.6
        wide = np.random.uniform(0.8, 1.1)
        tall = min(np.random.uniform(0.5, 0.95), 0.36 / tip[1]) if over else np.random.uniform(0.8, 1.1)    # nobody reaches as far up as down
        fy = -tall if over else tall
        # Over the lip it lies on: the root moves a little across the mouth's line.
        root = line + (np.random.uniform(0.0, 0.08) * k if over else 0)
        m = np.array([[wide, 0, px / 2 * (1 - wide)], [0, fy, root - line * fy]], np.float32)
        piece = cv2.warpAffine(piece, m, (px, px), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT).astype(np.float32)
        mask = cv2.warpAffine(mask, m, (px, px), flags=cv2.INTER_LINEAR)
        # In the light of the face it goes to: judged by the skin beside the mouth.
        ring = np.s_[int(line - 0.05 * k):int(line + 0.25 * k), :]
        side = np.r_[int(px / 2 - 0.42 * k):int(px / 2 - 0.28 * k), int(px / 2 + 0.28 * k):int(px / 2 + 0.42 * k)]
        skin = [np.median(c[ring][:, side].reshape(-1, 3), 0) + 8 for c in (crops[b].astype(np.float32), (crops[a] if kind != 'none' else piece).astype(np.float32))]
        gain = skin[0] / skin[1]
        piece = piece * np.clip(gain.mean(), 0.6, 1.7) * np.clip((gain / gain.mean()) ** 0.35, 0.88, 1.14)
        if np.ptp(crops[b].astype(np.int16), axis=2).mean() < 6:          # a black and white photograph
            piece[:] = piece.mean(2, keepdims=True)
        if over:                                    # the underside is in the shade
            piece = piece * np.random.uniform(0.75, 1.1)
        shade = cv2.GaussianBlur(mask, (0, 0), 3)[..., None] * np.random.uniform(0, 0.35)
        mask = mask[..., None]
        made.append(np.clip(crops[b] * (1 - shade) * (1 - mask) + piece * mask, 0, 255).astype(np.uint8))
        at.append([tip[0] * wide, tip[1] * fy + (root - line) / k])
    return np.array(made), np.array(at, np.float32)


def fit(net, size, steps, rates, decay, crops, wanted, tips, batch):
    """wanted: 0-1 a mouth. batch: [(indices, how many a step)]. Keeps the weights' running mean."""
    groups = [{'params': p, 'lr': r} for p, r in rates]
    opt = torch.optim.AdamW(groups, weight_decay=decay)
    plan = torch.optim.lr_scheduler.OneCycleLR(opt, [r for _, r in rates], total_steps=steps, pct_start=0.15)
    mean = {k: v.clone() for k, v in net.state_dict().items()}
    began, total = time.time(), 0
    net.train()
    for i in range(steps):
        j = np.concatenate([np.random.choice(at, n) for at, n in batch])
        y = wanted[j]
        x, tip = augment(crops[j], tips[j], size)
        o = net(x)
        has = (y > 0.5) & ~torch.isnan(tip[:, 0])
        loss = F.binary_cross_entropy_with_logits(o[:, 0], y) + 6 * F.smooth_l1_loss(o[:, 1:][has] * TIP, tip[has], beta=0.05)
        opt.zero_grad()
        loss.backward()
        opt.step()
        plan.step()
        d = min(0.998, (i + 1) / (i + 20))
        for k, v in net.state_dict().items():
            mean[k] = mean[k] * d + v * (1 - d) if v.dtype.is_floating_point else v.clone()
        total += loss.item()
        if i % 100 == 99:
            print(f'  {i + 1}/{steps}  loss {total / 100:.3f}  {time.time() - began:.0f} s', flush=True)
            total = 0
    net.load_state_dict(mean)
    return net.eval()


def answers(net, crops, size=SIZE):
    """-> logit, tip x, tip y (from the crop's centre) of every mouth."""
    with torch.inference_mode():
        o = torch.cat([net(plain(crops[i:i + 256], size)) for i in range(0, len(crops), 256)]).numpy()
    return o * np.array([1, TIP, TIP], np.float32)


def with_made(crops, wanted, tips, extra):
    """The made mouths behind the real ones -> all of it, and where the made ones up, down and without a tongue are."""
    made, at, (up, down, none) = extra
    n = len(crops)
    say = torch.cat([torch.full((up + down,), 0.95), torch.full((none,), 0.02)])
    return torch.cat([crops, made]), torch.cat([wanted, say]), torch.cat([tips, at]), [np.arange(n, n + up), np.arange(n + up, n + up + down), np.arange(n + up + down, n + up + down + none)]


def teach(crops, labels, tips, use, steps, extra):
    from torchvision.models import ResNet18_Weights, resnet18
    net = resnet18(weights=ResNet18_Weights.IMAGENET1K_V1)
    net.fc = nn.Sequential(nn.Dropout(0.3), nn.Linear(512, 3))
    head = [p for n, p in net.named_parameters() if n.startswith('fc')]
    body = [p for n, p in net.named_parameters() if not n.startswith('fc')]
    at = [np.where(use & (labels == v))[0] for v in (1, 0, -1)]
    wanted = torch.from_numpy((labels == 1) * 0.95 + 0.02).float()
    # The mouths nobody labelled are nearly all shut or talking: taken as "in" here.
    level = np.where(use & (labels == 1) & (tips[:, 1].numpy() + DOWN < 0.06))[0]       # the few real ones that do not hang
    every, wanted, tips, made = with_made(crops, wanted, tips, extra)
    fit(net, TEACHER_SIZE, steps, [(body, 4e-4), (head, 2e-3)], 0.05, every, wanted, tips,
        [(at[0], 18), (level, 3), (at[1], 24), (at[2], 6), (made[0], 7), (made[1], 2), (made[2], 4)])
    return answers(net, crops, TEACHER_SIZE)


def learn(crops, labels, tips, use, taught, steps, extra):
    q = 1 / (1 + np.exp(-taught[:, 0]))
    # Where there is a label it decides and the teacher only shades it.
    wanted = torch.from_numpy(np.where(labels == 1, 0.7 + 0.3 * q, np.where(labels == 0, 0.3 * q, q))).float()
    tips = tips.clone()
    own = torch.isnan(tips[:, 0]) & torch.from_numpy(q > 0.7)
    tips[own] = torch.from_numpy(taught[:, 1:])[own]
    free = use & (labels < 0)
    level = np.where(use & (labels == 1) & (tips[:, 1].numpy() + DOWN < 0.06))[0]
    batch = [(np.where(use & (labels == 1))[0], 34), (level, 5), (np.where(use & (labels == 0))[0], 40), (np.where(free & (q > 0.1))[0], 22), (np.where(free)[0], 22)]
    crops, wanted, tips, made = with_made(crops, wanted, tips, extra)
    batch += [(made[0], 14), (made[1], 4), (made[2], 8)]
    net = Net()
    return fit(net, SIZE, steps, [(net.parameters(), 6e-3)], 0.03, crops, wanted, tips, batch)


def export(net, path):
    """The format src/avatar/tongue.js reads (parseNet)."""
    layers, scales, raw = [], [], []

    def put(t):
        k = max(float(t.abs().max()), 1e-9) / 32767
        scales.append(k)
        raw.append(np.round(t.detach().numpy().ravel() / k).astype('<i2'))

    def add(kind, seq, i, o, stride, keep=0):
        c, bn = seq
        k = bn.weight / torch.sqrt(bn.running_var + bn.eps)       # batch norm goes into the filter
        layers.append([kind, i, o, stride, keep])
        put(c.weight * k.view(-1, 1, 1, 1))
        put(bn.bias - bn.running_mean * k)

    add('conv', net.stem, 3, STEM, 2)
    for b, (i, o, stride) in zip(net.blocks, BLOCKS):
        add('dw', b.dw, i, i, stride)
        add('pw', b.pw, i, o, 1, int(b.keep))
    layers.append(['fc', BLOCKS[-1][1] * 2, 3, 1, 0])
    unit = torch.tensor([1, TIP, TIP])
    put(net.fc.weight * unit[:, None])
    put(net.fc.bias * unit)
    head = json.dumps({'layers': layers, 'scales': scales}, separators=(',', ':')).encode()
    head += b' ' * (-len(head) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<I', len(head)) + head + b''.join(r.tobytes() for r in raw))
    print(path, os.path.getsize(path), "bytes")
    # tests/e2e/unit-face-avatar.spec.js holds these: the app must find the same.
    line, c = torch.arange(SIZE, dtype=torch.float32), torch.arange(3, dtype=torch.float32)
    x = 128 + 100 * torch.sin(line * 0.11 * (c[:, None] + 1) + 0.7)[:, None, :] * torch.cos(line * 0.09 + c[:, None])[:, :, None]
    with torch.no_grad():
        a = net(normalize(x[None]))[0] * unit
    print("for the test:", ", ".join(f"{v:.3f}" for v in (a[0], a[1], a[2] + DOWN)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('work')
    ap.add_argument('--test', type=int, default=-1)
    ap.add_argument('--steps', type=int, default=2500)
    ap.add_argument('--out', default=OUT)
    a = ap.parse_args()
    torch.manual_seed(1)
    np.random.seed(1)
    z = np.load(os.path.join(a.work, 'mouths.npz'))
    crops = torch.from_numpy(z['crops']).permute(0, 3, 1, 2)
    labels, tips = z['labels'], torch.from_numpy(z['tips'] - np.array([0, DOWN], np.float32))
    # By author, so that nobody is in both parts.
    part = np.array([int(hashlib.md5(str(g).encode()).hexdigest(), 16) % 4 for g in z['groups']])
    use = part != a.test

    # Made ones, of the photographs trained on only.
    raw = [moved(z['crops'], labels, z['tips'], use, kind, n) for kind, n in (('up', 1600), ('down', 500), ('none', 700))]
    extra = torch.from_numpy(np.concatenate([m for m, _ in raw])).permute(0, 3, 1, 2), torch.from_numpy(np.concatenate([t for _, t in raw]) - np.array([0, DOWN], np.float32)), [len(m) for m, _ in raw]

    kept = os.path.join(a.work, f'teacher{"" if a.test < 0 else a.test}.npy')
    if not os.path.exists(kept):
        print('the large network')
        np.save(kept, teach(crops, labels, tips, use, 320, extra))
    print('the small one')
    net = learn(crops, labels, tips, use, np.load(kept), a.steps, extra)
    if a.test < 0:
        export(net, a.out)
        return

    o, y, t = answers(net, crops[~use]), labels[~use], tips[~use].numpy()
    np.savez(os.path.join(a.work, f'test{a.test}.npz'), at=np.where(~use)[0], answers=o)
    p = 1 / (1 + np.exp(-o[:, 0]))
    for k in (0.5, 0.65, 0.8):
        print(f'above {k}: found {(p[y == 1] > k).sum()} of {(y == 1).sum()}, false alarms {(p[y == 0] > k).sum()} of {(y == 0).sum()}')
    far = np.abs((o[:, 1:] - t)[y == 1])
    print('tip, median error across and down:', np.nanmedian(far, 0).round(3), 'S')
    up = (y == 1) & (t[:, 1] + DOWN < 0)
    print(f'above the mouth: found {(p[up] > 0.5).sum()} of {up.sum()}; tips down, real and read:', (t[up, 1] + DOWN).round(2), (o[up, 2] + DOWN).round(2))


if __name__ == '__main__':
    main()
