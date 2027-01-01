import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';
const ts = (await import(process.env.TS_MODULE || 'typescript')).default;
const a=await readFile(new URL('../supabase/functions/telegram-auth/index.ts',import.meta.url),'utf8');
const b=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const take=(s,x,y)=>s.slice(s.indexOf(x),s.indexOf(y,s.indexOf(x)));
const functions=take(a,'const enc =','const admin =')+take(a,'async function boundedBody','// Аккаунт ищем')+take(a,'function positiveAmount','Deno.serve(')+take(a,'async function xrWebhook','type Grant =');
let live={}, row={id:'p2p_'+'a'.repeat(32),price_rub:299,provider:'platega'}, grants=0, alerts=0, checks=0, rateError=false;
const tx='00000000-0000-4000-8000-000000000001';
const admin={
  from(){return{select(){return{eq(){return{maybeSingle:async()=>({data:row})}}}}}},
  rpc:async(name)=>name==='security_rate_allow'?(rateError?{error:{code:'test'}}:{data:alerts===0}):(grants++,{data:{fresh:false}})
};
const ctx=vm.createContext({crypto:webcrypto,TextEncoder,TextDecoder,URLSearchParams,Response,Number,Date,JSON,console:{error(){}},TOKEN:'test',MAX_AGE:86400,PL_ID:'merchant',PL_SECRET:'secret',XR_SECRET:'test',ADMIN_ID:1,admin,
  pl:async()=>{checks++;return{ok:true,data:live}},xr:async()=>({ok:true,data:live}),grantNotify:async()=>{},tgSend:async()=>{alerts++}});
vm.runInContext(ts.transpileModule(functions,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText,ctx);
const request=new Request('https://test.invalid',{headers:{'x-merchantid':'merchant','x-secret':'secret'}});
const raw=JSON.stringify({id:tx,status:'CONFIRMED'});
for(const fields of [{},{amount:null,currency:'RUB'},{amount:'no',currency:'RUB'},{amount:299},{amount:true,currency:'RUB'},{amount:298.99,currency:'RUB'},{amount:299,currency:'USD'},{amount:0,currency:'RUB'}]){
 live={id:tx,status:'CONFIRMED',paymentDetails:fields};assert.equal((await ctx.plWebhook(request,raw)).status,500);
}
assert.equal(grants,0);assert.equal(alerts,1);
for(const provider of ['platega','platega_card','platega_crypto']){
 row.provider=provider;live={id:tx,status:'CONFIRMED',payload:row.id,paymentDetails:{amount:299,currency:'RUB'}};assert.equal((await ctx.plWebhook(request,raw)).status,200);
}
assert.equal(grants,3);
live.id='00000000-0000-4000-8000-000000000002';assert.equal((await ctx.plWebhook(request,raw)).status,500);assert.equal(grants,3);
live.id=tx;live.payload='other';assert.equal((await ctx.plWebhook(request,raw)).status,500);assert.equal(grants,3);
const badReq=new Request('https://test.invalid',{headers:{'x-merchantid':'merchant','x-secret':'wrong'}});
const before=checks;assert.equal((await ctx.plWebhook(badReq,raw)).status,403);assert.equal(checks,before);
row.provider='xrocket';assert.equal((await ctx.plWebhook(request,raw)).status,200);assert.equal(grants,3);
const signature=async(at)=>{
 const data=new URLSearchParams({auth_date:String(at),user:JSON.stringify({id:123})});
 const secret=await ctx.hmac(new TextEncoder().encode('WebAppData'),'test');
 const hash=await ctx.hmac(secret,[...data.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+'='+v).join('\n'));
 data.set('hash',Buffer.from(hash).toString('hex'));return data.toString();
};
const now=Math.floor(Date.now()/1000);
assert.equal((await ctx.checkInit(await signature(now),3600)).id,123);
assert.equal(await ctx.checkInit(await signature(now+3600),3600),null);
assert.equal(await ctx.checkInit(await signature(now-3601),3600),'old');
assert.equal((await ctx.checkInit(await signature(now-3601),86400)).id,123);
assert.equal(await ctx.boundedBody(new Request('https://test.invalid',{method:'POST',body:'abc'}),3),'abc');
assert.equal(await ctx.boundedBody(new Request('https://test.invalid',{method:'POST',body:'abcd'}),3),null);
assert.equal(await ctx.boundedBody(new Request('https://test.invalid',{method:'POST',body:'a',headers:{'content-length':'100'}}),3),null);
rateError=true;assert.equal(await ctx.allowRate('invoice','x'),false);assert.equal(await ctx.allowRate('bot','x',true),true);
assert.ok(b.indexOf('if (!SECRET || req.headers') < b.indexOf('if (SERVICE) await blCols().catch'));
console.log('PASS payment details, provider binding, amount/currency denial, timestamp, bounded body, fail-closed rate checks');
