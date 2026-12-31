import {readFileSync} from 'node:fs'; import {spawnSync} from 'node:child_process'
const m=await import('./core/core.js'); m.initSync({module:new WebAssembly.Module(readFileSync('core/core_bg.wasm'))})
const b=spawnSync('./target/release/par',['bulk','1','400'],{maxBuffer:1<<30}).stdout; let p=0; const T={},N={},t=(k,f)=>{const a=performance.now();const r=f();T[k]=(T[k]??0)+performance.now()-a;N[k]=(N[k]??0)+1;return r}
let bytes=0
while(p<b.length){const n=b.readUInt32LE(p+4);p+=16;let c=t('#open',()=>new m.Core(null));for(let i=0;i<n;i++){const s=()=>{const l=b.readUInt32LE(p);p+=4+l;return b.toString('utf8',p-l,p)};const x=s(),a=s(),w=s();bytes+=w.length;if(x=='#reopen'){const im=t('#image',()=>c.image());c.free();c=t('#fromimage',()=>new m.Core(im))}else t(x,()=>c.call(x,a))}t('#free',()=>c.free())}
console.log(bytes);console.table(Object.fromEntries(Object.entries(T).sort((a,b)=>b[1]-a[1]).slice(0,14).map(([k,v])=>[k,{ms:Math.round(v),n:N[k],each:(v/N[k]).toFixed(3)}])))
