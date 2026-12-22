# The two linear maps the face test page uses (landmarks -> 32 identity components), into fit-map.bin.
# "sharp" = the best map in known conditions; "steady" = condition shifts treated as noise, x2 (robust.py).
# Also in the file: fitted faces of pretend people in unseen conditions, the line-up's other heads.
from common import *
K=32; VS=[0,2,3,4,5]; HERE=os.path.dirname(os.path.abspath(__file__))+'/'
rng=np.random.default_rng(1)
D=[[np.load(S+f'{m}{k}_f.npz') for k in(0,1,2)] for m in('train','wide')]
XN,XW=[np.concatenate([d['X'][:,VS].reshape(len(d['X']),-1) for d in s]).astype(float) for s in D]
ZN,ZW=[np.concatenate([d['Z'] for d in s]) for s in D]; IN,IW=[np.concatenate([d['i'] for d in s]) for s in D]
def learn(X,Z,l): m=X.mean(0); C=X-m; w,U=np.linalg.eigh(C@C.T); w=np.maximum(w,0); return m,(C.T@(U@((U.T@Z)/(w+l*w.sum())[:,None])))[:,:K]
_,ja,jb=np.intersect1d(IN,IW,return_indices=True); d=XW[jb]-XN[ja]
X2=np.concatenate([XN[ja],XW[jb],XW[jb]+2*d[rng.permutation(len(d))]*rng.choice([-1,1],(len(d),1))]); Z2=np.concatenate([ZN[ja],ZW[jb],ZW[jb]])
maps={'sharp':learn(XW,ZW,1e-4),'steady':learn(X2,Z2,1e-4)}
a=np.load(S+'alien_f.npz'); XA,ZA=a['X'][:,VS].reshape(len(a['X']),-1).astype(float),a['Z']; t=np.load(S+'test_f.npz')
TS={'known':(t['X'][:,VS].reshape(len(t['X']),-1).astype(float),t['Z']),'unseen':(XA,ZA)}
MF=V[FACE]; ref=shape(np.zeros(1),np.load(S+'table.npy'))
blob=b''; head={'k':K,'views':[0,20,-20,35,-35],'landmarks':478,'arrays':{}}
def put(n,x,t):
    global blob
    x=np.ascontiguousarray(x,t); blob+=b'\0'*(-len(blob)%4); head['arrays'][n]=[np.dtype(t).str[1:],len(blob),x.size]; blob+=x.tobytes()
put('ref',ref,'<f4')
# Every 5th point of the front of the face, and how the 32 components move it: the page's millimetres.
IX=FACE[::5]; FB=B[:K][:,IX].reshape(K,-1); fs=np.abs(FB).max(1)/32767
put('faceV',V[IX],'<f4'); put('faceScale',fs,'<f4'); put('faceB',np.round(FB/fs[:,None]),'<i2')
for n,(m,W) in maps.items():
    s=np.abs(W).max(0)/32767; q=np.round(W/s).astype(np.int16); W8=q*s
    for ts,(X,Z) in TS.items():
        e=[np.mean([err(shape(h,FACE),shape(c,FACE)) for h,c in zip((X-m)@w,Z)]) for w in(W,W8)]; print(n,ts,'mm exact/stored %.3f %.3f'%tuple(e))
    put(n+'Mean',m,'<f4'); put(n+'Scale',s,'<f4'); put(n+'Map',q,'<i2')
    put(n+'Decoys',((XA-m)@W)[24:64],'<f4')
# How far apart faces are, for the page's yardstick: the same person seen twice cannot be had from these files, two people can.
f=[shape(c,FACE) for c in ZA]; print('two people %.2f'%np.mean([err(p,q) for p,q in zip(f,f[1:])]))
for n,(m,W) in maps.items():
    f=[shape(c,FACE) for c in (XA-m)@W]; head[n]={'twoFits':round(float(np.mean([err(p,q) for p,q in zip(f,f[1:])])),2),'fromAverage':round(float(np.mean([err(p,MF) for p in f])),2)}; print(n,head[n])
j=json.dumps(head,separators=(',',':')).encode(); j+=b' '*(-(8+len(j))%4)
open(HERE+'fit-map.bin','wb').write(b'VXLK'+np.uint32(len(j)).tobytes()+j+blob); print('fit-map.bin',8+len(j)+len(blob))
