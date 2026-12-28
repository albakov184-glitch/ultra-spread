// P2Pro admin: isolated SDK session, no browser Web Lock dependency, no production requests.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { JSDOM } = await import(process.env.JSDOM_MODULE || 'jsdom');
const html = await readFile(new URL('../admin.html', import.meta.url), 'utf8');
const code = html.slice(html.indexOf("const SB_URL ="), html.indexOf('/* ---------- Навигация ---------- */'))
  .replace('const ADMIN_AUTH_TIMEOUT = 15000;', 'const ADMIN_AUTH_TIMEOUT = 60;')
  .replace('const ADMIN_NETWORK_TIMEOUT = 20000;', 'const ADMIN_NETWORK_TIMEOUT = 90;');
const markup = html.slice(html.indexOf('<body>'), html.indexOf('<script>\nconst SB_URL'));
const session = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' };
const response = (data, status=200) => ({ok: status<400, status, json: async()=>data});
const never = () => new Promise(()=>{});
async function fixture({link=true, redeemStatus=200, redeemData=session, setSessionError=false, setSessionHang=false, getSessionHang=false, stored=false, meStatus=200, meData={ok:true,name:'Тест'}, app=false}={}) {
  const d = new JSDOM(markup,{url:'https://p2pro.app/admin'+(link?'#k=ABCDEFGH2345':''),runScripts:'outside-only'});
  const w=d.window; const calls=[]; let opts; let current=stored?session:null;
  if(app)Object.defineProperty(w.navigator,'userAgent',{value:'P2ProAdmin'});
  // Simulate ordinary app's inaccessible/locked auth storage. Admin must not use it.
  w.localStorage.setItem('sb-existing-auth-token','untouched');
  Object.defineProperty(w.navigator,'locks',{value:{request(){throw new Error('shared Web Lock must not be used')}}});
  w.supabase={createClient(_url,_key,o){opts=o;return {auth:{
    async getSession(){if(getSessionHang)return never();return {data:{session:current},error:null}},
    async setSession(v){calls.push('setSession');await o.auth.lock('test',-1,async()=>{});if(setSessionHang)return never();if(setSessionError)return {data:{session:null},error:new Error('bad session')};current=v;return {data:{session:current},error:null}},
    async signOut(){current=null;}
  }}}};
  w.fetch=async (_url,init)=>{const body=JSON.parse(init.body);calls.push(body.admin_api);if(body.admin_api==='redeem'){assert.equal(body.code,'ABCDEFGH2345');return response(redeemData,redeemStatus)};if(body.admin_api==='me'){assert.equal(body.access_token,session.access_token);return response(meData,meStatus)};throw new Error('unexpected request');};
  w.closeUser=()=>{}; w.blCountsLoad=()=>{};w.go=p=>{calls.push('go:'+p)};
  w.eval(code+'\nwindow.boot=boot;');
  await w.boot();
  const el=id=>w.document.getElementById(id);
  assert.match(opts.auth.storageKey,/^p2pro-web-admin-v1-[0-9a-f]{16}$/);
  assert.equal(opts.auth.storage,w.sessionStorage);
  assert.equal(w.localStorage.getItem('sb-existing-auth-token'),'untouched');
  assert.equal(el('boot').classList.contains('out'),true,'loader must always close');
  return {d,w,el,calls,opts};
}
let f=await fixture();assert.deepEqual(f.calls,['redeem','setSession','me','go:dash']);assert.equal(f.el('app').hidden,false);assert.equal(f.w.location.hash,'');assert.equal(f.el('loginFail').hidden,true);f.d.window.close();
f=await fixture({link:false});assert.deepEqual(f.calls,[]);assert.equal(f.el('app').hidden,true);assert.equal(f.el('gate').hidden,false);f.d.window.close();
f=await fixture({redeemStatus:403,redeemData:{error:'expired'}});assert.deepEqual(f.calls,['redeem']);assert.equal(f.el('app').hidden,true);assert.match(f.el('loginFailText').textContent,/Код устарел/);f.d.window.close();
f=await fixture({setSessionError:true});assert.deepEqual(f.calls,['redeem','setSession']);assert.equal(f.el('app').hidden,true);assert.equal(f.el('loginFail').hidden,false);f.d.window.close();
f=await fixture({setSessionHang:true});assert.deepEqual(f.calls,['redeem','setSession']);assert.equal(f.el('app').hidden,true);assert.equal(f.el('loginFail').hidden,false);f.d.window.close();
f=await fixture({getSessionHang:true});assert.deepEqual(f.calls,['redeem','setSession']);assert.equal(f.el('app').hidden,true);assert.equal(f.el('loginFail').hidden,false);f.d.window.close();
f=await fixture({meStatus:403,meData:{error:'forbidden'}});assert.deepEqual(f.calls,['redeem','setSession','me']);assert.equal(f.el('app').hidden,true);assert.equal(f.el('gate').hidden,false);f.d.window.close();
f=await fixture({meData:{}});assert.equal(f.el('app').hidden,true);assert.equal(f.el('gate').hidden,false);f.d.window.close();
f=await fixture({link:false,stored:true});assert.deepEqual(f.calls,['me','go:dash']);assert.equal(f.el('app').hidden,false);f.d.window.close();
f=await fixture({link:false,app:true});assert.deepEqual(f.calls,[]);assert.equal(f.el('codeGate').hidden,false);assert.equal(f.el('app').hidden,true);f.el('codeIn').value='ABCD-EFGH-2345';await f.el('codeGo').onclick();assert.equal(f.el('app').hidden,false);f.d.window.close();
console.log('PASS admin login: link, status recovery, expiry, SDK errors/timeouts, owner gate, saved session, native code entry, isolated storage.');
