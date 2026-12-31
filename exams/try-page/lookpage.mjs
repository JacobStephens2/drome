import { serve } from '../../web/serve.mjs'
import { chromium } from '../../web/test/browser/playwright.mjs'
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'
const root=process.argv[2], T={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png'}
const s=http.createServer((q,r)=>{const f=path.join(root,decodeURIComponent(new URL(q.url,'http://x').pathname).replace(/\/$/,'/index.html'));fs.readFile(f,(e,b)=>{if(e){r.writeHead(404);r.end();console.log('404',q.url)}else{r.writeHead(200,{'content-type':T[path.extname(f)]||'application/octet-stream'});r.end(b)}})}).listen(0)
await new Promise(r=>s.once('listening',r)); const url=`http://localhost:${s.address().port}/`
const b=await chromium.launch()
await Promise.all([[1280,800,'light'],[390,844,'dark']].map(async([w,h,c])=>{
 const p=await b.newPage({viewport:{width:w,height:h},colorScheme:c}); p.on('console',m=>m.type()=='error'&&console.log(w,m.text())); p.on('pageerror',e=>console.log(w,'ERR',e))
 await p.goto(url); await p.waitForTimeout(1500)
 const f=p.frameLocator('#app'); await f.locator('input').first().fill('Sam'); await f.getByRole('button',{name:/start day 1/i}).click(); await p.waitForTimeout(1500)
 console.log(w,(await f.locator('body').innerText()).slice(0,60).replace(/\n/g,' '), await p.evaluate(()=>document.documentElement.scrollWidth))
 if(w>1000){await p.getByRole('button',{name:/open an invite/i}).click(); await p.waitForTimeout(800); await p.getByRole('button',{name:/last day/i}).click(); await p.waitForTimeout(1500)}
 await p.screenshot({path:`${process.argv[3]}-${w}.png`,fullPage:true}); }))
await b.close(); s.close()
