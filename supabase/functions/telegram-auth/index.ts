// P2Pro — вход через Telegram в мини-аппе.
// Мини-апп присылает initData — данные пользователя, подписанные Telegram токеном бота. Проверяем подпись,
// находим или создаём аккаунт этого пользователя Telegram и выдаём приложению обычную сессию Supabase.
// Токен бота — в Supabase → Edge Functions → Secrets (TELEGRAM_BOT_TOKEN), ключи Supabase функция получает сама.

import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';
const SB_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ANON = Deno.env.get('SUPABASE_ANON_KEY') || SERVICE;
const CHANNEL = '@P2ProChannel';   // обязательная подписка. Бот должен быть админом канала, иначе Telegram не скажет, кто подписан
const MAX_AGE = 24 * 3600;   // initData старше суток не принимаем — пусть перезапустит мини-апп
const STARS = { m: 350, y: 2650 };   // цены PRO в звёздах. Такие же — в боте (telegram-bot) и в приложении (index.html)
const RUB = { m: 490, y: 3990 };     // цены PRO в рублях (сайт). Такие же — в приложении
// xRocket Pay — оплата криптой на сайте. Ключи — в Supabase → Edge Functions → Secrets
const XR_TOKEN = Deno.env.get('XROCKET_API_TOKEN') ?? '';
const XR_SECRET = Deno.env.get('XROCKET_WEBHOOK_SECRET') ?? '';
const XR_API = 'https://pay.api.xrocket.exchange';
// Platega — оплата через СБП, картой и криптовалютой (с ноября 2026 крипта тоже через Platega, вместо xRocket). ID мерчанта и API-ключ — в Secrets (PLATEGA_MERCHANT_ID, PLATEGA_SECRET)
const PL_ID = Deno.env.get('PLATEGA_MERCHANT_ID') ?? '';
const PL_SECRET = Deno.env.get('PLATEGA_SECRET') ?? '';
const PL_API = 'https://app.platega.io';
const SITE = 'https://p2pro.app/';
const ADMIN_ID = 6928515440;

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

const enc = new TextEncoder();
async function hmac(key: Uint8Array, data: string) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

type TgUser = { id: number; first_name?: string; last_name?: string; username?: string };

// Проверка по документации Telegram: все поля, кроме hash, по алфавиту через \n, подпись HMAC-SHA256
// ключом HMAC-SHA256("WebAppData", токен бота)
async function checkInit(initData: string, maxAge = MAX_AGE): Promise<TgUser | 'old' | null> {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(enc.encode('WebAppData'), TOKEN);
  if (!same(hex(await hmac(secret, dcs)), hash.toLowerCase())) return null;
  const at = Number(p.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(at) || at <= 0 || at > now + 60) return null;
  if (now - at > maxAge) return 'old';
  let user: TgUser | null = null; try { user = JSON.parse(p.get('user') ?? 'null'); } catch (_) { /* битые данные */ }
  return user && Number.isSafeInteger(user.id) && user.id > 0 ? user : null;
}

const admin = createClient(SB_URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });

// Read bounded streams, including requests without Content-Length. Never buffer oversized bodies.
async function boundedBody(req: Request, max: number): Promise<string | null> {
  const size = req.headers.get('content-length');
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > max)) return null;
  if (!req.body) return '';
  const reader = req.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  } catch (_) { return null; }
}
async function allowRate(scope: string, subject: string, failOpen = false): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc('security_rate_allow', { p_scope: scope, p_subject: subject });
    if (error || typeof data !== 'boolean') { console.error('security rate unavailable', scope, error?.code); return failOpen; }
    return data;
  } catch (_) { return failOpen; }
}


// Аккаунт ищем только по таблице tg_users, а не по почте: так никто не сможет заранее зарегистрировать
// «чужую» почту по форме и попасть в аккаунт человека, который потом войдёт через Telegram
async function userFor(tg: TgUser, retry = true): Promise<{ id: string; email?: string; user_metadata?: Record<string, unknown> }> {
  const { data: row, error } = await admin.from('tg_users').select('user_id').eq('tg_id', tg.id).maybeSingle();
  if (error) throw error;
  if (row) {
    const { data, error: e } = await admin.auth.admin.getUserById(row.user_id);
    if (e || !data.user) throw e ?? new Error('user missing');
    return data.user;
  }
  const name = [tg.first_name, tg.last_name].filter(Boolean).join(' ').trim().slice(0, 32) || tg.username || 'Telegram';
  // Служебный адрес: домен .invalid не существует, письма на него уйти не могут. Случайная часть — чтобы адрес нельзя было угадать
  const email = `tg${tg.id}-${crypto.randomUUID().slice(0, 8)}@telegram.invalid`;
  const { data: c, error: ce } = await admin.auth.admin.createUser({ email, email_confirm: true, user_metadata: { name, tg_username: tg.username ?? '' }, app_metadata: { tg_id: tg.id } });
  if (ce || !c.user) throw ce ?? new Error('create failed');
  const { error: ie } = await admin.from('tg_users').insert({ tg_id: tg.id, user_id: c.user.id });
  if (ie) {
    // Два входа одновременно: другой успел первым — убираем лишний аккаунт и берём его
    await admin.auth.admin.deleteUser(c.user.id).catch(() => {});
    if (ie.code === '23505' && retry) return userFor(tg, false);
    throw ie;
  }
  return c.user;
}

// Фото профиля Telegram для аватарки. В данных мини-аппа ссылки на фото чаще всего нет, поэтому берём его
// через бота и кладём копию в публичное хранилище avatars (ссылка на сам файл Telegram содержит токен бота — отдавать её нельзя).
// Обновляем не чаще раза в сутки; если не вышло — вход всё равно проходит
async function savePhoto(tg: TgUser, user: { id: string; user_metadata?: Record<string, unknown> }) {
  const meta = user.user_metadata ?? {};
  if (Date.now() - Number(meta.avatar_at || 0) < 864e5 && meta.tg_username === (tg.username ?? '')) return;
  const api = (m: string) => fetch(`https://api.telegram.org/bot${TOKEN}/${m}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
  let avatar = String(meta.avatar || '');
  try {
    const ph = await api(`getUserProfilePhotos?user_id=${tg.id}&limit=1`);
    const sizes: { file_id: string; file_unique_id: string; width: number }[] = ph?.result?.photos?.[0] ?? [];
    const pick = sizes.find((x) => x.width >= 160) ?? sizes[sizes.length - 1];
    if (ph?.ok && !pick) avatar = '';   // фото убрали или скрыли
    if (pick) {
      const f = await api(`getFile?file_id=${encodeURIComponent(pick.file_id)}`);
      const img = f?.result?.file_path && await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.result.file_path}`, { signal: AbortSignal.timeout(5000) });
      if (img?.ok) {
        const path = `${user.id}.jpg`;
        const { error } = await admin.storage.from('avatars').upload(path, new Uint8Array(await img.arrayBuffer()), { contentType: 'image/jpeg', upsert: true });
        if (!error) avatar = admin.storage.from('avatars').getPublicUrl(path).data.publicUrl + '?v=' + pick.file_unique_id;
      }
    }
  } catch (e) { console.error('telegram-auth photo', e); }   // сбой Telegram: оставляем прежнее фото, но отметку времени ставим — иначе каждый вход ждал бы таймауты
  await admin.auth.admin.updateUserById(user.id, { user_metadata: { ...meta, avatar, avatar_at: Date.now(), tg_username: tg.username ?? '' } });
}

// true — подписан, false — нет, null — проверить не удалось (сбой Telegram, бот не админ): тогда пускаем, чтобы не закрыть вход всем
async function subscribed(id: number): Promise<boolean | null> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/getChatMember?chat_id=${encodeURIComponent(CHANNEL)}&user_id=${id}`, { signal: AbortSignal.timeout(5000) }).then((x) => x.json());
    if (!r?.ok) return null;
    const m = r.result;
    return ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && !!m.is_member);
  } catch (_) { return null; }
}

// Заблокирован ли аккаунт этого человека (блокирует владелец в админке бота). Тогда ни входа, ни приложения
async function blockedTg(id: number) {
  const { data, error } = await admin.from('tg_users').select('user_id').eq('tg_id', id).maybeSingle();
  if (error) throw error;
  if (!data) return false;
  const { data: u, error: ue } = await admin.auth.admin.getUserById(data.user_id);
  if (ue) throw ue;
  const until = u?.user?.banned_until;
  return !!until && Date.parse(until) > Date.now();
}

// Вход: находим или создаём аккаунт этого человека Telegram и выдаём приложению сессию Supabase
async function signIn(tg: TgUser) {
  try {
    const user = await userFor(tg);
    // Ник для поиска в админке бота: таблицу пишет только сервер, в отличие от данных профиля
    await admin.from('tg_users').update({ username: tg.username ?? null }).eq('tg_id', tg.id).then(() => {}, () => {});
    await savePhoto(tg, user).catch((e) => console.error('telegram-auth photo', e));
    // Сессию выдаём через одноразовую ссылку входа: создаём её ключом сервера и сразу же подтверждаем. Письмо не отправляется
    const { data: link, error: le } = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email! });
    if (le) throw le;
    const pub = createClient(SB_URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await pub.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: 'magiclink' });
    if (error || !data.session) throw error ?? new Error('no session');
    return json({ access_token: data.session.access_token, refresh_token: data.session.refresh_token });
  } catch (e) {
    console.error('telegram-auth', e);
    return json({ error: 'server' }, 500);
  }
}

// Вход на сайте через бота (12-tglogin.sql). Сайт придумывает случайный номер запроса и открывает бота
// по ссылке t.me/P2ProAppBot?start=login_НОМЕР. Человек жмёт в боте «Войти», а сайт всё это время спрашивает здесь:
// подтвердили ли. Номер живёт 5 минут и срабатывает один раз
const LOGIN_TTL = 5 * 60e3;
async function webLogin(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) return json({ error: 'bad' }, 400);
  const { data: row, error } = await admin.from('login_requests').select('*').eq('id', id).maybeSingle();
  if (error) { console.error('login_requests', error); return json({ error: 'server' }, 500); }
  if (!row || row.status === 'new') return json({ status: 'wait' });   // бот ещё не открыли или не нажали «Войти»
  if (row.status === 'no') return json({ status: 'no' });
  if (row.status !== 'ok' || Date.now() - Date.parse(row.created_at) > LOGIN_TTL) return json({ status: 'expired' });
  const tg = row.tg as TgUser;
  if (!tg?.id) return json({ status: 'expired' });
  // Не смогли проверить блокировку — не пускаем (сайт спросит снова через 2 секунды)
  const blocked = await blockedTg(tg.id).catch(() => null);
  if (blocked === null) return json({ status: 'wait' });
  if (blocked) return json({ error: 'blocked' }, 403);
  if (await subscribed(tg.id) === false) return json({ error: 'sub' }, 403);   // запрос остаётся: после подписки сайт спросит снова
  // Забираем подтверждение одним запросом: второй раз по тому же номеру войти нельзя
  const { data: claimed } = await admin.from('login_requests').update({ status: 'used' }).eq('id', id).eq('status', 'ok').select('id');
  if (!claimed?.length) return json({ status: 'expired' });
  const res = await signIn(tg);
  // Сбой при выдаче сессии — возвращаем подтверждение, чтобы сайт мог войти со следующей попытки
  if (res.status >= 500) await admin.from('login_requests').update({ status: 'ok' }).eq('id', id).eq('status', 'used').then(() => {}, () => {});
  return res;
}

/* ================= xRocket Pay: оплата криптой на сайте (15-xrocket.sql) ================= */
// Ответ xRocket. Не ответил за 20 секунд или нет связи — не зависаем, а возвращаем ошибку с причиной
// deno-lint-ignore no-explicit-any
const xr = (path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: any }> => fetch(XR_API + path, { ...init, signal: AbortSignal.timeout(20000),
  headers: { 'content-type': 'application/json', authorization: `Bearer ${XR_TOKEN}`, ...(init.headers ?? {}) } })
  .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
  .catch((e) => ({ ok: false, status: 0, data: { title: e?.name === 'TimeoutError' ? 'xRocket не ответил за 20 секунд' : 'нет связи с xRocket', detail: String(e?.message ?? e).slice(0, 100) } }));
const tgSend = (chat: number, text: string, markup?: unknown) => fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) }) }).catch(() => null);

// Подарок PRO другу: друг ищется по нику Telegram среди тех, кто уже входил в P2Pro
// Не больше 5 счетов за 10 минут на аккаунт: защита от спама счетами (платёжная система может счесть это мошенничеством)
async function tooMany(uid: string) {
  return !(await allowRate('invoice', uid));
}
// Персональная цена человека. Скидка по промокоду (once, 27-promo-once.sql) — только на свою первую покупку, не на подарки
async function myPrice(uid: string, cols: string, gift: boolean): Promise<Record<string, number> | null> {
  const { data, error } = await admin.from('custom_prices').select(cols + ', once').eq('user_id', uid).maybeSingle();
  if (error || !data) return null;
  return gift && (data as { once?: boolean }).once ? null : data as Record<string, number>;
}
// Расчёт с общей акцией выполняется в БД. До установки аддитивной миграции
// остаётся прежняя цена; при иных сбоях не выставляем счёт по догадке.
type EffectivePrices = { m: number; y: number; rm: number; ry: number; campaign: unknown | null };
async function effectivePrices(uid: string, gift: boolean): Promise<EffectivePrices> {
  const { data, error } = await admin.rpc('pro_prices', { p_uid: uid, p_gift: gift });
  if (!error && data && ['m','y','rm','ry'].every((k) => Number.isSafeInteger(data[k]) && data[k] > 0)) return data as EffectivePrices;
  if (error?.code !== 'PGRST202' && error?.code !== '42883') throw error ?? new Error('Invalid price response');
  const cp = await myPrice(uid, 'm, y, rm, ry', gift);
  return { m: cp?.m || STARS.m, y: cp?.y || STARS.y, rm: cp?.rm || RUB.m, ry: cp?.ry || RUB.y, campaign: null };
}
const expectsPrice = (v: unknown, amount: number) => v === undefined || (Number.isSafeInteger(v) && v === amount);
type Gift = { id: string; name: string; nick: string };
async function giftTarget(nick: unknown, buyer: string): Promise<Gift | { error: string }> {
  const n = String(nick ?? '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{4,32}$/.test(n)) return { error: 'gift_bad' };
  const { data } = await admin.from('tg_users').select('user_id, username').ilike('username', n.replace(/_/g, '\\_')).limit(2);
  const row = data?.[0]; if (!row) return { error: 'gift_nf' };
  if ((data?.length ?? 0) > 1) return { error: 'gift_many' };   // ник сменил владельца, а старая запись ещё не обновилась — не угадываем
  if (row.user_id === buyer) return { error: 'gift_self' };
  const { data: u } = await admin.auth.admin.getUserById(row.user_id);
  if (!u?.user || (u.user.banned_until && Date.parse(u.user.banned_until) > Date.now())) return { error: 'gift_nf' };
  return { id: row.user_id, nick: row.username, name: String(u.user.user_metadata?.name ?? row.username).slice(0, 40) };
}
async function giftFind(body: { gift_find?: string; access_token?: string }) {
  const { data: ud, error: ue } = await admin.auth.getUser(typeof body.access_token === 'string' ? body.access_token : '');
  if (ue || !ud?.user) return json({ error: 'auth' }, 401);
  if (ud.user.banned_until && Date.parse(ud.user.banned_until) > Date.now()) return json({ error: 'blocked' }, 403);
  if (!(await allowRate('gift', ud.user.id))) return json({ error: 'too_many' }, 429);
  const g = await giftTarget(body.gift_find, ud.user.id);
  // Имя — только первые буквы: чтобы подтвердить «тот ли это человек», но не раскрывать, кто пользуется P2Pro
  if ('error' in g) return json(g, 404);
  const masked = [...g.name].slice(0, 2).join('') + (g.name.length > 2 ? '…' : '');
  return json({ ok: true, name: masked, nick: g.nick });
}

// Оплата криптой через xRocket отключена (ноябрь 2026): счета выставляем в Platega (plInvoice, crypto: true).
// Приём уведомлений xRocket ниже оставлен — чтобы уже выставленные раньше счета, если их оплатят, всё равно включили PRO
// Уведомление от xRocket об оплате. Подпись: HMAC-SHA256(секрет вебхука, "{Signature-Timestamp}.{тело}") в hex
async function xrWebhook(req: Request, raw: string) {
  const ts = req.headers.get('signature-timestamp') ?? '', sig = (req.headers.get('signature') ?? '').toLowerCase();
  if (!XR_SECRET || !ts || !sig) return new Response('forbidden', { status: 403 });
  if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 15 * 60e3) return new Response('stale', { status: 403 });   // старое уведомление не принимаем повторно
  if (!same(hex(await hmac(enc.encode(XR_SECRET), `${ts}.${raw}`)), sig)) return new Response('forbidden', { status: 403 });
  let w: { data?: { event?: string; invoice?: { id?: string; clientInvoiceId?: string; status?: string; priceAmount?: string; priceCurrency?: string } } } = {};
  try { w = JSON.parse(raw); } catch (_) { return new Response('bad', { status: 400 }); }
  const inv = w.data?.invoice;
  if (w.data?.event !== 'invoice_status_changed' || inv?.status !== 'paid' || !/^p2p_[a-f0-9]{32}$/.test(inv.clientInvoiceId ?? '')) return new Response('ok');
  const { data: local, error: le } = await admin.from('crypto_invoices').select('id, provider, xr_id, price_rub').eq('id', inv.clientInvoiceId).maybeSingle();
  if (le) return new Response('retry', { status: 500 });
  if (!local || local.provider !== 'xrocket' || !local.xr_id) return new Response('ok');
  // Перепроверяем у самого xRocket, что счёт действительно оплачен
  const chk = await xr('/api/v1/invoice?clientInvoiceId=' + inv.clientInvoiceId);
  const live = chk.data?.data ?? chk.data;
  if (!chk.ok || live?.status !== 'paid') { console.error('xr check', chk.status, live?.status); return new Response('not paid', { status: 409 }); }
  const amt = positiveAmount(live.priceAmount), cur = typeof live.priceCurrency === 'string' ? live.priceCurrency.toUpperCase() : '';
  if (String(live.id ?? '') !== local.xr_id || live.clientInvoiceId !== local.id || amt === null || !['USDT','RUB'].includes(cur) || (cur === 'RUB' && amt < Number(local.price_rub))) {
    console.error('xr invoice verification failed', local.id); return new Response('retry', { status: 500 });
  }
  const { data: g, error } = await admin.rpc('crypto_grant_pro', { p_invoice: inv.clientInvoiceId, p_amount: String(amt), p_currency: cur });
  if (error) { console.error('crypto grant', error); return new Response('retry', { status: 500 }); }   // xRocket пришлёт ещё раз
  await grantNotify(g as Grant, inv.clientInvoiceId!, `${live.priceAmount ?? ''} ${live.priceCurrency ?? ''}`, true);
  return new Response('ok');
}
type Grant = { fresh: boolean; user_id?: string; gift_from?: string | null; period?: string; price_rub?: number; pro_until?: string; method?: string };
// PRO включён: сообщения получателю, дарителю и (для крипты) владельцу. Об оплате СБП и картой владельцу пишет бот — как о любой оплате в рублях
async function grantNotify(res: Grant, invoice: string, paid: string, toAdmin: boolean) {
  if (res.fresh && res.user_id) {
    const until = res.pro_until ? new Date(res.pro_until).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' }).replace(' г.', '') : '';
    const per = res.period === 'y' ? 'на год' : 'на месяц';
    const whoOf = async (uid: string) => {
      const { data: t } = await admin.from('tg_users').select('tg_id, username').eq('user_id', uid).maybeSingle();
      const { data: u } = await admin.auth.admin.getUserById(uid);
      return { tg: t?.tg_id as number | undefined, name: t?.username ? '@' + t.username : String(u?.user?.user_metadata?.name ?? u?.user?.email ?? uid).replace(/[<>&]/g, '') };
    };
    const to = await whoOf(res.user_id), from = res.gift_from ? await whoOf(res.gift_from) : null;
    if (from) {
      if (to.tg) await tgSend(to.tg, `🎁 <b>Вам подарили P2Pro PRO!</b>\n\n${from.name} подарил вам PRO ${per} — действует до <b>${until}</b>.\n\nБезлимитная история, контрагенты, Excel, график и уведомления о курсе уже включены.`);
      if (from.tg) await tgSend(from.tg, `🎁 <b>Подарок отправлен!</b>\n\n${to.name} получил P2Pro PRO ${per} — до <b>${until}</b>. Мы сообщили ему в боте. Спасибо!`);
    } else if (to.tg) await tgSend(to.tg, `✅ <b>Оплата прошла!</b>\n\nP2Pro PRO ${per} — действует до <b>${until}</b>. Спасибо!`);
    if (toAdmin) await tgSend(ADMIN_ID, `💎 <b>Оплата криптой ${res.price_rub} ₽</b>${from ? ' · 🎁 подарок' : ''}\nPRO · ${res.period === 'y' ? 'год' : 'месяц'}\n${from ? `${from.name} → ${to.name}` : to.name}\nСчёт: <code>${invoice}</code> · ${paid}`);
  }
}

/* ================= Platega: оплата через СБП и картой (18-platega.sql, 19-card.sql) ================= */
// deno-lint-ignore no-explicit-any
const pl = (path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: any }> => fetch(PL_API + path, { ...init, signal: AbortSignal.timeout(20000),
  headers: { 'content-type': 'application/json', 'X-MerchantId': PL_ID, 'X-Secret': PL_SECRET, ...(init.headers ?? {}) } })
  .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
  .catch((e) => ({ ok: false, status: 0, data: { message: e?.name === 'TimeoutError' ? 'Platega не ответила за 20 секунд' : 'нет связи с Platega' } }));

// Счёт на PRO через СБП (или картой, если card: true). Цена в рублях — персональная из админки или обычная. Подарок другу — как у крипты
async function plInvoice(body: { pl_invoice?: string; access_token?: string; gift?: string; tg?: boolean; card?: boolean; crypto?: boolean; expected_amount?: number }) {
  if (!PL_ID || !PL_SECRET) return json({ error: 'pl_off' }, 503);
  const period = body.pl_invoice === 'y' ? 'y' : 'm';
  const { data: ud, error: ue } = await admin.auth.getUser(typeof body.access_token === 'string' ? body.access_token : '');
  if (ue || !ud?.user) return json({ error: 'auth' }, 401);
  if (ud.user.banned_until && Date.parse(ud.user.banned_until) > Date.now()) return json({ error: 'blocked' }, 403);
  if (await tooMany(ud.user.id)) return json({ error: 'too_many', detail: 'слишком много счетов подряд — подождите 10 минут' }, 429);
  let gift: Gift | null = null;
  if (body.gift) { const g = await giftTarget(body.gift, ud.user.id); if ('error' in g) return json(g, 404); gift = g; }
  const cp = await effectivePrices(ud.user.id, !!gift);
  const price = period === 'y' ? cp.ry : cp.rm;
  if (!expectsPrice(body.expected_amount, price)) return json({ error: 'price_changed', amount: price }, 409);
  const id = 'p2p_' + crypto.randomUUID().replace(/-/g, '');
  const { error: ie } = await admin.from('crypto_invoices').insert({ id, provider: body.crypto ? 'platega_crypto' : body.card ? 'platega_card' : 'platega', user_id: gift?.id ?? ud.user.id, period, price_rub: price, ...(gift ? { gift_from: ud.user.id } : {}) });
  if (ie) { console.error('pl invoice db', ie); return json({ error: 'db', detail: String(ie.message ?? '').slice(0, 200) }, 500); }
  const r = await pl('/transaction/process', { method: 'POST', body: JSON.stringify({
    // Способы Platega: 2 — СБП (QR), 11 — карта, 13 — криптовалюта (человек платит в крипте, сумма счёта — в рублях)
    paymentMethod: body.crypto ? 13 : body.card ? 11 : 2, paymentDetails: { amount: price, currency: 'RUB' },
    description: `${gift ? `Подарок для @${gift.nick}: ` : ''}P2Pro PRO ${period === 'y' ? 'на год' : 'на месяц'}`,
    // Из Telegram после оплаты возвращаем в бота (он покажет, что PRO включён), с сайта — на сайт
    return: body.tg ? 'https://t.me/P2ProAppBot?start=paid' : SITE + (body.crypto ? '?paid=crypto' : body.card ? '?paid=card' : '?paid=sbp'), failedUrl: body.tg ? 'https://t.me/P2ProAppBot' : SITE, payload: id }) });
  const link = r.data?.redirect ?? r.data?.url, tx = r.data?.transactionId;
  if (!r.ok || !link || !tx) {
    console.error('pl invoice', r.status);
    const why = [r.status, r.data?.message ?? r.data?.title ?? r.data?.error].filter(Boolean).join(' · ').slice(0, 200);
    // Крипта не включена в кабинете Platega или Platega не отвечает — приложение покажет понятное сообщение
    return json({ error: body.crypto ? 'crypto_off' : 'pl', detail: why || 'нет ответа' }, 502);
  }
  await admin.from('crypto_invoices').update({ pl_id: String(tx) }).eq('id', id);
  return json({ id, link, amount: price });
}

// Provider response must contain a real positive decimal, not null, bool, NaN or Infinity.
function positiveAmount(v: unknown): number | null {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v))) return null;
  const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null;
}
// Уведомление от Platega. Подлинность: Platega присылает наш ID мерчанта и API-ключ в заголовках.
// Статус всё равно перепроверяем запросом к самой Platega — верим только её ответу
async function plWebhook(req: Request, raw: string) {
  if (!PL_ID || !PL_SECRET) return new Response('off', { status: 503 });
  if (!same(req.headers.get('x-merchantid') ?? '', PL_ID) || !same(req.headers.get('x-secret') ?? '', PL_SECRET)) return new Response('forbidden', { status: 403 });
  let w: { id?: string; status?: string; payload?: string } = {};
  try { w = JSON.parse(raw); } catch (_) { return new Response('bad', { status: 400 }); }
  const tx = String(w.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(tx)) return new Response('ok');
  const { data: inv, error: ie } = await admin.from('crypto_invoices').select('id, price_rub, provider').eq('pl_id', tx).maybeSingle();
  if (ie) return new Response('retry', { status: 500 });
  if (!inv || !['platega','platega_card','platega_crypto'].includes(inv.provider)) return new Response('ok');   // не наш платёж
  const chk = await pl('/transaction/' + tx);
  const live = chk.data?.status as string | undefined;
  if (!chk.ok || !live) { console.error('pl check', chk.status); return new Response('retry', { status: 500 }); }   // Platega пришлёт ещё раз
  if (live === 'CONFIRMED') {
    const amt = positiveAmount(chk.data?.paymentDetails?.amount), cur = typeof chk.data?.paymentDetails?.currency === 'string' ? chk.data.paymentDetails.currency.toUpperCase() : '';
    // Всегда создаём счёт в RUB (в том числе метод 13). Не выдаём PRO при любом неподтверждённом реквизите.
    const expected = positiveAmount(inv.price_rub);
    const correctId = String(chk.data?.id ?? chk.data?.transactionId ?? '').toLowerCase() === tx.toLowerCase();
    const correctPayload = !chk.data?.payload || chk.data.payload === inv.id;
    if (!correctId || !correctPayload || amt === null || expected === null || cur !== 'RUB' || amt < expected) {
      console.error('pl invoice verification failed', inv.id);
      if (await allowRate('payment_alert', inv.id)) await tgSend(ADMIN_ID, `⚠️ <b>Platega: не подтверждены сумма или реквизиты</b>\nСчёт <code>${inv.id}</code>. PRO не выдан автоматически. Проверьте платёж в кабинете.`);
      return new Response('retry', { status: 500 });
    }
    const { data: g, error } = await admin.rpc('crypto_grant_pro', { p_invoice: inv.id, p_amount: String(amt ?? ''), p_currency: String(cur) });
    if (error) { console.error('pl grant', error); return new Response('retry', { status: 500 }); }
    await grantNotify(g as Grant, inv.id, `${amt ?? ''} ${cur}`, false);
  } else if (String(chk.data?.id ?? chk.data?.transactionId ?? '').toLowerCase() !== tx.toLowerCase() || (chk.data?.payload && chk.data.payload !== inv.id)) {
    console.error('pl status verification failed', inv.id); return new Response('retry', { status: 500 });
  } else if (live === 'CHARGEBACKED') {
    const { data: c, error } = await admin.rpc('pay_chargeback', { p_invoice: inv.id });
    if (error) { console.error('pl chargeback', error); return new Response('retry', { status: 500 }); }
    const res = c as { fresh: boolean; user_id?: string; price_rub?: number };
    if (res.fresh) await tgSend(ADMIN_ID, `⚠️ <b>Возврат через банк (чарджбек) ${res.price_rub ?? ''} ₽</b>\nPRO за этот платёж отозван.\nСчёт: <code>${inv.id}</code>`);
  } else if (live === 'CANCELED') await admin.from('crypto_invoices').update({ status: 'canceled' }).eq('id', inv.id).eq('status', 'active');
  return new Response('ok');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!TOKEN || !SB_URL || !SERVICE) return json({ error: 'server' }, 500);
  const raw = await boundedBody(req, 65536);
  if (raw === null) return json({ error: 'too_large' }, 413);
  if (req.headers.get('signature')) return xrWebhook(req, raw);   // уведомление от xRocket об оплате
  if (req.headers.get('x-merchantid')) return plWebhook(req, raw).catch((e) => { console.error('pl webhook', e); return new Response('retry', { status: 500 }); });   // от Platega
  // deno-lint-ignore no-explicit-any
  let body: any = null;
  try { body = JSON.parse(raw); } catch (_) { /* не JSON */ }
  if (typeof body?.gift_find === 'string') return giftFind(body).catch(() => json({ error: 'server' }, 500));
  if (typeof body?.pl_invoice === 'string') {
    return plInvoice(body).catch((e) => { console.error('pl invoice crash', e); return json({ error: 'crash', detail: String(e?.message ?? e).slice(0, 200) }, 500); });
  }
  // Оплата криптой теперь через Platega. Старые версии приложения ещё просят xr_invoice — отправляем их туда же
  if (typeof body?.xr_invoice === 'string') {
    return plInvoice({ ...body, pl_invoice: body.xr_invoice, crypto: true, card: false }).catch((e) => { console.error('crypto invoice crash', e); return json({ error: 'crash', detail: String(e?.message ?? e).slice(0, 200) }, 500); });
  }
  if (typeof body?.web_login === 'string') return webLogin(body.web_login);
  const initData = typeof body?.initData === 'string' ? body.initData.slice(0, 8192) : '';
  const tg = initData ? await checkInit(initData, body?.check || body?.invoice ? MAX_AGE : 3600) : null;
  if (tg === 'old') return json({ error: 'old' }, 401);
  if (!tg) return json({ error: 'bad' }, 401);
  if (!(await allowRate('login', String(tg.id)))) return json({ error: 'too_many' }, 429);
  const blocked = await blockedTg(tg.id).catch(() => null);
  if (blocked === null) return json({ error: 'server' }, 503);   // проверить не вышло — не пускаем
  if (blocked) return json({ error: 'blocked' }, 403);
  if (await subscribed(tg.id) === false) return json({ error: 'sub' }, 403);
  // Мини-апп при каждом открытии спрашивает только «подписан ли», без входа
  if (body?.check) return json({ ok: true });
  // Счёт на оплату PRO звёздами. PRO получит аккаунт, в который вошли в приложении (его токен), а не просто этот Telegram
  if (body?.invoice) {
    const period = body.invoice === 'y' ? 'y' : 'm';
    const { data: ud, error: ue } = await admin.auth.getUser(typeof body.access_token === 'string' ? body.access_token : '');
    if (ue || !ud?.user) return json({ error: 'auth' }, 401);
    if (ud.user.banned_until && Date.parse(ud.user.banned_until) > Date.now()) return json({ error: 'blocked' }, 403);
    // Персональная цена (задаёт владелец в админке бота), иначе обычная
    let gift: Gift | null = null;   // подарок другу: PRO получит он, платит покупатель
    if (body.gift) { const g = await giftTarget(body.gift, ud.user.id); if ('error' in g) return json(g, 404); gift = g; }
    let cp: EffectivePrices;
    try { cp = await effectivePrices(ud.user.id, !!gift); }
    catch (e) { console.error('stars price', e); return json({ error: 'price_unavailable' }, 503); }
    const amount = cp[period];
    if (!expectsPrice(body.expected_amount, amount)) return json({ error: 'price_changed', amount }, 409);
    if (await tooMany(ud.user.id)) return json({ error: 'too_many' }, 429);
    let payload = JSON.stringify({ u: ud.user.id, p: period, ...(gift ? { g: gift.id } : {}) });
    if (cp.campaign) {
      // Цену фиксируем только для новых акционных счетов. Старые payload продолжают работать, как раньше.
      const { data: q, error: qe } = await admin.from('pro_star_quotes').insert({
        payer_id: ud.user.id, gift_to: gift?.id ?? null, period, amount,
      }).select('id').single();
      if (qe || !q?.id) { console.error('star quote', qe); return json({ error: 'price_unavailable' }, 503); }
      payload = JSON.stringify({ q: q.id });
    }
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/createInvoiceLink`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: (gift ? 'Подарок: ' : '') + (period === 'y' ? 'P2Pro PRO на год' : 'P2Pro PRO на месяц'),
        description: (gift ? `PRO получит @${gift.nick}. ` : '') + 'История без ограничений, контрагенты и чёрный список, Excel и карточки без водяного знака',
        payload, currency: 'XTR', prices: [{ label: 'P2Pro PRO', amount }],
      }) }).then((x) => x.json()).catch(() => null);
    if (!r?.ok) { console.error('invoice', r); return json({ error: 'server' }, 500); }
    return json({ link: r.result, amount });
  }
  return signIn(tg);
});
