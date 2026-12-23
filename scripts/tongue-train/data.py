"""Collect the mouths the avatar camera's tongue network is trained on.

    python3 scripts/tongue-train/data.py <work folder>

Reads labels.csv, downloads the photographs it names, finds the faces with the
app's own face tracker (MediaPipe) and writes <work folder>/mouths.npz: one
128 px crop a face, in the mouth frame of src/avatar/tongue.js.

labels.csv holds no picture and no name, only where a photograph is:
  source  'train' | 'validation' | 'test': a part of Open Images (photographs
          under CC BY 2.0); 'yfcc': YFCC100M (only CC BY and CC BY-SA ones), by
          its key in the public multimedia-commons bucket
  id      the photograph
  x, y    the middle of the mouth in it, 0-1: which face
  label   1 the tongue is out, 0 it is in (both by eye); empty: unclear, or nobody looked
  tx, ty  the tip of a tongue that is out, in the mouth frame
  group   photographs by one author: train.py never tests on an author it trained on
The photographs stay in the work folder. Never commit them: they show real people.
Needs: pip install mediapipe opencv-python-headless numpy, and `make face-assets`.
"""

import concurrent.futures
import csv
import os
import sys
import urllib.request

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, '../../src/assets/seg/face_landmarker.task')
PX = 128        # px, a stored crop
REGION = 1.7    # its side in S: more than the network sees, so that training can move about
DOWN = 0.18     # as in src/avatar/tongue.js


def url(source, i):
    if source == 'yfcc':
        return f'https://multimedia-commons.s3-us-west-2.amazonaws.com/data/images/{i[:3]}/{i[3:6]}/{i}.jpg'
    return f'https://open-images-dataset.s3.amazonaws.com/{source}/{i}.jpg'


def fetch(folder, source, i):
    out = os.path.join(folder, i + '.jpg')
    if not os.path.exists(out):
        try:
            data = urllib.request.urlopen(url(source, i), timeout=30).read()
        except Exception as e:      # a photograph its author took down
            print('missing:', i, e)
            return
        with open(out + '.part', 'wb') as f:
            f.write(data)
        os.rename(out + '.part', out)


def mouth_frame(p):
    """mouthFrame() of src/avatar/tongue.js. p: landmarks in px -> centre, x axis, y axis, S."""
    e0, e1 = p[33], p[263]
    ax = (e1 - e0) / (np.linalg.norm(e1 - e0) + 1e-6)
    ay = np.array([-ax[1], ax[0]])
    s = max(np.linalg.norm(e1 - e0), 1.15 * abs(np.dot(p[13] - (e0 + e1) / 2, ay)))
    return (p[78] + p[308]) / 2, ax, ay, s


def crop(rgb, c, ax, ay, s):
    c = c + ay * DOWN * s
    m = REGION * s / PX
    a = np.array([[ax[0] * m, ay[0] * m, c[0] - PX / 2 * m * (ax[0] + ay[0])],
                  [ax[1] * m, ay[1] * m, c[1] - PX / 2 * m * (ax[1] + ay[1])]], np.float32)
    if m > 1.5:                     # blur before shrinking
        rgb = cv2.GaussianBlur(rgb, (0, 0), 0.45 * m)
    return cv2.warpAffine(rgb, a, (PX, PX), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)


def main():
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision

    work = sys.argv[1]
    photos = os.path.join(work, 'photos')
    os.makedirs(photos, exist_ok=True)
    with open(os.path.join(HERE, 'labels.csv')) as f:
        rows = list(csv.DictReader(f))
    images = {}
    for r in rows:
        images.setdefault((r['source'], r['id']), []).append(r)
    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        list(pool.map(lambda k: fetch(photos, *k), images))

    find = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=MODEL), num_faces=4))
    crops, labels, tips, groups = [], [], [], []
    for (_, i), wanted in images.items():
        img = cv2.imread(os.path.join(photos, i + '.jpg'))
        if img is None:
            continue
        h, w = img.shape[:2]
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        faces = []
        for lm in find.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)).face_landmarks:
            faces.append(mouth_frame(np.array([[p.x * w, p.y * h] for p in lm], np.float32)))
        for r in wanted:
            at = np.array([float(r['x']) * w, float(r['y']) * h])
            near = [f for f in faces if np.linalg.norm(f[0] - at) < 0.25 * f[3]]
            if not near:
                print('no face at the mouth of', i)
                continue
            crops.append(crop(rgb, *min(near, key=lambda f: np.linalg.norm(f[0] - at))))
            labels.append(int(r['label'] or -1))
            tips.append([float(r['tx'] or 'nan'), float(r['ty'] or 'nan')])
            groups.append(int(r['group']))
    find.close()
    np.savez_compressed(os.path.join(work, 'mouths.npz'), crops=np.array(crops), labels=np.array(labels),
                        tips=np.array(tips, np.float32), groups=np.array(groups))
    print(len(labels), 'mouths,', labels.count(1), 'with the tongue out,', labels.count(0), 'with it in')


if __name__ == '__main__':
    main()
