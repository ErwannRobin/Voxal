# Identity components 9-32 for the app's own head file (which carries 8), as one byte a value: fit-head.bin.
from common import *
HERE=os.path.dirname(os.path.abspath(__file__))+'/'; T={'i2':'<i2','u2':'<u2','u1':'u1','i1':'i1'}
def read(p):
    b=open(p,'rb').read(); n=int(np.frombuffer(b,'<u4',1,4)[0]); h=json.loads(b[8:8+n]); return h,lambda k:np.frombuffer(b,T[h['arrays'][k][0]],h['arrays'][k][2],8+n+h['arrays'][k][1])
app,A=read(HERE+'../../src/assets/avatar/gnm-head.bin'); lab,L=read(S+'lab.bin'); n=app['vertices']; assert n==lab['vertices'] and (A('position')==L('position')).all()
I=L('identity').reshape(113,-1)[8:32].astype(float); s=np.abs(I).max(1)/127; q=np.round(I/s[:,None]).astype(np.int8)
scale=s*np.array(lab['identityScale'][8:32]); print('largest rounding, mm %.3f'%(scale.max()/2*1000),'bytes',q.nbytes)
j=json.dumps({'vertices':n,'k':32,'identityScale':[float('%.6g'%x) for x in scale],'jointIdentity':[[[round(v,6) for v in x] for x in c] for c in lab['jointIdentity'][8:32]]},separators=(',',':')).encode(); j+=b' '*(-(8+len(j))%4)
open(HERE+'fit-head.bin','wb').write(b'VXLH'+np.uint32(len(j)).tobytes()+j+q.tobytes())
