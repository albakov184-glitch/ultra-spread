import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const ts = (await import(process.env.TS_MODULE||'typescript')).default;
const bot=await readFile(new URL('../supabase/functions/telegram-bot/index.ts',import.meta.url),'utf8');
const take=(a,b)=>{const i=bot.indexOf(a);assert.ok(i>=0,a);return bot.slice(i,bot.indexOf(b,i));};
const transpile=s=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.None}}).outputText;
const esc=s=>s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const kb=rows=>({inline_keyboard:rows});
const mark=kb([[{text:'Открыть',web_app:{url:'https://example.invalid/'} }],[{text:'Назад',callback_data:'my:back'}]]);
let calls=[],failMedia=false,failRich=false;
const ctx=vm.createContext({FormData,Blob,Uint8Array,TOKEN:'fake',esc,APP:'https://example.invalid/',console:{error:()=>{}},
  fetch:async(url,req)=>{calls.push({url,req});return{json:async()=>({ok:!failMedia,description:failMedia?'test media error':''})}},
  tg:async(method,body)=>{calls.push({method,body});return {ok:!failRich,description:failRich?'test error':''}},
  welcomeTries:async()=>[{text:'Привет!\n\nP2Pro',parse_mode:'HTML',reply_markup:mark}],
  sendWelcome:async()=>{calls.push({method:'newWelcome'});}
});
vm.runInContext(transpile(take('const attrEsc =','type Campaign =')+take('function welcomeHtml(','// Экран меню')),ctx);
const text='Привет!\n\nP2Pro\n• 1\n• 2\n\nНачать';
const html=ctx.richHtml(text,mark,true,false,false);
assert.match(html,/Привет!<br><br>P2Pro<br>• 1<br>• 2<br><br>Начать/);
assert.ok(!html.includes('og.jpg'));
assert.equal(await ctx.richCardEdit(10,55,'Курс',mark,new Uint8Array([1,2,3]),'card.png'),true);
const post=calls.at(-1);assert.match(post.url,/editMessageText$/);
assert.equal(post.req.body.get('message_id'),'55');
const payload=JSON.parse(post.req.body.get('rich_message'));
assert.match(payload.html,/tg:\/\/photo\?id=card/);assert.match(payload.html,/<tg-button-row>/);
assert.equal(payload.media[0].media.media,'attach://card');assert.equal(post.req.body.get('card').name,'card.png');
await ctx.richCardEdit(10,55,'Сделок пока нет',mark);
assert.equal(calls.at(-1).method,'editMessageText');assert.equal(calls.at(-1).body.message_id,55);
failMedia=true;await ctx.richCardEdit(10,55,'Курс',mark,new Uint8Array([1]));
assert.equal(calls.at(-1).method,'editMessageText');assert.equal(calls.at(-1).body.message_id,55);
await ctx.backToMenu(10,55,true,10,'Имя',true);
assert.equal(calls.at(-1).method,'editMessageText');assert.match(calls.at(-1).body.rich_message.html,/Привет!<br><br>P2Pro/);
assert.ok(!calls.at(-1).body.rich_message.html.includes('og.jpg'));
failRich=true;await ctx.backToMenu(10,55,true,10,'Имя',true);
assert.ok(!calls.some(c=>['sendMessage','sendRichMessage','deleteMessage','newWelcome'].includes(c.method)));
console.log('PASS original whitespace, no welcome cover, rich image multipart edit, empty day, image fallback, same-message back');
