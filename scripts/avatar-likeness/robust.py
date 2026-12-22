# Can the failure in unseen conditions be repaired? Condition shifts used as noise.
from common import *
import sys
rng=np.random.default_rng(1)
def get(*fs): D=[np.load(S+f+'_f.npz') for f in fs]; return np.concatenate([d['X'] for d in D]).astype(float),np.concatenate([d['Z'] for d in D])
XW,ZW=get('wide0','wide1','wide2'); XN,ZN=get('train0','train1','train2')
TS={'known':get('test'),'unseen':get('alien')}
MF=V[FACE]; GF=np.einsum('iva,jva->ij',B[:,FACE[::7]],B[:,FACE[::7]])
def nrm(v): R,k,t=simil(v,MF); return k*v@R+t
TY={}
for n,(X,Z) in TS.items(): t=[shape(c,FACE) for c in Z]; TY[n]=(t,np.array([nrm(x) for x in t]).reshape(len(t),-1)-MF.ravel())
def score(name,ts,ZH,ret=False):
    t,Y=TY[ts]; A=[shape(c,FACE) for c in ZH]; e=np.array([err(a,b) for a,b in zip(A,t)]); X=np.array([nrm(a) for a in A]).reshape(len(A),-1)-MF.ravel()
    d=(X**2).sum(1)[:,None]+(Y**2).sum(1)[None]-2*X@Y.T; rank=(d<np.diag(d)[:,None]-1e-15).sum(1)
    e0=np.array([err(MF,b) for b in t]); b=rng.integers(0,len(e),(1000,len(e))); ci=np.percentile(e[b].mean(1),[2.5,97.5])
    print(f'[{ts:6s}] {name:38s} {e.mean():.2f} mm (95% {ci[0]:.2f}-{ci[1]:.2f}) p90 {np.percentile(e,90):.2f} | beats average {np.mean(e<e0)*100:3.0f}% | rank-1 {np.mean(rank==0)*100:3.0f}% top-5 {np.mean(rank<5)*100:3.0f}% of {len(e)}',flush=True)
    return e
def flat(X,vs): return X[:,vs].reshape(len(X),-1)
def learn(X,Z,l): m=X.mean(0); C=X-m; w,U=np.linalg.eigh(C@C.T); w=np.maximum(w,0); return m,C.T@(U@((U.T@Z)/(w+l*w.sum())[:,None]))
def best(X,Z):
    n=len(X)*4//5; o=[]
    m=X[:n].mean(0); C=X[:n]-m; w,U=np.linalg.eigh(C@C.T); w=np.maximum(w,0); UZ=U.T@Z[:n]; Kv=(X[n:]-m)@C.T@U
    for l in 10.**np.arange(-6,-1.5,.5): D=Kv@(UZ/(w+l*w.sum())[:,None])-Z[n:]; o.append((np.einsum('ni,ij,nj->',D,GF,D),l))
    return min(o)[1]
SETS={'front':[0],'front+20':[0,2,3],'front+35':[0,4,5],'front+20+35':[0,2,3,4,5],'all 8':list(range(8))}

vs=SETS['front+20+35']; f=lambda X:flat(X,vs)
a=[np.load(S+f'train{k}_f.npz') for k in(0,1,2)]; b=[np.load(S+f'wide{k}_f.npz') for k in(0,1,2)]
ia=np.concatenate([d['i'] for d in a]); ib=np.concatenate([d['i'] for d in b]); _,ja,jb=np.intersect1d(ia,ib,return_indices=True)
assert np.allclose(ZN[ja],ZW[jb]); D=(f(XW)[jb]-f(XN)[ja]); print(len(D),'paired people; picture-condition shift, mm per landmark',round(float(np.sqrt((D**2).sum(1).mean()/ (478*5)))*1000,2))
XS=f(TS['unseen'][0]); m0,W0=learn(f(XW),ZW,1e-4); ZU=TS['unseen'][1]
H=(XS-m0)@W0; score('as before','unseen',H); h=len(H)//2
C=H.copy(); C[:h]-=(H-ZU)[h:].mean(0); C[h:]-=(H-ZU)[:h].mean(0); score('  common offset removed (oracle, 2-fold)','unseen',C)
for k in(.5,.7): score(f'  offset removed and shrunk x{k}','unseen',C*k)
for g in(1,2,4):
    # nuisance directions = the measured condition shifts of OTHER people, enlarged g times
    X=np.concatenate([f(XN)[ja],f(XW)[jb],f(XW)[jb]+g*D[rng.permutation(len(D))]*rng.choice([-1,1],(len(D),1))]); Z=np.concatenate([ZN[ja],ZW[jb],ZW[jb]])
    for l in((1e-4,1e-3) if g==2 else (1e-4,)):
        m,W=learn(X.astype(np.float32),Z.astype(np.float32),l)
        for ts in TS: score(f'robust x{g} lam {l:.0e}',ts,((f(TS[ts][0])-m)@W)[:,:48])
