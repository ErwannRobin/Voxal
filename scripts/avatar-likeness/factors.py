# Which picture condition moves the landmarks: same people, one condition at a time.
from common import *
T=np.load(S+'table.npy'); ref=shape(np.zeros(1),T)
D={m:{} for m in('plain','light','grade','noise','expr')}
for m in D:
    for l in open(S+f'f_{m}.ndjson'):
        d=json.loads(l); D[m][d['i']]=d
def nl(v):
    L=np.array(v['lm']).reshape(-1,3)*[1,-1,-1]; R,k,t=simil(L[:468],ref); return (k*L@R+t)*1000
for m in list(D)[1:]:
    o=[]
    for k in range(8):
        x=np.array([nl(D[m][i]['views'][k])-nl(D['plain'][i]['views'][k]) for i in D['plain'] if i in D[m] and D[m][i]['views'][k]['lm'] and D['plain'][i]['views'][k]['lm']])
        o.append((round(float(np.sqrt((x.mean(0)**2).sum(1).mean())),2),round(float(np.sqrt((x**2).sum(2).mean())),2)))
    print(m,'(systematic, total) mm for views',o)
