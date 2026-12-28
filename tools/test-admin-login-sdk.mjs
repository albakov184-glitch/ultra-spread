// Integration test against the pinned browser SDK. Stub every HTTP request.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { JSDOM } = await import(process.env.JSDOM_MODULE || 'jsdom');
const html = await readFile(new URL('../admin.html', import.meta.url), 'utf8');
const code = html.slice(html.indexOf('const SB_URL ='), html.indexOf('/* ---------- Навигация ---------- */'));
const markup = html.slice(html.indexOf('<body>'), html.indexOf('<script>\nconst SB_URL'));
const sdk = await readFile(process.env.SUPABASE_UMD || new URL('../node_modules/@supabase/supabase-js/dist/umd/supabase.js', import.meta.url), 'utf8');
const id = '11111111-2222-4333-8444-555555555555';
const user = { id, email:'mock@example.invalid', aud:'authenticated', role:'authenticated', created_at:'2026-01-01T00:00:00Z', app_metadata:{}, user_metadata:{} };
const jwt = [Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'), Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,sub:id,role:'authenticated'})).toString('base64url'), 'mock'].join('.');
const dom = new JSDOM(markup,{url:'https://p2pro.app/admin#k=ABCDEFGH2345',runScripts:'outside-only',pretendToBeVisual:true});
const w=dom.window;
w.Headers=Headers;w.Response=Response;w.Request=Request;w.TextEncoder=TextEncoder;w.TextDecoder=TextDecoder;
let lockCalls=0, events=[];
Object.defineProperty(w.navigator,'locks',{value:{request(){lockCalls++;return new Promise(()=>{});}}});
Object.defineProperty(w.document,'currentScript',{configurable:true,value:{tagName:'SCRIPT',src:'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js'}});
const reply = data => new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
w.fetch=async (input,init)=>{
  const u=String(input);
  if(u.includes('/auth/v1/user')){events.push('auth-user');return reply(user);}
  if(u.includes('/functions/v1/telegram-bot')){
    const b=JSON.parse(init.body);events.push(b.admin_api);
    if(b.admin_api==='redeem'){assert.equal(b.code,'ABCDEFGH2345');return reply({access_token:jwt,refresh_token:'mock-refresh'});}
    if(b.admin_api==='me'){assert.equal(b.access_token,jwt);return reply({ok:true,name:'Тест'});}
  }
  throw Error('unexpected network request');
};
w.closeUser=()=>{};w.blCountsLoad=()=>{};w.go=p=>events.push('go:'+p);
w.eval(sdk);w.eval(code+'\nwindow.boot=boot;window.sb=sb;');
try {
  await Promise.race([w.boot(),new Promise((_,j)=>setTimeout(()=>j(Error('boot hung')),1000))]);
  assert.equal(w.document.getElementById('app').hidden,false);
  assert.equal(lockCalls,0);
  assert.deepEqual(events,['redeem','auth-user','me','go:dash']);
  assert.ok(w.sessionStorage.getItem([...Array(w.sessionStorage.length)].map((_,i)=>w.sessionStorage.key(i)).find(k=>k.startsWith('p2pro-web-admin-v1-'))));
  assert.equal(w.localStorage.getItem('sb-liddntvlxlupwfhpuwnp-auth-token'),null);
  console.log('PASS real pinned Supabase 2.45.4: admin login works with stuck browser Web Locks, verifies owner, isolated session.');
} finally { await w.sb.auth.stopAutoRefresh();dom.window.close(); }
