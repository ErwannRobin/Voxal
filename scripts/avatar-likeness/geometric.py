# Multi-view reprojection fit: identity, expression and poses together, lens unknown.
from common import *
import sys
T=np.load(S+'table.npy'); K=48; VS=[0,2,3,4,5]; FG=240/np.tan(np.radians(24)) # the lens is not known: assume 48 deg
PAIRS=[('mouthSmileLeft','mouthSmileRight'),('mouthFrownLeft','mouthFrownRight'),('browInnerUp','browOuterUpLeft','browOuterUpRight'),('browDownLeft','browDownRight'),('eyeSquintLeft','eyeSquintRight'),('eyeWideLeft','eyeWideRight'),('mouthPressLeft','mouthPressRight'),('jawOpen',)]
EX=np.array([sum(g*EB[en.index(t)][T] for n in q for t,g in MAP[n]) for q in PAIRS]); ES=.2
M=np.concatenate([B[:K][:,T],EX]); PR=np.r_[np.ones(K),np.full(len(EX),1/ES)]
def skew(v): O=np.zeros(len(v)); x,y,w=v.T; return np.stack([np.stack([O,w,-y],1),np.stack([-w,O,x],1),np.stack([y,-x,O],1)],1)  # d(Rv)/dw = -[v]x
def fit(p,sig,bias=None):
    n=len(VS); c=np.zeros(len(M)); pose=[]; obs=[]
    for k in VS:
        L=np.array(p['views'][k]['lm']).reshape(-1,3)[:468]; o=np.stack([L[:,0]-320,240-L[:,1]],1); obs.append(o)
        Y=np.stack([L[:,0],-L[:,1],-L[:,2]],1); R,s,_=simil(V[T],Y); R=R.T; Z=FG/s; ce=(V[T]@R.T).mean(0); m=o.mean(0)/s
        pose.append([R,np.array([m[0]-ce[0],m[1]-ce[1],-Z-ce[2]])])
    q=len(M); D=q+6*n
    for it in range(9):
        v=V[T]+np.tensordot(c,M,1); H=np.zeros((D,D)); g=np.zeros(D); H[range(q),range(q)]=PR**2; g[:q]=-PR**2*c
        for i in range(n):
            R,t=pose[i]; X=v@R.T+t; d=-X[:,2]; u=FG*X[:,:2]/d[:,None]; s=np.median(FG/d)
            o=obs[i]-(0 if bias is None else bias[i]*s*1)
            r=(o-u)/s/sig; w=1/np.sqrt(1+(r*sig/.006)**2).ravel()
            P=np.zeros((468,2,3)); P[:,0,0]=P[:,1,1]=FG/d; P[:,:,2]=u/d[:,None]; P/=s*sig
            Js=np.einsum('lab,qlb->laq',P,M@R.T).reshape(936,q); W=skew(v@R.T)
            Jw=np.einsum('lab,lbc->lac',P,W).reshape(936,3); Jt=P.reshape(936,3); J=np.c_[Js,Jw,Jt]; ix=np.r_[0:q,q+6*i:q+6*i+6]
            JW=J*w[:,None]; H[np.ix_(ix,ix)]+=JW.T@J; g[ix]+=JW.T@r.ravel()
        x=np.linalg.solve(H+1e-9*np.eye(D),g); c=c+x[:q]
        for i in range(n):
            a=x[q+6*i:q+6*i+3]; U,_,Vt=np.linalg.svd((np.eye(3)+np.array([[0,-a[2],a[1]],[a[2],0,-a[0]],[-a[1],a[0],0]]))@pose[i][0]); pose[i]=[U@Vt,pose[i][1]+x[q+6*i+3:q+6*i+6]]
    return c[:K]
if __name__=='__main__':
    P=load(['wide0.ndjson'])[:200]
    bias=[np.mean([((np.array(p['views'][k]['lm']).reshape(-1,3)[:468,:2]-(a:=project(p,k,T))[0])/a[1][:,None])*[1,-1] for p in P],0) for k in VS]
    print('mean landmark offset mm per view',[round(float(np.linalg.norm(b,axis=1).mean()*1000),2) for b in bias])
    np.save(S+'biasw.npy',bias); tune=sys.argv[1]=='tune'
    if tune:
        for nm,b in (('raw',None),('bias',bias)):
            print(nm,[(s,round(float(np.mean([err(shape(fit(p,s,b),FACE),shape(p['z'],FACE)) for p in P[:25]])),2)) for s in (.005,.01,.02,.04)],flush=True)
    else:
        a,b,ts=int(sys.argv[1]),float(sys.argv[2]),sys.argv[3]; Q=load([dict(known='test',unseen='alien')[ts]+'.ndjson'])[a::2]
        np.savez(S+f'e2w_{ts}_{a}.npz',raw=[fit(p,b) for p in Q],bias=[fit(p,b,bias) for p in Q])
