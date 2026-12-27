// Test real pricing/checkout and Stars callback functions with completely fake services.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
const ts = (await import(process.env.TS_MODULE || 'typescript')).default;
const auth=await readFile(new URL('../supabase/functions/telegram-auth/index.ts',import.meta.url),'utf8');
const bot=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const take=(s,a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
const pl=take(auth,'async function plInvoice(','// Уведомление от Platega.');
const prices=take(auth,'async function myPrice(','type Gift =');
const stars='async function testStars(body){\n'+take(auth,'  if (body?.invoice) {','  return signIn(tg);')+'\n}';
const callbacks=take(bot,'type StarQuote =','// Сообщение другу о подарке');
const src=ts.transpileModule(prices+pl+stars+callbacks,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText;
const UUID='00000000-0000-4000-8000-000000000001',Q='00000000-0000-4000-8000-000000000002',FRIEND='00000000-0000-4000-8000-000000000003';
const base={m:350,y:2650,rm:490,ry:3990,campaign:null};
const sale={m:245,y:1855,rm:343,ry:2793,campaign:{enabled:true}};
let quote={...sale},row=null,inv=[],tgCalls=[],pgCalls=[],grants=[],priceFail=null,activeQuote=true;
const mock={
 auth:{getUser:async()=>({data:{user:{id:UUID}}})},
 rpc:async(name,body)=>{
  if(name==='pro_prices')return priceFail?{error:priceFail}:{data:quote};
  if(name==='stars_grant_pro'){grants.push(body);return {data:{fresh:false}}} throw Error(name)
 },
 from(name){
  if(name==='crypto_invoices')return {
    insert:async(o)=>{inv.push(o);return{}},update:()=>({eq:async()=>({})})
  };
  if(name==='pro_star_quotes')return {
    insert(o){row={...o,expires_at:new Date(Date.now()+900000).toISOString()};return{select:()=>({single:async()=>({data:{id:Q}})})}},
    select(){return{eq:()=>({maybeSingle:async()=>({data:row})})}}
  };
  if(name==='custom_prices')return{select:()=>({eq:()=>({maybeSingle:async()=>({data:null})})})};
  throw Error(name);
 }
};
const ctx=vm.createContext({
 admin:mock,STARS:{m:350,y:2650},RUB:{m:490,y:3990},PL_ID:'fake',PL_SECRET:'fake',SITE:'https://example.invalid/',TOKEN:'fake',ADMIN_ID:1,
 crypto:{randomUUID},tooMany:async()=>false,giftTarget:async()=>({id:FRIEND,nick:'test',name:'test'}),
 json:(o,status=200)=>({o,status}),pl:async(path,req)=>{pgCalls.push(JSON.parse(req.body));return {ok:true,status:200,data:{redirect:'fake-link',transactionId:'fake-id'}}},
 fetch:async(url,req)=>{tgCalls.push(JSON.parse(req.body));return{json:async()=>({ok:true,result:'fake-star-link'})}},
 tg:async(method,body)=>{tgCalls.push({method,...body});return{}},send:async()=>{},console:{error:()=>{}},
 userById:async(id)=>({id}),isBanned:()=>false,priceOf:async()=>({m:350,y:2650}),esc:String,
});
vm.runInContext(src,ctx);
const plCall=b=>ctx.plInvoice(b);
for(const [kind,method] of [[{},2],[{card:true},11],[{crypto:true},13]]){
 let r=await plCall({pl_invoice:'m',expected_amount:343,access_token:'fake',...kind});
 assert.equal(r.status,200);assert.equal(r.o.amount,343);assert.equal(pgCalls.at(-1).paymentMethod,method);assert.equal(pgCalls.at(-1).paymentDetails.amount,343);assert.equal(inv.at(-1).price_rub,343);
}
let n=pgCalls.length;
assert.equal((await plCall({pl_invoice:'y',expected_amount:3990,access_token:'fake'})).o.error,'price_changed');
assert.equal(pgCalls.length,n);
assert.equal((await plCall({pl_invoice:'y',expected_amount:2793,access_token:'fake'})).o.amount,2793);
quote={...base};assert.equal((await plCall({pl_invoice:'m',expected_amount:490})).o.amount,490);
priceFail={code:'PGRST202'};assert.equal((await plCall({pl_invoice:'m',expected_amount:490})).o.amount,490);priceFail=null;
console.log('PASS Platega SBP/card/crypto, month/year, changed price, disabled, migration fallback');
quote={...sale};
let r=await ctx.testStars({invoice:'y',expected_amount:1855});
assert.equal(r.o.amount,1855);assert.equal(row.amount,1855);assert.equal(row.period,'y');
const payload=tgCalls.at(-1).payload;assert.equal(JSON.parse(payload).q,Q);
quote={...base};
await ctx.preCheckout({id:'fake',currency:'XTR',total_amount:1855,invoice_payload:payload});assert.equal(tgCalls.at(-1).ok,true);
await ctx.preCheckout({id:'fake',currency:'XTR',total_amount:100,invoice_payload:payload});assert.equal(tgCalls.at(-1).ok,false);
row.expires_at=new Date(Date.now()-1).toISOString();await ctx.preCheckout({id:'fake',currency:'XTR',total_amount:1855,invoice_payload:payload});assert.equal(tgCalls.at(-1).ok,false);
await ctx.paid({chat:{id:1},from:{id:1},successful_payment:{invoice_payload:payload,currency:'XTR',total_amount:1855,telegram_payment_charge_id:'fake-charge'}});
assert.equal(grants.at(-1).p_user,UUID);assert.equal(grants.at(-1).p_stars,1855);assert.equal(grants.at(-1).p_period,'y');
n=grants.length;await ctx.paid({chat:{id:1},from:{id:1},successful_payment:{invoice_payload:payload,currency:'XTR',total_amount:10,telegram_payment_charge_id:'fake-charge2'}});assert.equal(grants.length,n);
quote={...base};r=await ctx.testStars({invoice:'m',expected_amount:350});assert.equal(JSON.parse(tgCalls.at(-1).payload).u,UUID);
quote={...sale};r=await ctx.testStars({invoice:'m',gift:'friend',expected_amount:245});assert.equal(row.gift_to,FRIEND);
n=tgCalls.length;r=await ctx.testStars({invoice:'m',expected_amount:350});assert.equal(r.o.error,'price_changed');assert.equal(tgCalls.length,n);
console.log('PASS Stars locked quote, expiration, amount validation, gift, legacy invoices, no duplicate provider calls');
const adminSource=take(bot,'type Campaign =','const CA_BASE =')+take(bot,'async function adminApi(','Deno.serve(async (req)');
let cfg={title:'Sale',enabled:false,starts_at:null,ends_at:null,m:350,y:2650,rm:490,ry:3990,updated_at:'2026-12-27T22:00:00Z'},writes=0,owner=false;
const adminMock={
 auth:{getUser:async()=>({data:{user:{id:UUID}}})},
 from(name){assert.equal(name,'pro_campaign');return{
   select:()=>({eq:()=>({single:async()=>({data:cfg})})}),
   update(patch){return{eq:()=>({eq:()=>({select:()=>({maybeSingle:async()=>{writes++;cfg={...cfg,...patch};return{data:cfg}}})})})}}
 }}
};
const ac=vm.createContext({admin:adminMock,ADMIN_ID:1,SERVICE:'fake',TOKEN:'fake',STARS:base,RUB:{m:490,y:3990},tgIdOf:async()=>owner?1:2,aj:(o,status=200)=>({o,status})});
vm.runInContext(ts.transpileModule(adminSource,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText,ac);
const save={admin_api:'campaign_save',title:'New Year',starts_at:null,ends_at:new Date(Date.now()+86400000).toISOString(),rm:299,ry:2990,m:250,y:2000,updated_at:cfg.updated_at};
assert.equal((await ac.adminApi(save)).status,403);assert.equal(writes,0);
owner=true;
assert.equal((await ac.adminApi({...save,rm:0})).status,400);assert.equal(writes,0);
assert.equal((await ac.adminApi(save)).status,200);assert.equal(cfg.enabled,false);assert.equal(cfg.rm,299);
assert.equal((await ac.adminApi({admin_api:'campaign_toggle',enabled:true,updated_at:'stale'})).status,400);
assert.equal((await ac.adminApi({admin_api:'campaign_toggle',enabled:true,updated_at:cfg.updated_at})).status,200);assert.equal(cfg.enabled,true);
assert.equal((await ac.adminApi({...save,updated_at:cfg.updated_at})).status,400);
assert.equal((await ac.adminApi({admin_api:'campaign_toggle',enabled:false,updated_at:cfg.updated_at})).status,200);assert.equal(cfg.enabled,false);
console.log('PASS owner-only API: validation, draft, explicit toggle, stale edits rejected');
