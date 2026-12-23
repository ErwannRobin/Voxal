// Runs in the page render.mjs opens. NOT part of the app (docs/avatar-likeness.md).
// `alien` = conditions kept out of every calibration set.
/* global window, document, Image */
import * as THREE from '/assets/three/three.min.js';
import { createHead, ARKIT_TO_GNM } from '/avatar/gnm-head.js';
import { FaceLandmarker } from '/assets/seg/vision_bundle.mjs';
let lm; export const NAMES=Object.keys(ARKIT_TO_GNM);
export async function init(){
  const fs={wasmLoaderPath:'/assets/seg/vision_wasm_internal.js',wasmBinaryPath:'/assets/seg/vision_wasm_internal.wasm'};
  lm=await FaceLandmarker.createFromOptions(fs,{baseOptions:{modelAssetPath:'/assets/seg/face_landmarker.task',delegate:'CPU'},runningMode:'IMAGE',numFaces:1,outputFaceBlendshapes:true,outputFacialTransformationMatrixes:true});
}
export function rng(seed){let h=seed>>>0;return()=>{h=(h+0x6d2b79f5)>>>0;let t=Math.imul(h^(h>>>15),1|h);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}
const gauss=r=>Math.sqrt(-2*Math.log(1-r()))*Math.cos(2*Math.PI*r());
const SK=['#f2c9a8','#e0ac85','#c68863','#a56b47','#7d4f33','#f6d7c3','#5b3a28','#e8b999'],HA=['#2b211c','#5a3825','#a0662f','#d8b067','#1b1b22','#8b8f99'],SH=['#3d6fd6','#d6573d','#2f9e7a','#3a4a5c','#e8e8e8'];
// nominal yaw/pitch (deg) of the shots: front x2, left/right x2 sizes, up, down
export const VIEWS=[[0,0],[0,0],[20,0],[-20,0],[35,0],[-35,0],[0,-14],[0,14]];
const cv=document.createElement('canvas'),cx=cv.getContext('2d',{willReadFrequently:true});
export async function person(i,mode,shots){
  // three streams of ids: train / test (new people, new look) never overlap
  const r=rng(i*7919+(mode==='train'||mode==='wide'?1:mode==='test'?500000011:900000011));
  const z=Array.from({length:113},()=>Math.max(-3,Math.min(3,gauss(r))));
  const look={identity:z,hair:Math.floor(r()*4),eyes:['#6b4a2f','#3f2a1c','#4f7596','#5f7f55'][Math.floor(r()*4)]};
  const pick=l=>l[Math.floor(r()*l.length)];
  const colors={skin:pick(SK),hair:pick(HA),shirt:pick(SH)};
  const head=await createHead({seed:1,fine:false,...colors,look,shapeNames:NAMES});
  const {root,stage}=head._i; const {renderer,scene}=stage;
  const lights=scene.children.filter(o=>o.isLight);
  if(!stage.saved) stage.saved=lights.map(l=>[l.intensity,l.position.clone(),l.color.clone()]);
  const on=k=>mode==='test'||mode==='wide'||mode===k, hl=on('light'),hg=on('grade'),hn=on('noise'),he=on('expr');
  const W=640,H=480; cv.width=W;cv.height=H; renderer.setSize(W,H,false);
  // one webcam and one seat a person
  const fov=38+r()*20, dist=0.42+r()*0.3; const cam=new THREE.PerspectiveCamera(fov,W/H,0.05,5);
  lights.forEach((l,k)=>{const [n,p,c]=stage.saved[k]; l.intensity=(u=>n*(hl?0.4+1.4*u:0.7+0.6*u))(r());
    if(k>0) l.position.set(p.x+(hl?2.4:1)*(r()-.5),p.y+(hl?1.6:.6)*(r()-.5),p.z);
    {const u=r(),w=r(); if(hl) l.color.copy(c).lerp(new THREE.Color(u<.5?'#ffb070':'#90b8ff'),w*.5); else l.color.copy(c);}});
  const base={}; const ex=he?1:.8;                 // the 'neutral' a person manages: never quite neutral
  for(const n of NAMES) base[n]=0;
  const sm=r()*r()*.45*ex; base.mouthSmileLeft=sm*(0.8+.4*r());base.mouthSmileRight=sm*(0.8+.4*r());
  const fr=r()<.3?r()*.3*ex:0; base.mouthFrownLeft=base.mouthFrownRight=fr;
  const bu=r()*r()*.4*ex; base.browInnerUp=bu;base.browOuterUpLeft=base.browOuterUpRight=bu;
  const bd=r()<.3?r()*.4*ex:0; base.browDownLeft=base.browDownRight=bd;
  const sq=r()*.35*ex; base.eyeSquintLeft=base.eyeSquintRight=sq; const wi=r()*.5; base.eyeWideLeft=base.eyeWideRight=wi;
  const pr=r()<.4?r()*.3*ex:0; base.mouthPressLeft=base.mouthPressRight=pr; base.jawOpen=r()*r()*.12*ex;
  const cam0=[(r()-.5)*.06,(r()-.5)*.06,(r()-.5)*8]; // off-centre, webcam above/below → pitch bias
  const out={i,z,fov,dist,hair:look.hair,...colors,ex:NAMES.map(n=>+base[n].toFixed(4)),views:[]}; const pics=[];
  const bgA=pick(['#d9d4cc','#8795a5','#40464f','#b7a58f','#22252b']),bgB=pick(['#f1eee8','#5d6a78','#2c3138','#8d7c69','#777']);
  const alien=mode==='alien';
  if(alien){
    const at=root.children[0].geometry.attributes.color,c=at.array,po=root.children[0].geometry.attributes.position; head.deform({shapes:NAMES.map(()=>0),shape:()=>1,q:[0,0,0,1]});
    const beard=r()<.45?.25+.45*r():0,mot=.05+.12*r(),ph=[r()*9,r()*9,r()*9];
    for(let k=0;k<at.count;k++){const x=po.getX(k),y=po.getY(k),zz=po.getZ(k); let f=1+mot*(Math.sin(x*210+ph[0]+3*Math.sin(y*90))*Math.sin(y*180+ph[1])+.7*Math.sin(x*640+ph[2])*Math.sin(y*590+zz*300))-(r()<.02?.3*r():0);
      if(beard&&zz>.0&&y>.19&&y<.262){const e=Math.min(1,(y-.19)/.01,(.262-y)/.012); f*=1-beard*e;}
      for(let j=0;j<3;j++) c[k*3+j]=Math.max(0,Math.min(255,c[k*3+j]*f));}
    at.needsUpdate=true;
    const side=r()<.5?-1:1; lights[0].intensity*=.5; lights[1].position.set(side*1.6,.3,.7); lights[2].intensity*=.4;
  }
  const small=document.createElement('canvas'); const sc=alien?.42+.3*r():1; small.width=W*sc;small.height=H*sc; const jq=.25+.4*r();
  for(const [vy,vp] of VIEWS){
    const yaw=vy+(r()-.5)*10,pitch=vp+cam0[2]+(r()-.5)*6,roll=(r()-.5)*8;
    const q=new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch*Math.PI/180,yaw*Math.PI/180,roll*Math.PI/180,'YXZ'));
    const j={...base}; for(const n of ['eyeBlinkLeft','eyeBlinkRight']) j[n]=r()*.12;
    // eyes stay on the screen while the head turns
    const gz=Math.max(-1,Math.min(1,yaw*Math.PI/180/.6*.8)); if(gz>0){j.eyeLookInLeft=gz;j.eyeLookOutRight=gz;}else{j.eyeLookOutLeft=-gz;j.eyeLookInRight=-gz;}
    // st.shape: gaze only; blink=1/frown=1 there switches off the app's cosmetic rest nudges
    const st={shapes:NAMES.map(n=>j[n]),shape:n=>/^eyeLook/.test(n)?j[n]:(/^eyeBlink|^mouthFrown/.test(n)?1:0),q:[q.x,q.y,q.z,q.w]};
    head.deform(st);
    root.scale.setScalar(1); const tx=cam0[0]+(r()-.5)*.03,ty=cam0[1]-.29+(r()-.5)*.03; root.position.set(tx,ty,0);
    cam.position.set(0,0,dist+.09); cam.lookAt(0,0,0); cam.updateMatrixWorld();
    scene.add(root); renderer.render(scene,cam); scene.remove(root);
    const g=cx.createLinearGradient(0,0,W*.6,H);g.addColorStop(0,bgA);g.addColorStop(1,bgB);cx.filter='none';cx.fillStyle=g;cx.fillRect(0,0,W,H);
    const gu=[r(),r(),r(),r()]; if(hg) cx.filter=`blur(${(gu[0]*1.2).toFixed(2)}px) brightness(${(.65+.6*gu[1]).toFixed(2)}) contrast(${(.8+.35*gu[2]).toFixed(2)})`;
    cx.drawImage(renderer.domElement,0,0); cx.filter='none';
    if(hn){const im=cx.getImageData(0,0,W,H),d=im.data,s=4+gu[3]*14;for(let k=0;k<d.length;k+=4){const e=(Math.random()+Math.random()-1)*s;d[k]+=e;d[k+1]+=e;d[k+2]+=e;}cx.putImageData(im,0,0);}
    if(alien){const d=cx.getImageData(0,0,W,H),a=d.data,g=.7+.7*Math.random();for(let k=0;k<a.length;k++)if(k%4<3)a[k]=255*Math.pow(a[k]/255,g)+(Math.random()+Math.random()-1)*12;cx.putImageData(d,0,0);
      const x=small.getContext('2d');x.imageSmoothingQuality='high';x.drawImage(cv,0,0,small.width,small.height);
      const im=new Image();im.src=small.toDataURL('image/jpeg',jq);await im.decode();cx.drawImage(im,0,0,W,H);}
    const res=lm.detect(cv); const L=res.faceLandmarks[0];
    out.views.push({q:st.q.map(x=>+x.toFixed(5)),t:[+tx.toFixed(5),+ty.toFixed(5)],
      lm:L?L.flatMap(p=>[+(p.x*W).toFixed(2),+(p.y*H).toFixed(2),+(p.z*W).toFixed(2)]):null,
      m:L?Array.from(res.facialTransformationMatrixes[0].data,x=>+x.toFixed(4)):null,
      bs:L?Object.fromEntries(res.faceBlendshapes[0].categories.map(c=>[c.categoryName,+c.score.toFixed(3)])):null});
    if(shots) pics.push(cv.toDataURL('image/jpeg',.9));
  }
  if(shots) out.pics=pics;
  // keep the one shared context alive between people
  if(!window.keep) window.keep=head; else head.dispose();
  return out;
}
// one neutral head, no expression: shape only
export async function still(z,yaw){
  const head=await createHead({seed:1,fine:false,skin:'#d9a883',hair:'#3a2a20',shirt:'#3a4a5c',look:{identity:z,hair:2,eyes:'#4a3524'},shapeNames:NAMES});
  const {root,stage}=head._i,{renderer,scene}=stage; renderer.setSize(360,440,false);
  const q=new THREE.Quaternion().setFromEuler(new THREE.Euler(0,yaw*Math.PI/180,0));
  head.deform({shapes:NAMES.map(()=>0),shape:n=>/^eyeBlink|^mouthFrown/.test(n)?1:0,q:[q.x,q.y,q.z,q.w]});
  const cam=new THREE.PerspectiveCamera(17,360/440,.05,5);cam.position.set(0,.285,1.05);cam.lookAt(0,.285,0);
  root.position.set(0,0,0);root.scale.setScalar(1);scene.add(root);renderer.render(scene,cam);scene.remove(root);
  const c=document.createElement('canvas');c.width=360;c.height=440;const x=c.getContext('2d');x.fillStyle='#e9e7e3';x.fillRect(0,0,360,440);x.drawImage(renderer.domElement,0,0);
  if(!window.keep) window.keep=head; else head.dispose(); return c.toDataURL('image/png');
}
