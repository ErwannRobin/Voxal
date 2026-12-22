import numpy as np,json,sys,subprocess,os
from PIL import Image,ImageDraw,ImageFont
HERE=os.path.dirname(os.path.abspath(__file__))+'/'; S=HERE+'../../node_modules/.cache/gnm/likeness/'; ts,src=sys.argv[1:3]
d=np.load(S+f'H_{ts}.npz'); ii=[int(x) for x in np.load(S+f'{src}_f.npz')['i']]; H,e,Z=d['H'],d['e'],d['Z']; pad=lambda c:[float(x) for x in c]
ids=[ii.index(i) for i in range(24) if i in ii and os.path.exists(S+f'{src}.ndjson.{i}.0.jpg')][:8]   # the first eight, not picked by result
os.makedirs(S+'st',exist_ok=True)
json.dump([[pad(Z[j]),pad(np.r_[H[j,:48],np.zeros(65)]),pad(Z[(j+1)%len(Z)])]+([[0.]*113] if r==0 else []) for r,j in enumerate(ids)],open(S+f'st/{ts}.json','w'))
subprocess.run(['node',HERE+'still.mjs',S+f'st/{ts}.json',S+f'st/{ts}'],check=True)
f=ImageFont.load_default(20); w,h=180,220; cols=['camera picture','TRUTH','FITTED (48)','','average face','another person']; xs=[0,300,680,1060,1060,1440]
O=Image.new('RGB',(1820,40+h*len(ids)+0),'white'); D=ImageDraw.Draw(O)
for x,t in ((0,'camera picture'),(300,'TRUTH'),(680,'FITTED from landmarks'),(1060,'average face'),(1440,"another person")): D.text((x+6,8),t,fill='black',font=f)
for r,j in enumerate(ids):
    y=40+r*h; O.paste(Image.open(S+f'{src}.ndjson.{ii[j]}.0.jpg').resize((293,h)),(0,y))
    for x,(a,b) in zip((300,680,1060,1440),((r,0),(r,1),(0,3),(r,2))):
        for q,yaw in enumerate((0,40)): O.paste(Image.open(S+f'st/{ts}_{a}_{b}_{yaw}.png').convert('RGB').resize((w,h),Image.LANCZOS),(x+q*w,y))
    D.text((684,y+4),f'{e[j]:.1f} mm',fill='#b00020',font=f)
O.save(S+f'{ts}.png')
