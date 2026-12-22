# People files -> aligned landmarks (.npz).
from common import *
import sys
T=np.load(S+'table.npy'); ref=shape(np.zeros(1),T)
def nl(v):
    L=np.array(v['lm']).reshape(-1,3)*[1,-1,-1]; R,k,t=simil(L[:468],ref); return k*L@R+t
for f in sys.argv[1:]:
    P=load([f+'.ndjson']); np.savez(S+f+'_f.npz',Z=np.array([p['z'] for p in P]),X=np.array([[nl(v) for v in p['views']] for p in P],np.float32),i=[p['i'] for p in P],hair=[p['hair'] for p in P])
