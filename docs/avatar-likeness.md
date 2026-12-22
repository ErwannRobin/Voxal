# A 3D avatar that looks like you: feasibility (phase 1)

Can the 3D head (`docs/avatar-camera.md`, *The GNM head*) take its **shape from
the user's own camera**, using the 478 face landmarks MediaPipe already gives?

**Answer: no-go for automatic face shape from these landmarks, as it stands.**
It works when the pictures look like the ones it was calibrated on. In picture
conditions it was not calibrated on, it is about as wrong as the average face,
and it gives different people the same wrong features. A real webcam is a
condition it was not calibrated on.

What came of it: `docs/avatar-lookalike.md`. First colours, hair and front-view proportions
only; now also a fitted shape, from Google's own landmarks (GLR, which this study did not
test) where they are served, under a photo of the skin, which is most of the likeness.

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

## The test page

`make likeness-test`, then open http://localhost:8099 on the same computer. It is
not part of the app. It scans a real face at the five angles, averages at least
15 pictures an angle, fits the head, and asks its owner to find it among five
others (pretend people, fitted from pictures in *unseen* conditions).

- **Nothing is sent or stored.** Pictures are read and dropped, the shape lives in
  the page's memory. The page's Content-Security-Policy lets it reach this
  computer only, so the browser enforces it. The numbers to copy are distances.
- **Two methods**: *sharp* is the learned map above; *steady* treats condition
  shifts as noise, x2 (1.61 mm known, 2.23 mm unseen).
- **How to read it.** A go needs all of: two scans of one person in different light
  clearly closer than two different people (about half or less: a guess, not a
  measured limit); the scan clearly away from the average face; and people finding
  the right head more often than 1 time in 6. Only the first scan of a person is
  a blind test. One person is not a proof: it can say no-go, not go.
- **Checked** with `scripts/avatar-likeness/check-page.mjs`: four pretend scans of
  known shape through the whole page. The same person in two conditions came out
  0.7-0.8 mm apart, different people 2.2-3.8 mm. In known conditions the fit was
  0.9-1.2 mm from the truth; in *unseen* ones 2.4-2.8 mm, worse than the average face
  (2.2 mm). Averaging pictures did not repair that one. Not checked: a real camera
  or face, Safari, Firefox.

## Not known

- **Nothing was tested on a real face.** Real skin could be kinder than these
  renders (the tracker was trained on photos) or worse (glasses, real beards,
  faces GNM cannot make). That real webcams behave like the *unseen* set is a
  judgement, not a measurement.
- The people come from GNM's own model, so its limits are invisible here.
- Skin, hair and eye colour from the camera were not tested.
- The tracker ran on the CPU in single-image mode; the app uses the GPU and video
  mode. Averaging many frames was tried on one *unseen* person only (above).
- GNM's own small landmark model (`edge_xxs`, 33 MB) was not tested. It is the
  most direct candidate: its points belong to GNM's mesh by construction.
