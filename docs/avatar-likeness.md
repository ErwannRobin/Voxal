# A 3D avatar that looks like you: feasibility (phase 1)

Can the 3D head (`docs/avatar-camera.md`, *The GNM head*) take its **shape from
the user's own camera**, using the 478 face landmarks MediaPipe already gives?

**Answer: no-go for automatic face shape from these landmarks, as it stands.**
It works when the pictures look like the ones it was calibrated on. In picture
conditions it was not calibrated on, it is about as wrong as the average face,
and it gives different people the same wrong features. A real webcam is a
condition it was not calibrated on.

Nothing in the app changed. The study is `scripts/avatar-likeness/run.sh`.

## How it was tested

Random GNM people (113 usable identity components, drawn from a normal
distribution cut at ±3), rendered by the app's own head code through a pretend
640x480 webcam: random lens (38–58°), distance (42–72 cm), hair, colours and
light, and a "neutral" face that is never quite neutral. The real Face
Landmarker model looks at eight pictures of each (front, ±20°, ±35°, up, down).

| Set | People | Pictures |
|---|---|---|
| clean calibration | 1,500 | mild light changes only |
| **wide calibration** | 1,500 | strong light and colour changes, blur, grain |
| **known conditions** (test) | 292 | other people, same conditions as *wide* |
| **unseen conditions** (test) | 245 | other people; skin blotches, beard shadow, light from one side, low resolution, strong JPEG |

People for whom any of the eight pictures showed no face to the tracker were left
out: 8 of 300 in the known set, **55 of 300** in the unseen one. That flatters
the unseen numbers.

**Error** = mean distance between the same points of the fitted and the true face
(front of the face), after the best shift, rotation and scale. **Recognised** =
the fitted face is closer to its own person than to anyone else in the test set.

## Results

| | Known: error | Known: recognised | Unseen: error | Unseen: recognised |
|---|---|---|---|---|
| Average face | 2.74 mm | 0% | 2.77 mm | 0% |
| Another person's face | 3.90 mm | 0% | 3.99 mm | 0% |
| Invented face (the app today) | 3.08 mm | 1% | 3.13 mm | 0% |
| One front frame, 3D landmarks, least squares | 2.58 mm | 1% | not run | not run |
| Five views, geometric fit | 2.56 mm | 5% | 2.86 mm | 1% |
| Five views, geometric, landmark offsets calibrated | 2.08 mm | 8% | 2.40 mm | 4% |
| **Learned linear map, five views** | **1.49 mm** | **81%** | **2.68 mm** | **19%** |
| Same, calibrated on clean pictures only | 3.00 mm | 23% | 3.29 mm | 18% |
| Same, condition shifts treated as noise (x1 to x4) | 1.50–1.82 mm | 76–20% | 2.35–2.20 mm | 20–9% |
| *Limit: the true face, cut to 32 components* | *0.88 mm* | *100%* | *0.88 mm* | *100%* |

The 95% intervals are ±0.03–0.12 mm. In unseen conditions the learned map beats
the average face for 53% of people: a coin toss. The sturdier version beats it for
69–90%, but only by moving every face toward the average, so it recognises
nobody better. Its range is shown because picking one value on the unseen set
would be tuning on the test.

Known conditions (first eight people, not selected; same hair and colours
everywhere so that only shape differs):

![Known conditions](avatar-likeness/known.jpg)

Unseen conditions. The fitted column looks like one family:

![Unseen conditions](avatar-likeness/unseen.jpg)

## Why it fails

- **The tracker's landmarks move with the picture, not only with the face.** The
  same 45 people, one condition changed at a time: image grain moves the
  landmarks of a head turned 35° by **2.7 mm in one common direction** (0.4 mm
  from the front). Light moves them ~0.25 mm in common and up to 1 mm per person;
  blur and expression less. The differences between people that we want to measure
  are 2.7 mm on average.
- **It is not only an offset one could subtract.** Removing the common error with
  the true answers in hand still leaves 2.21 mm and 24% recognised.
- **Plain geometry is too weak.** Against its best single mesh point, a landmark
  is off by 2.15 mm (median RMS), close to the differences being measured.
- **More views help only in known conditions** (front only 1.80 mm, five views
  1.49, eight views 1.41; unseen 2.79, 2.68, 2.79).

## What is settled for later

- **Components**: 24–32 are enough. The true face cut to 24 is recognised 100% of
  the time (1.07 mm); the fit gains nothing after 32.
- **Size**: 32 components on the 11,460 skin vertices are **1.1 MB** as int8
  (0.9 MB gzipped), against 3.5 MB in today's layout and ~14 MB for everything. Eyes,
  teeth and the added hair, brows and shirt are not in that figure.
- **Message**: one byte per component loses nothing (48 bytes for 48).

## Not known

- **Nothing was tested on a real face.** Real skin could be kinder than these
  renders (the tracker was trained on photos) or worse (glasses, real beards,
  faces GNM cannot make). That real webcams behave like the *unseen* set is a
  judgement, not a measurement.
- The people come from GNM's own model, so its limits are invisible here.
- Skin, hair and eye colour from the camera were not tested.
- The tracker ran on the CPU in single-image mode; the app uses the GPU and video
  mode. Averaging many frames, which reduces random grain, was not tried.
- GNM's own small landmark model (`edge_xxs`, 33 MB) was not tested. It is the
  most direct candidate: its points belong to GNM's mesh by construction.
