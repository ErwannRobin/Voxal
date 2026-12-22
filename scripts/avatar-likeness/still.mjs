// Neutral portraits of given identities, for the side-by-side pictures.
/* global window */
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
import { fileURLToPath } from 'node:url'; import { chromium } from '@playwright/test'; import { readUnder } from './serve.mjs';
const HERE=path.dirname(fileURLToPath(import.meta.url)), SRC=path.join(HERE,'../../src'), LAB=path.join(HERE,'../../node_modules/.cache/gnm/likeness/lab.bin');
const [,, inp, out] = process.argv;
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
const J=JSON.parse(fs.readFileSync(inp)); for(let r=0;r<J.length;r++) for(let k=0;k<J[r].length;k++) for(const y of [0,40]) fs.writeFileSync(`${out}_${r}_${k}_${y}.png`,Buffer.from((await p.evaluate(([z,y])=>window.lab.still(z,y),[J[r][k],y])).split(',')[1],'base64'));
await b.close(); srv.close();
