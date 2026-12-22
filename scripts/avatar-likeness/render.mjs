// Renders random GNM people through a pretend webcam and runs the app's Face Landmarker on them.
// node render.mjs <out.ndjson> <first id> <count> <train|wide|test|alien|plain|light|grade|noise|expr> [pictures of the first n]
/* global window */
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
import { fileURLToPath } from 'node:url'; import { chromium } from '@playwright/test'; import { readUnder } from './serve.mjs';
const HERE=path.dirname(fileURLToPath(import.meta.url)), SRC=path.join(HERE,'../../src'), LAB=path.join(HERE,'../../node_modules/.cache/gnm/likeness/lab.bin');
const [,, out, start, count, mode='train', shots='0'] = process.argv;
let gnm = fs.readFileSync(SRC+'/avatar/gnm-head.js','utf8');
const rep=(a,b)=>{ if(!gnm.includes(a)) throw new Error('patch '+a); gnm=gnm.replace(a,b); };
rep("return {\n    look,\n    deform,", "return {\n    _i:{root,stage:mine,materials,joints},\n    look,\n    deform,");
const mime={'.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm'};
const srv=http.createServer((q,r)=>{ const u=q.url.split('?')[0];
  const send=(b,t)=>{r.writeHead(200,{'content-type':t||'application/octet-stream'});r.end(b);};
  if(u==='/lab.html') return send('<!doctype html><body>','text/html');
  if(u==='/page.js') return send(fs.readFileSync(HERE+'/page.js'),'text/javascript');
  if(u==='/avatar/gnm-head.js') return send(gnm,'text/javascript');
  if(u==='/assets/avatar/gnm-head.bin') return send(fs.readFileSync(LAB));
  const b=readUnder(SRC,u); if(!b){r.writeHead(404);return r.end();} send(b,mime[path.extname(u)]);
}).listen(0); await new Promise(r=>srv.on('listening',r));
const b=await chromium.launch({executablePath:process.env.CHROMIUM||undefined,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
const p=await b.newPage(); p.on('pageerror',e=>console.error('PAGE',e.message)); p.on('console',m=>{ if(m.type()==='error'&&!/INFO|W0000|I0000/.test(m.text())) console.error(m.text().slice(0,300)); });
await p.goto(`http://127.0.0.1:${srv.address().port}/lab.html`);
await p.evaluate(()=>import('/page.js').then(m=>{window.lab=m; return m.init();}));
// VIEWS='0,0;20,0' = other head angles than the study's eight (check-page.mjs)
if(process.env.VIEWS) await p.evaluate(v=>window.lab.VIEWS.splice(0,99,...v),process.env.VIEWS.split(';').map(x=>x.split(',').map(Number)));
const w=fs.createWriteStream(out); const t0=Date.now();
for(let i=+start;i<+start+ +count;i++){
  const r=await p.evaluate(([i,mode,s])=>window.lab.person(i,mode,s),[i,mode,i-start<+shots]);
  if(r.pics){ r.pics.forEach((d,k)=>fs.writeFileSync(`${out}.${i}.${k}.jpg`,Buffer.from(d.split(',')[1],'base64'))); delete r.pics; }
  w.write(JSON.stringify(r)+'\n');
  if((i-start)%50===0) console.error(i, ((Date.now()-t0)/1000).toFixed(0)+'s');
}
w.end(); await b.close(); srv.close();
