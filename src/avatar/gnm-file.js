// The files scripts/gnm-convert.py and scripts/gnm-photo.py bake from Google's GNM
// head, and how ARKit's blendshapes move it. No imports: also used in a worker.

const TYPES = { i2: Int16Array, u2: Uint16Array, u1: Uint8Array, i1: Int8Array };

// ARKit blendshape (what the tracker reports and the wire carries) → GNM's
// named expressions, which follow the Android OpenXR face-tracking set. The two
// describe the same muscles; where OpenXR splits a shape in quarters, one ARKit
// shape drives them all. [target, gain]
const both = (n, g = 1) => [[n + '_l', g], [n + '_r', g]];
const lr = (arkit, n, g = 1) => ({ [arkit + 'Left']: [[n + '_l', g]], [arkit + 'Right']: [[n + '_r', g]] });
export const ARKIT_TO_GNM = {
  ...lr('browDown', 'brow_lowerer'),
  browInnerUp: both('inner_brow_raiser'),
  ...lr('browOuterUp', 'outer_brow_raiser'),
  cheekPuff: both('cheek_puff'),
  ...lr('cheekSquint', 'cheek_raiser'),
  // The tracker reports about 0.6 for a lid that is fully shut.
  ...lr('eyeBlink', 'eyes_closed', 1.35),
  ...lr('eyeSquint', 'lid_tightener'),
  ...lr('eyeWide', 'upper_lid_raiser'),
  ...lr('eyeLookDown', 'eyes_look_down'),
  ...lr('eyeLookUp', 'eyes_look_up'),
  // "In" is toward the nose: the subject's left eye looking in looks right.
  eyeLookInLeft: [['eyes_look_right_l', 1]], eyeLookOutLeft: [['eyes_look_left_l', 1]],
  eyeLookInRight: [['eyes_look_left_r', 1]], eyeLookOutRight: [['eyes_look_right_r', 1]],
  jawOpen: [['jaw_drop', 1]],
  jawForward: [['jaw_thrust', 1]],
  jawLeft: [['jaw_sideways_left', 1]], jawRight: [['jaw_sideways_right', 1]],
  mouthClose: [['lips_toward', 1]],
  mouthFunnel: [['lip_funneler_lb', 1], ['lip_funneler_lt', 1], ['lip_funneler_rb', 1], ['lip_funneler_rt', 1]],
  mouthPucker: both('lip_pucker'),
  mouthLeft: [['mouth_left', 1]], mouthRight: [['mouth_right', 1]],
  ...lr('mouthSmile', 'lip_corner_puller'),
  ...lr('mouthFrown', 'lip_corner_depressor'),
  ...lr('mouthDimple', 'dimpler'),
  ...lr('mouthStretch', 'lip_stretcher'),
  ...lr('mouthPress', 'lip_pressor'),
  mouthRollLower: [['lip_suck_lb', 1], ['lip_suck_rb', 1]],
  mouthRollUpper: [['lip_suck_lt', 1], ['lip_suck_rt', 1]],
  mouthShrugLower: [['chin_raiser_b', 1]], mouthShrugUpper: [['chin_raiser_t', 1]],
  ...lr('mouthUpperUp', 'upper_lip_raiser'),
  ...lr('mouthLowerDown', 'lower_lip_depressor'),
  ...lr('noseSneer', 'nose_wrinkler'),
  tongueOut: [['tongue_out', 1]],
};

// `magic`: 'VXGH' (gnm-head.bin) or 'VXGP' (gnm-photo.bin).
export function parse(buf, magic = 'VXGH') {
  const dv = new DataView(buf);
  if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) !== magic) throw new Error('not a ' + magic + ' file');
  const len = dv.getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len)));
  const at = 8 + len;
  const a = {};
  for (const k of Object.keys(head.arrays)) {
    const [type, off, n] = head.arrays[k];
    a[k] = new TYPES[type](buf, at + off, n);
  }
  head.a = a;
  if (head.shapes) head.shapeByName = new Map(head.shapes.map((s) => [s[0], s]));
  return head;
}
