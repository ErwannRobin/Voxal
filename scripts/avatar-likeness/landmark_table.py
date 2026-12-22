# MediaPipe landmark -> GNM vertex, by projecting the known heads.
from common import *
P=load(['train0.ndjson'])[:150]; idx=np.flatnonzero(skin&(V[:,2]>.0)&(V[:,1]>.18))

def nrm(v,F):
    n=np.zeros_like(v); fn=np.cross(v[F[:,1]]-v[F[:,0]],v[F[:,2]]-v[F[:,0]])
    for i in range(3): np.add.at(n,F[:,i],fn)
    return n/np.maximum(np.linalg.norm(n,axis=1,keepdims=True),1e-12)
N0=nrm(V,F)[idx]
def run(PP,cand):          # cand: 468 x C indices into idx, or None = all
    u=np.arange(len(idx)) if cand is None else np.unique(cand); pos=np.searchsorted(u,cand) if cand is not None else None
    D=0; n=0
    for p in PP:
        for k in (0,2,3,6,7):
            px,s,_=project(p,k,idx[u]); L=np.array(p['views'][k]['lm']).reshape(-1,3)[:468,:2]
            vis=(N0[u]@quat(p['views'][k]['q']).T)[:,2]>0.05
            if pos is None: q,ss,vv=px[None],s[None],vis[None]
            else: q,ss,vv=px[pos],s[pos],vis[pos]
            d=(((L[:,None]-q)/ss[...,None])**2).sum(2); D=D+np.minimum(d,1e-3)+(~vv)*2e-5; n+=1
    return D/n
D=run(P[:8],None); cand=np.sort(np.argpartition(D,40,1)[:,:40],1); D=run(P,cand)
b=D.argmin(1); T=idx[cand[np.arange(468),b]]; rms=np.sqrt(D.min(1))*1000
np.save(S+'table.npy',T); np.save(S+'table_rms.npy',rms)
print('landmark to vertex rms mm: median %.2f p90 %.2f max %.2f; distinct vertices %d'%(np.median(rms),np.percentile(rms,90),rms.max(),len(set(T))))
