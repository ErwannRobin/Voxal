# The result tables: python score.py base|views|main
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
part=sys.argv[1]
if part=='base':
    for ts in TS:
        Z=TS[ts][1]; score('average face',ts,np.zeros((len(Z),1))); score("wrong person's face",ts,np.roll(Z,1,0)); score('invented face (app today)',ts,(rng.random((len(Z),3,8)).sum(1)-1.5)*1.5)
        for K in(8,16,24,32,48): score(f'perfect fit cut to {K}',ts,Z[:,:K])
        D=[np.load(S+f'e2w_{ts}_{a}.npz') for a in(0,1)]
        for nm in('raw','bias'): H=np.zeros((len(Z),48)); H[0::2]=D[0][nm]; H[1::2]=D[1][nm]; score('geometric 5 views, '+nm,ts,H)
elif part=='views':
    for nm,vs in SETS.items():
        X=flat(XW,vs); l=best(X,ZW); m,W=learn(X,ZW,l)
        for ts in TS: score(f'learned(wide) {nm} lam {l:.0e}',ts,(flat(TS[ts][0],vs)-m)@W)
elif part=='main':
    vs=SETS['front+20+35']; X=flat(XW,vs); l=best(X,ZW)
    for t in(375,750): m,W=learn(X[:t],ZW[:t],l); [score(f'learned from {t} people',ts,(flat(TS[ts][0],vs)-m)@W) for ts in TS]
    m,W=learn(flat(XN,vs),ZN,best(flat(XN,vs),ZN)); [score('learned, clean pictures only',ts,(flat(TS[ts][0],vs)-m)@W) for ts in TS]
    m,W=learn(X,ZW,l); np.savez(S+'model.npz',m=m,W=W)
    for ts in TS:
        H=(flat(TS[ts][0],vs)-m)@W; Z=TS[ts][1]; e=score('LEARNED wide, 5 views',ts,H); np.savez(S+f'H_{ts}.npz',H=H,e=e,Z=Z)
        for K in(8,16,24,32,48): score(f'  cut to {K}',ts,H[:,:K])
        score('  48, rounded to 1 byte each',ts,np.clip(np.round(H[:,:48]*127/4),-127,127)*4/127)
        reg={}
        for k,g in dict(nose='nose_region',chin='chin_region',forehead='forehead_region',upperlip='upper_lip_region',cheek='left_cheek_region',eye='left_orbital_region').items():
            ix=np.flatnonzero(G[g][FACE]); reg[k]=tuple(round(float(np.mean([err(shape(h,FACE),shape(t,FACE),ret=True)[ix].mean() for h,t in zip(A,Z)])),2) for A in (H,H*0))
        print('  regions, fit vs average, mm:',reg)
        idx=np.flatnonzero(skin&(V[:,1]>.19)); print('  whole head incl. ears, back:',round(float(np.mean([err(shape(h,idx),shape(z_,idx)) for h,z_ in zip(H,Z)])),2),'average',round(float(np.mean([err(V[idx],shape(z_,idx)) for z_ in Z])),2))
        print('  explained var, comps 1..16',np.round(1-((H-Z)**2).mean(0)/(Z**2).mean(0),2)[:16])
