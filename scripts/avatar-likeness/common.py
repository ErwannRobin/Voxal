"""Shared by the avatar-likeness study (docs/avatar-likeness.md): GNM, the people files, alignment and error."""
import json
import os

import numpy as np

CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../node_modules/.cache/gnm/')
S = CACHE + 'likeness/'
z = np.load(CACHE + 'gnm_openxr_head.npz')
G={str(k):g>.5 for k,g in zip(z['vertex_group_names'],z['vertex_groups'])}
V=z['template_vertex_positions'].astype(np.float64); NC=113
B=z['vertex_identity_basis'][:NC].astype(np.float64); JB=z['joint_identity_basis'][:NC].astype(np.float64); J0=z['template_joint_positions'].astype(np.float64)
en=[str(n) for n in z['expression_names']]; EB=z['expression_basis'].astype(np.float64)
F=z['triangles']; HW=1-z['skinning_weights'][0]
MAP=json.load(open(S+'map.json')); NAMES=list(MAP)
skin=G['skin_exterior']; FACE=np.flatnonzero(G['hockey_mask']&skin)
REG={'nose':'nose_region','chin':'chin_region','forehead':'forehead_region'}
def load(fs,full=False):
    P=[]
    for f in fs:
        for l in open(S+f):
            try: d=json.loads(l)
            except Exception: continue
            if all(v['lm'] for v in d['views']): P.append(d)
            else: print('no face in a view',d['i'],[i for i,v in enumerate(d['views']) if not v['lm']])
    return P
def exw(p):
    w=np.zeros(len(en))
    for n,x in zip(NAMES,p['ex']):
        if x>.004:
            for t,g in MAP[n]: w[en.index(t)]+=x*g
    return np.minimum(1,w)
def quat(q):
    x,y,zz,w=q
    return np.array([[1-2*(y*y+zz*zz),2*(x*y-zz*w),2*(x*zz+y*w)],[2*(x*y+zz*w),1-2*(x*x+zz*zz),2*(y*zz-x*w)],[2*(x*zz-y*w),2*(y*zz+x*w),1-2*(x*x+y*y)]])
def shape(c,idx): c=np.asarray(c); return V[idx]+np.tensordot(c,B[:len(c)][:,idx],1)
def project(p,k,idx):
    v=shape(p['z'],idx)+np.tensordot(exw(p),EB[:,idx],1); J=J0[1]+np.tensordot(p['z'],JB[:,1],1)
    o=p['views'][k]; R=quat(o['q']); w=HW[idx][:,None]; v=v+((J+(v-J)@R.T)-v)*w+np.array([*o['t'],0])
    f=240/np.tan(np.radians(p['fov']/2)); d=p['dist']+.09-v[:,2]
    return np.stack([320+f*v[:,0]/d,240-f*v[:,1]/d],1),f/d,v
def simil(X,Y,scale=True):  # map X onto Y
    mx,my=X.mean(0),Y.mean(0); a,b=X-mx,Y-my; U,s,Vt=np.linalg.svd(a.T@b); D=np.diag([1,1,np.sign(np.linalg.det(U@Vt))])
    R=(U@D@Vt); k=(s*np.diag(D)).sum()/(a**2).sum() if scale else 1.; return R,k,my-k*mx@R
def err(A,T,scale=True,ret=False):
    R,k,t=simil(A,T,scale); e=np.linalg.norm(k*A@R+t-T,axis=1)*1000
    return e if ret else e.mean()
