// What the avatar camera reads from Google's GLR-small face tracker: is the
// tongue out, and to which side (docs/avatar-camera.md, Tongue). Pure functions,
// shared by the worker that runs the model and the test page.
//
// The model always answers with its 729 points, 66 of them on the tongue, tongue
// in or out. What tells the two apart is how SURE it is of the tip: each point
// comes with a variance, and the tip of a tongue that is out is given a wide one.

export const SIZE = 448;           // the model's picture, px
export const EXPAND = 1.2;         // the crop's side, in face sizes (the model's own metadata)
export const POINTS = 729;
export const TONGUE = [...Array(38).keys()].map((i) => 357 + i).concat([...Array(28).keys()].map((i) => 701 + i));
export const TIP = [381, 383, 384, 389, 391, 392, 393, 394, 721, 723, 724, 727];
export const CORNERS = [510, 135]; // of the lips, picture left first on an unmirrored camera

// → { spread: px, side: how far the tip is to the right of the PICTURE (the
// subject's left), in face sizes, corners: [[x, y], [x, y]] }
export function readPoints(points, variances) {
  let a = CORNERS[0], b = CORNERS[1];
  if (points[a * 2] > points[b * 2]) [a, b] = [b, a];
  const ax = points[a * 2], ay = points[a * 2 + 1], bx = points[b * 2], by = points[b * 2 + 1];
  const w = Math.hypot(bx - ax, by - ay) || 1;
  let x = 0, y = 0, spread = 0;
  for (const i of TIP) {
    x += points[i * 2] / TIP.length;
    y += points[i * 2 + 1] / TIP.length;
    spread += Math.sqrt(Math.max(0, variances[i])) / TIP.length;
  }
  // Along the line of the lips, so a tilted head is not a tongue to one side.
  const side = ((x - (ax + bx) / 2) * (bx - ax) + (y - (ay + by) / 2) * (by - ay)) / w / (SIZE / EXPAND);
  return { spread, side, corners: [[ax, ay], [bx, by]] };
}
