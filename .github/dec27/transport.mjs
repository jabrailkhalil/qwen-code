import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
const req = createRequire(join(process.cwd(),'package.json'));
const {preview} = await import(pathToFileURL(join(dirname(req.resolve('vite/package.json')),'dist/node/index.js')));
const { chromium } = req('@playwright/test');
const { WebSocketServer, WebSocket } = req('ws');
const saved = dirname(fileURLToPath(import.meta.url));
const daemon = createServer((_,s)=>s.end('{}'));
const wss = new WebSocketServer({server:daemon});
const proxy=[];
wss.on('connection',(w,r)=>{proxy.push(new URL(r.url,'http://fixture').pathname); w.send(proxy.at(-1));});
daemon.listen(0,'127.0.0.1');
await once(daemon,'listening');
const chosen = '127.0.0.1:'+daemon.address().port;
process.env.QWEN_DAEMON_URL='http://'+chosen;
delete process.env.QWEN_SERVE_CLIENT_MCP_OVER_WS;
process.env.WEB_SHELL_E2E_USE_PREVIEW='1';
const result={started:new Date().toISOString(),proxy,origins:[],success:false};
const browser=await chromium.launch({args:['--disable-gpu','--renderer-process-limit=2']});
result.chromium=browser.version();
const get=async u=>{let r=await fetch(u);assert.equal(r.status,200);return r;};
const until=async (fn,reason)=>{for(let i=0;i<120;i++){if(fn())return;await sleep(100)} throw new Error(reason)};
async function round(){
 const session=await preview({configFile:join(process.cwd(),'vite.config.ts'),logLevel:'error',preview:{host:'127.0.0.1',port:0}});
 const server=session.httpServer;
 const host='127.0.0.1:'+server.address().port;
 const origin='http://'+host;
 const url=origin+'/e2e/host-directory-picker-harness.html?daemon='+encodeURIComponent(process.env.QWEN_DAEMON_URL);
 const meta={host,connections:[],violations:[],handshake:false,refresh:false,stopped:false,clientErrors:0};
 result.origins.push(meta);
 const pg=await browser.newPage({serviceWorkers:'block'});
 try{
  const staticHtml=await readFile(join(process.cwd(),'dist/index.html'),'utf8');
  assert.equal(await (await get(origin+'/')).text(),staticHtml);
  assert(!staticHtml.includes('/@vite/client'));
  meta.before=server.listenerCount('upgrade');
  pg.on('websocket',ws=>{
   const socketURL=new URL(ws.url());
   meta.connections.push(socketURL.host);
   ws.on('framereceived',({payload})=>{if(typeof payload==='string' && JSON.parse(payload).type==='connected')meta.handshake=true});
  });
  pg.on('pageerror',()=>meta.clientErrors++);
  pg.on('response',r=>{if(new URL(r.url()).pathname==='/@react-refresh')meta.refreshStatus=r.status()});
  pg.on('console',m=>{if(m.type()==='error'||m.type()==='warning')meta.clientErrors++});
  await pg.addInitScript(()=>{window.cspViolations=[];document.addEventListener('securitypolicyviolation',ev=>window.cspViolations.push(ev.effectiveDirective))});
  // Keep the injected client and React preamble. The full UI is tested in the unmodified Playwright spec.
  await pg.route('**/e2e/host-directory-picker-harness.tsx*',route=>route.fulfill({contentType:'text/javascript',body:'export {}'}));
  const response=await pg.goto(url);
  assert.equal(response.status(),200);
  const csp=response.headers()['content-security-policy'].split('; ').find(x=>x.startsWith('connect-src'));
  assert.equal(csp,"connect-src 'self' http://"+chosen+' ws://'+chosen);
  meta.exactPolicy=true;
  await until(()=>meta.handshake,'no HMR handshake');
  assert.deepEqual(meta.connections,[host]);
  meta.refresh=await pg.evaluate(()=>typeof window.$RefreshReg$==='function' && typeof window.$RefreshSig$==='function');
  meta.nodeMode=process.env.NODE_ENV;
  meta.injected=(await response.text()).includes('/@react-refresh');
  assert.equal(meta.injected,meta.nodeMode!=='production');
  assert.equal(meta.refreshStatus,meta.injected?200:undefined);
  assert.equal(meta.refresh,meta.injected);
  meta.violations=await pg.evaluate(()=>window.cspViolations);
  assert.deepEqual(meta.violations,[]);
  assert.equal(meta.clientErrors,0);
  assert.equal(server.listenerCount('upgrade'),meta.before+1);
  const second=await get(origin+'/e2e/settings-harness.html');
  assert((await second.text()).includes('/@vite/client'));
  assert.equal(server.listenerCount('upgrade'),meta.before+1);
  assert.equal(await (await get(origin+'/')).text(),staticHtml);
  for(const path of ['/terminal','/voice/stream','/acp','/workspaces/demo/acp','/workspaces/demo/voice/stream']){
   const client=new WebSocket('ws://'+host+path,{handshakeTimeout:5000});
   try{
    const [frame]=await once(client,'message');
    assert.equal(String(frame),path);
   }finally{client.terminate()}
  }
  meta.after=server.listenerCount('upgrade');
 }finally{
  await pg.close();
  await session.close();
  await until(()=>server.listenerCount('upgrade')===meta.before,'nested listener left');
  assert(!server.listening);
  meta.stopped=true;
 }
}
try {
 await round();
 await round();
 assert.notEqual(result.origins[0].host,result.origins[1].host);
 assert.equal(proxy.length,10);
 result.success=true;
}finally{
 await browser.close();
 for(const ws of wss.clients)ws.terminate();
 wss.close();
 daemon.closeAllConnections();
 await new Promise(resolve=>daemon.close(resolve));
 await writeFile(join(saved,'transport.json'),JSON.stringify(result,null,2));
}
console.log('Verified two preview origins, the Vite handshake, exact policy, static HTML, five upgrade routes and teardown.');
