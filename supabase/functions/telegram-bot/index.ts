// P2Pro — Telegram-бот @P2ProAppBot. Отвечает на /start и сообщения, открывает мини-апп.
// Работает как Edge Function в Supabase: Telegram присылает сюда каждое сообщение боту (webhook).
// Токен бота и секрет webhook хранятся в Supabase → Edge Functions → Secrets, в коде их нет.
// Для владельца (ADMIN_ID) бот — ещё и админ-панель (/admin). Остальным эти команды не отвечают.

import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';
const SECRET = Deno.env.get('TELEGRAM_WEBHOOK_SECRET') ?? '';
const APP = 'https://p2pro.app/';
const SUPPORT = 'https://t.me/MVSR_P2P';
const ADMIN_ID = 6928515440;   // Telegram id владельца. Telegram присылает его сам — подделать нельзя
const SB_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const keyboard = {
  inline_keyboard: [
    [{ text: '🚀 Открыть P2Pro', web_app: { url: APP } }],
    [{ text: '💬 Поддержка', url: SUPPORT }],
  ],
};

const WELCOME = (name: string) =>
  `Привет${name ? ', ' + name : ''}! 👋\n\n` +
  `<b>P2Pro</b> — калькулятор и дневник P2P-сделок.\n\n` +
  `• Чистая прибыль с учётом комиссий биржи и вывода\n` +
  `• Сделка, круг и треугольник\n` +
  `• История, аналитика и график прибыли\n` +
  `• Подбор курса, связки между биржами, контрагенты\n` +
  `• Данные в облаке — на телефоне и компьютере\n\n` +
  `Нажмите «Открыть P2Pro», чтобы начать. Это бесплатно.\n\n` +
  `💱 <b>Курс USDT</b> — карточка с курсом биржи прямо сейчас\n📊 <b>Мой день</b> и 📅 <b>Мой месяц</b> — ваша прибыль без открытия приложения`;

const HELP =
  `Приложение открывается кнопкой <b>«Открыть P2Pro»</b> внизу или под этим сообщением.\n\n` +
  `Вопросы и предложения — в поддержку: @MVSR_P2P`;

const tg = (method: string, body: unknown) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json()).catch(() => null);

async function send(chatId: number, text: string, buttons = true) {
  await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(buttons ? { reply_markup: keyboard } : {}) });
}

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

/* ================= АДМИН-ПАНЕЛЬ ================= */
// /admin → меню: статистика, пользователи (карточка: PRO, блокировка), рассылка, промокоды, канал, поиск.
// Текстовые команды /stats, /user, /give, /revoke, /promo тоже работают. Обычный текст от владельца — поиск пользователя
// (или черновик рассылки/поста, если бот его ждёт). Раз в 10 минут Supabase будит бота (09-cron.sql) — см. tick()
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

const DAY = 864e5, PAGE = 10;
const CHANNEL = '@P2ProChannel';
const BOT_LINK = 'https://t.me/P2ProAppBot?start=channel';   // в канале кнопка мини-аппа не работает — ведём в бота
const date = (v: string | number | null | undefined) => v ? new Date(v).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' }).replace(' г.', '') : '—';
const isTg = (email?: string) => /@telegram\.invalid$/i.test(email ?? '');
type AUser = { id: string; email?: string; created_at: string; last_sign_in_at?: string; banned_until?: string | null; user_metadata?: Record<string, unknown> };
type Pay = { ts: string; amount: number; period?: string; method?: string; days?: number };
type Sub = { user_id: string; pro_since: string | null; pro_until: string | null; auto_renew: boolean; pay_method: string | null; period: string; payments: Pay[]; reminded_for?: string | null } | null;
type Btn = { text: string; callback_data?: string; url?: string; web_app?: { url: string }; icon_custom_emoji_id?: string; style?: 'primary' | 'success' | 'danger' };
type Ent = { type: string; offset: number; length: number; url?: string; custom_emoji_id?: string; language?: string };
type Msg = { message_id: number; chat: { id: number; type: string }; from?: { id: number; first_name?: string; username?: string }; text?: string; entities?: Ent[] };
const kb = (rows: Btn[][]) => ({ inline_keyboard: rows });
const isPro = (s: Sub) => !!s?.pro_until && Date.parse(s.pro_until) > Date.now();
const isBanned = (u: AUser) => !!u.banned_until && Date.parse(u.banned_until) > Date.now();
const FREE_METHODS = ['gift', 'promo', 'trial'];
const STARS: Record<string, number> = { m: 350, y: 2650 };   // цены PRO в звёздах. Такие же — в telegram-auth и в приложении
const RUB: Record<string, number> = { m: 490, y: 3990 };     // цены PRO в рублях (оплата криптой на сайте). Такие же — в telegram-auth и в приложении
type Price = { m: number; y: number; rm: number; ry: number; custom: boolean };
// Цена для конкретного человека: персональная (11-prices.sql и 15-xrocket.sql, задаётся в карточке) или обычная
async function priceOf(userId: string): Promise<Price> {
  let { data, error } = await admin.from('custom_prices').select('m, y, rm, ry').eq('user_id', userId).maybeSingle();
  if (error) ({ data, error } = await admin.from('custom_prices').select('m, y').eq('user_id', userId).maybeSingle());   // 15-xrocket.sql ещё не запущен
  const d = !error && data ? data as { m: number; y: number; rm?: number | null; ry?: number | null } : null;
  return { m: d?.m ?? STARS.m, y: d?.y ?? STARS.y, rm: d?.rm || RUB.m, ry: d?.ry || RUB.y, custom: !!d };
}
const priceLine = (p: Price) => `${p.m} ⭐ / ${p.y} ⭐ · ${p.rm.toLocaleString('ru-RU')} ₽ / ${p.ry.toLocaleString('ru-RU')} ₽`;
const pct = (v: number, base: number) => Math.round((1 - v / base) * 100);
const openBtn = (text = '🚀 Открыть P2Pro') => kb([[{ text, web_app: { url: APP } }]]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Долгую работу (рассылку) доделываем после ответа Telegram, иначе он решит, что бот завис, и пришлёт запрос снова
const background = (p: Promise<unknown>) => {
  const er = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  const safe = p.catch((e) => console.error('background', e));
  return er?.waitUntil ? er.waitUntil(safe) : safe;
};

// Память бота в таблице bot_state (08-admin.sql)
async function stGet<T>(key: string, def: T): Promise<T> {
  const { data } = await admin.from('bot_state').select('value').eq('key', key).maybeSingle();
  return (data?.value as T) ?? def;
}
async function stSet(key: string, value: unknown) {
  await admin.from('bot_state').upsert({ key, value, updated_at: new Date().toISOString() });
}
async function stTake<T>(key: string): Promise<T | null> {   // забрать и удалить одним запросом: двойное нажатие не отправит дважды
  const { data } = await admin.from('bot_state').delete().eq('key', key).select('value');
  return (data?.[0]?.value as T) ?? null;
}

const adminBtn = (text: string, callback_data: string, style?: Btn['style']): Btn => ({ text, callback_data, ...(style ? { style } : {}) });
const MENU = () => kb([
  [adminBtn('🏷 Акции PRO', 'ca', 'primary')],
  [adminBtn('🎁 Реферальная программа','rf')],
  [adminBtn('👥 Пользователи', 'am:users'), adminBtn('📊 Статистика', 'pa:stats')],
  [adminBtn('🎟 Промокоды', 'pl'), adminBtn('📣 Продвижение', 'am:marketing')],
  [adminBtn('💳 Оплаты', 'pa:pays:all:0'), adminBtn('🤝 Партнёры', 'pa:partners:0')],
  [adminBtn('🛡 Безопасность', 'am:security'), adminBtn('⚙️ Настройки', 'am:settings')],
  [adminBtn('📖 Справочник команд', 'am:help')],
]);
const toMenu = (extra: Btn[] = []) => kb([[...extra, { text: '‹ Меню', callback_data: 'm' }]]);
const ADMIN_HELP = '<b>P2Pro · Управление</b>\n\nВыберите раздел. Акции меняют общие цены PRO, а промокоды и карточки пользователей — персональные условия.\n\n🔎 Для поиска просто пришлите ник, e-mail или Telegram ID.';
function adminSection(k: string) {
  const sub = (text: string, rows: Btn[][]) => ({ text, markup: kb([...rows,[adminBtn('‹ Главное меню','m')]]) });
  if (k === 'users') return sub('<b>👥 Пользователи</b>\n\nНайдите аккаунт, чтобы просмотреть подписку, выдать дни PRO, изменить персональную цену или заблокировать доступ.',[
    [adminBtn('🔍 Найти пользователя','fs','primary')],[adminBtn('📋 Все пользователи','l:0'),adminBtn('🔎 Фильтры','pa:users:all:0')],[adminBtn('⬇️ Выгрузить CSV','pa:export')],[adminBtn('👋 Вернуть ушедших','wb:op')]
  ]);
  if (k === 'marketing') return sub('<b>📣 Продвижение</b>\n\nРассылки, публикации в канале и запланированные сообщения. Перед отправкой бот покажет подтверждение.',[
    [adminBtn('📣 Рассылка','bc','primary')],[adminBtn('📢 Канал','ch'),adminBtn('💱 Курс в канал','rc')],[adminBtn('⏰ Запланировано','sl'),adminBtn('👋 Вернуть ушедших','wb:op')]
  ]);
  if (k === 'security') return sub('<b>🛡 Безопасность</b>\n\nМодерация жалоб, чёрный список и проверка работоспособности сервиса.',[
    [adminBtn('🛡 Чёрный список','bl:m','primary')],[adminBtn('🩺 Сторож','hw')]
  ]);
  if (k === 'settings') return sub('<b>⚙️ Настройки</b>\n\nНастройка приветствия, кнопок, автоматики и отчётов. Для ежедневной работы веб-админка не нужна.',[
    [adminBtn('✏️ Приветствие и кнопки','wl')],[adminBtn('📚 Полезное','pa:useful'),adminBtn('🌅 Утренний отчёт','rp')],[adminBtn('🖥 Веб-админка','wa')]
  ]);
  return sub('<b>📖 Справочник команд</b>\n\n<b>Управление</b>\n/admin — главное меню\n/campaign — общая распродажа\n/stats — показатели проекта\n/health — проверка сервисов\n\n<b>Пользователи и доступ</b>\n<code>/user @ник</code> — карточка\n<code>/give @ник 30</code> — выдать PRO на 30 дней\n<code>/revoke @ник</code> — отключить PRO\n\n<b>Цены и промокоды</b>\n<code>/promo START30 30 100 14</code> — 30 дней PRO, 100 активаций, 14 дней срока\n<code>/promo NEWYEAR 30%</code> — скидка на следующую покупку\n<code>/pricerub @ник 299 2990</code> — персональные цены в рублях\n<code>/price @ник 250 1900</code> — цены в Stars\n\n<b>Дополнительно</b>\n/refund НОМЕР_ПЛАТЕЖА — возврат Stars\n/basepost — пост о базе\n/month — мои итоги\n/payfail — пример сообщения при неоплате\n/cancel — отменить ожидаемый ввод или черновик.',[
    [adminBtn('🏷 Акции PRO','ca','primary')],[adminBtn('🔍 Найти пользователя','fs')]
  ]);
}

// Все аккаунты (Supabase отдаёт страницами по 1000), новые сверху
async function allUsers(): Promise<AUser[]> {
  const out: AUser[] = [];
  for (let page = 1; page < 100; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    out.push(...(data.users as AUser[]));
    if (data.users.length < 1000) break;
  }
  return out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

async function userById(id: string): Promise<AUser | null> {
  const { data } = await admin.auth.admin.getUserById(id);
  return (data?.user as AUser) ?? null;
}

// Ищем по @нику Telegram, Telegram id или почте
async function findUser(q: string): Promise<AUser | null> {
  q = q.trim().replace(/^https?:\/\/t\.me\//i, '');
  if (/^\d{4,15}$/.test(q)) {
    const { data } = await admin.from('tg_users').select('user_id').eq('tg_id', Number(q)).maybeSingle();
    return data ? userById(data.user_id) : null;
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(q)) return (await allUsers()).find((u) => u.email?.toLowerCase() === q.toLowerCase()) ?? null;
  const nick = q.replace(/^@/, '');
  if (!/^\w{3,32}$/.test(nick)) return null;
  // Ник берём из tg_users — его пишет только сервер при входе. Данные профиля пользователь может подменить
  const { data: rows, error } = await admin.from('tg_users').select('user_id, username').ilike('username', nick.replace(/_/g, '\\_'));
  if (!error && rows?.length === 1) return userById(rows[0].user_id);
  if (!error && rows && rows.length > 1) return null;
  // Кто входил до обновления — ника в таблице ещё нет: ищем в профиле, но только среди Telegram-аккаунтов и только при единственном совпадении
  const hits = (await allUsers()).filter((u) => isTg(u.email) && String(u.user_metadata?.tg_username ?? '').toLowerCase() === nick.toLowerCase());
  return hits.length === 1 ? hits[0] : null;
}

const nameOf = (u: AUser) => String(u.user_metadata?.name ?? '').slice(0, 40) || 'без имени';
const contactOf = (u: AUser) => isTg(u.email) ? (u.user_metadata?.tg_username ? '@' + u.user_metadata.tg_username : 'Telegram без ника') : (u.email ?? '');
const who = (u: AUser) => `<b>${esc(nameOf(u))}</b> · ${esc(contactOf(u))}`;

async function tgIdOf(userId: string): Promise<number | null> {
  const { data } = await admin.from('tg_users').select('tg_id').eq('user_id', userId).maybeSingle();
  return data?.tg_id ?? null;
}
async function tgNick(userId: string): Promise<string> {
  const { data, error } = await admin.from('tg_users').select('username').eq('user_id', userId).maybeSingle();
  return error ? '' : data?.username ?? '';
}
async function subOf(userId: string): Promise<Sub> {
  const { data } = await admin.from('subscriptions').select('*').eq('user_id', userId).maybeSingle();
  return data as Sub;
}
async function allSubs(): Promise<NonNullable<Sub>[]> {
  return await rowsAll<NonNullable<Sub>>('subscriptions', 'user_id, pro_until, auto_renew, pay_method, payments', 'user_id');
}
const mskDay = (t: number) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
// Оплата в рублях (карта, СБП). Звёзды считаем отдельно, подарки и промокоды — не деньги
const realPay = (p: Pay) => +p.amount > 0 && !FREE_METHODS.includes(p.method ?? '') && p.method !== 'stars';
const cryptoPay = (p: Pay) => p.method === 'crypto' && +p.amount > 0;
const starPay = (p: Pay) => p.method === 'stars' && +p.amount > 0;

/* ---------- Статистика ---------- */
async function statsText() {
  const users = await allUsers(), subs = await allSubs(), now = Date.now();
  const tgN = users.filter((u) => isTg(u.email)).length, banned = users.filter(isBanned).length;
  const since = (d: number) => users.filter((u) => now - Date.parse(u.created_at) < d * DAY).length;
  const active = users.filter((u) => u.last_sign_in_at && now - Date.parse(u.last_sign_in_at) < 7 * DAY).length;
  const pro = subs.filter(isPro), gifts = pro.filter((s) => FREE_METHODS.includes(s.pay_method ?? '')).length;
  // Выручка за текущий месяц по Москве
  const month = mskDay(now).slice(0, 7);
  let rev = 0, pays = 0, stars = 0, starN = 0, cr = 0, crN = 0;
  for (const s of subs) for (const p of s.payments ?? []) {
    if (!mskDay(Date.parse(p.ts)).startsWith(month)) continue;
    if (realPay(p)) { rev += +p.amount; pays++; }
    if (cryptoPay(p)) { cr += +p.amount; crN++; }
    if (p.method === 'stars') { stars += +p.amount; if (+p.amount > 0) starN++; }   // возвраты записаны с минусом
  }
  const { count: trades } = await admin.from('trades').select('id', { count: 'exact', head: true }).eq('deleted', false);
  // График новых пользователей за 14 дней
  const days: [string, number][] = [];
  for (let i = 13; i >= 0; i--) days.push([mskDay(now - i * DAY), 0]);
  for (const u of users) { const d = days.find((x) => x[0] === mskDay(Date.parse(u.created_at))); if (d) d[1]++; }
  const max = Math.max(1, ...days.map((d) => d[1]));
  const chart = days.map(([d, n]) => `${d.slice(8, 10)}.${d.slice(5, 7)} ${'█'.repeat(Math.round(n / max * 12)) || '·'} ${n}`).join('\n');
  return `<b>📊 Статистика P2Pro</b>\n\n` +
    `👥 Пользователей: <b>${users.length}</b>\n   через Telegram: ${tgN} · по почте: ${users.length - tgN}${banned ? ` · заблокировано: ${banned}` : ''}\n` +
    `🆕 Новых за сутки: ${since(1)} · за неделю: ${since(7)} · за месяц: ${since(30)}\n` +
    `🔑 Входили за неделю: ${active}\n\n` +
    `⭐ PRO сейчас: <b>${pro.length}</b> (подарки, промокоды, пробный: ${gifts})\n` +
    `💰 Выручка за месяц: <b>${rev.toLocaleString('ru-RU')} ₽</b> · оплат: ${pays}${crN ? `\n   из них криптой: ${cr.toLocaleString('ru-RU')} ₽ · оплат: ${crN}` : ''}\n⭐ Звёздами за месяц: <b>${stars.toLocaleString('ru-RU')} ⭐</b> · оплат: ${starN}\n📒 Сделок в базе: ${trades ?? 0}\n\n` +
    `<b>Новые пользователи за 14 дней</b>\n<pre>${chart}</pre>`;
}

/* ---------- Пользователи ---------- */
async function listView(page: number) {
  const users = await allUsers(), pages = Math.max(1, Math.ceil(users.length / PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const pro = new Set((await allSubs()).filter(isPro).map((x) => x.user_id));
  const tgs = await rowsAll<TgRow>('tg_users', 'user_id, tg_id, username', 'tg_id');
  const nicks = new Map(tgs.filter((x) => x.username).map((x) => [x.user_id, x.username as string]));
  const view = (u: AUser) => nicks.has(u.id) ? { ...u, user_metadata: { ...u.user_metadata, tg_username: nicks.get(u.id) } } : u;
  const rows: Btn[][] = users.slice(page * PAGE, page * PAGE + PAGE)
    .map(view).map((u) => [{ text: `${isBanned(u) ? '🚫 ' : pro.has(u.id) ? '⭐ ' : ''}${nameOf(u)} | ${contactOf(u)}`.slice(0, 60), callback_data: `u:${u.id}:${page}` }]);
  rows.push([{ text: '‹‹', callback_data: `l:${page - 1}` }, { text: `${page + 1}/${pages}`, callback_data: 'nop' }, { text: '››', callback_data: `l:${page + 1}` }]);
  rows.push([{ text: '🔍 Поиск', callback_data: 'fs' }, { text: '‹ Меню', callback_data: 'm' }]);
  return { text: `<b>👥 Пользователи</b> · всего ${users.length}\n\nНажмите на пользователя, чтобы открыть карточку. ⭐ — есть PRO, 🚫 — заблокирован.`, markup: kb(rows) };
}

async function cardView(u: AUser, back = 0) {   // back — страница списка, куда вернуться
  const s = await subOf(u.id), tgId = await tgIdOf(u.id), nick = await tgNick(u.id), price = await priceOf(u.id);
  if (nick) u = { ...u, user_metadata: { ...u.user_metadata, tg_username: nick } };   // проверенный ник вместо того, что в профиле
  const { count: trades } = await admin.from('trades').select('id', { count: 'exact', head: true }).eq('user_id', u.id).eq('deleted', false);
  // Подробности: когда последний раз что-то записывал, последние оплаты и подарки, промокоды, итоги дня
  const { data: last } = await admin.from('trades').select('updated_at').eq('user_id', u.id).order('updated_at', { ascending: false }).limit(1);
  const { data: promos } = await admin.from('promo_uses').select('code, used_at').eq('user_id', u.id);
  const { data: tgRow } = await admin.from('tg_users').select('daily_off').eq('user_id', u.id).maybeSingle();
  const PAY_NAME: Record<string, string> = { stars: 'звёзды', gift: 'подарок', promo: 'промокод', trial: 'пробный', card: 'карта', sbp: 'СБП', usdt: 'USDT', crypto: 'крипта' };
  const pays = (s?.payments ?? []).slice(0, 5).map((p) => `• ${date(p.ts)} · ${p.method === 'stars' ? `${p.amount} ⭐` : +p.amount ? `${(+p.amount).toLocaleString('ru-RU')} ₽` : `${p.days ?? ''} дн.`} · ${PAY_NAME[p.method ?? ''] ?? esc(p.method ?? '')}${(p as { paid?: string }).paid ? ` (${esc((p as { paid?: string }).paid!)})` : ''}${(p as { refund?: boolean }).refund ? ' (возврат)' : ''}`);
  const how = s?.pay_method === 'gift' ? ' (подарок)' : s?.pay_method === 'promo' ? ' (промокод)' : s?.pay_method === 'trial' ? ' (пробный)' : s?.pay_method === 'stars' ? ' (звёзды)' : s?.pay_method === 'crypto' ? ' (крипта)' : s?.auto_renew ? ' · автопродление' : '';
  const text = `<b>👤 Пользователь</b>\n\n${who(u)}\n` + (tgId ? `Telegram id: <code>${tgId}</code>\n` : '') +
    `Регистрация: ${date(u.created_at)}\nПоследний вход: ${date(u.last_sign_in_at)}\nСделок: ${trades ?? 0}${last?.[0] ? ` · последняя запись ${date(last[0].updated_at)}` : ''}\n` +
    (tgRow ? `Итоги дня: ${tgRow.daily_off ? 'отключены' : 'приходят'}\n` : '') + '\n' +
    (isPro(s) ? `⭐ PRO до <b>${date(s!.pro_until)}</b>${how}` : 'Тариф: Free') +
    `\n💲 Цена (месяц / год): ${priceLine(price)}${price.custom ? ' <b>(персональная)</b>' : ' (обычная)'}` +
    (pays.length ? `\n\n💳 <b>Оплаты и подарки</b>\n${pays.join('\n')}` : '') +
    (promos?.length ? `\n🎟 Промокоды: ${promos.map((p: { code: string }) => esc(p.code)).join(', ')}` : '') +
    (isBanned(u) ? '\n\n🚫 <b>Аккаунт заблокирован</b>' : '');
  const id = u.id;
  const rows: Btn[][] = [
    [{ text: '🎁 +7 дн', callback_data: `g:${id}:7:${back}` }, { text: '🎁 +30 дн', callback_data: `g:${id}:30:${back}` }],
    [{ text: '🎁 +90 дн', callback_data: `g:${id}:90:${back}` }, { text: '🎁 +365 дн', callback_data: `g:${id}:365:${back}` }],
  ];
  rows.push([{ text: '💲 Изменить цену', callback_data: `pr:${id}:${back}` }]);
  rows.push([adminBtn('📊 Активность и сделки','pa:user:'+id),adminBtn('💬 Сообщение','pa:umsg:'+id)]);
  rows.push([adminBtn('💳 Все оплаты','pa:upays:'+id+':0'),adminBtn('🎁 Другой срок','pa:ugive:'+id)]);
  if (isPro(s)) rows.push([{ text: '⛔ Забрать PRO', callback_data: `r:${id}:${back}` }]);
  rows.push([isBanned(u) ? { text: '✅ Разблокировать', callback_data: `ub:${id}:${back}` } : { text: '🚫 Заблокировать', callback_data: `b:${id}:${back}` }]);
  rows.push([{ text: '‹ К списку', callback_data: `l:${back}` }, { text: '‹ Меню', callback_data: 'm' }]);
  return { text, markup: kb(rows) };
}

// Выдать PRO: дни прибавляются к текущему сроку. Одним действием на сервере (admin_gift_pro): двойное нажатие не потеряет дни
async function giveDays(u: AUser, days: number) {
  const { data, error } = await admin.rpc('admin_gift_pro', { p_user: u.id, p_days: days });
  if (error) throw error;
  const until = (data as { pro_until: string }).pro_until;
  const notified = await notify(u.id, `🎁 <b>Вам подарен P2Pro PRO</b> на ${days} дн.\n\nPRO действует до <b>${date(until)}</b>: история без ограничений, контрагенты, Excel и карточки без водяного знака.`, openBtn());
  return { until, notified };
}

async function revokePro(u: AUser) {
  const s = await subOf(u.id);
  if (!isPro(s)) return { was: false, notified: false };
  const { error } = await admin.from('subscriptions').update({ pro_until: new Date().toISOString(), auto_renew: false }).eq('user_id', u.id);
  if (error) throw error;
  const notified = await notify(u.id, `ℹ️ <b>Подписка P2Pro PRO отключена.</b>\n\nВаши сделки и данные сохранены, приложение работает на тарифе Free. Если это ошибка или есть вопросы — напишите в поддержку.`,
    kb([[{ text: '💬 Поддержка', url: SUPPORT }]]));
  return { was: true, notified };
}

// Блокировка: Supabase перестаёт пускать в аккаунт (вход и продление сессии), приложение показывает экран «Аккаунт заблокирован»
async function setBan(u: AUser, on: boolean) {
  if (on && await tgIdOf(u.id) === ADMIN_ID) throw new Error('Свой аккаунт заблокировать нельзя');
  const { error } = await admin.auth.admin.updateUserById(u.id, { ban_duration: on ? '876000h' : 'none' });
  if (error) throw error;
  return on
    ? notify(u.id, `🚫 <b>Ваш аккаунт P2Pro заблокирован.</b>\n\nЧтобы узнать причину и разблокировать аккаунт, напишите в поддержку.`, kb([[{ text: '💬 Поддержка', url: SUPPORT }]]))
    : notify(u.id, `✅ <b>Ваш аккаунт P2Pro разблокирован.</b>\n\nМожно снова пользоваться приложением.`, openBtn());
}

// Сообщение пользователю. Дойдёт, только если он хоть раз запускал бота
async function notify(userId: string, text: string, markup: unknown) {
  const tgId = await tgIdOf(userId);
  if (!tgId) return false;
  const r = await tg('sendMessage', { chat_id: tgId, text, parse_mode: 'HTML', reply_markup: markup });
  return !!r?.ok;
}
const noteOf = (u: AUser, ok: boolean) => ok ? '\n📨 Пользователю отправлено уведомление.' : isTg(u.email) ? '\n⚠️ Уведомление не дошло: пользователь не запускал бота.' : '\n⚠️ Уведомление не отправлено: аккаунт по почте, без Telegram.';
const NOT_FOUND = 'Не нашёл пользователя. Ник ищется у тех, кто входил в P2Pro через Telegram; остальных ищите по почте.';

/* ---------- Рассылка ---------- */
type Aud = 'all' | 'pro' | 'exp' | 'free';
const AUD: Record<Aud, string> = { all: 'всем', pro: 'с PRO', exp: 'у кого PRO кончается за 7 дней', free: 'без PRO' };
async function recipients(aud: Aud): Promise<number[]> {
  const tgs = await rowsAll<TgRow>('tg_users', 'tg_id, user_id', 'tg_id');
  const subs = new Map((await allSubs()).map((s) => [s.user_id, s]));
  const banned = new Set((await allUsers()).filter(isBanned).map((u) => u.id));
  const now = Date.now();
  return (tgs ?? []).filter((t: { user_id: string }) => {
    if (banned.has(t.user_id)) return false;
    const s = subs.get(t.user_id) ?? null, pro = isPro(s);
    return aud === 'all' || (aud === 'pro' && pro) || (aud === 'free' && !pro) || (aud === 'exp' && pro && Date.parse(s!.pro_until!) - now <= 7 * DAY);
  }).map((t: { tg_id: number }) => t.tg_id);
}
async function bcMenu() {
  const n = await Promise.all((['all', 'pro', 'exp', 'free'] as Aud[]).map((a) => recipients(a).then((r) => r.length)));
  return { text: `<b>📣 Рассылка</b>\n\nКому отправить? Получат только те, кто входил через Telegram и не заблокирован.`, markup: kb([
    [{ text: `👥 Всем (${n[0]})`, callback_data: 'ba:all' }, { text: `⭐ С PRO (${n[1]})`, callback_data: 'ba:pro' }],
    [{ text: `⏳ PRO ≤ 7 дн (${n[2]})`, callback_data: 'ba:exp' }, { text: `🆓 Без PRO (${n[3]})`, callback_data: 'ba:free' }],
    [{ text: '‹ Меню', callback_data: 'm' }]]) };
}
async function broadcast(fromChat: number, msgId: number, aud: Aud) {
  const ids = await recipients(aud);
  const markup = aud === 'exp' || aud === 'free' ? openBtn('⭐ Продлить PRO') : openBtn();
  let ok = 0;
  const one = async (id: number) => {
    let r = await tg('copyMessage', { chat_id: id, from_chat_id: fromChat, message_id: msgId, reply_markup: markup });
    if (r?.error_code === 429) { await sleep((r.parameters?.retry_after ?? 3) * 1000); r = await tg('copyMessage', { chat_id: id, from_chat_id: fromChat, message_id: msgId, reply_markup: markup }); }
    if (r?.ok) ok++;
  };
  // Пачками по 25 раз в секунду: Telegram пускает ~30 сообщений в секунду, а функция живёт ограниченное время
  for (let i = 0; i < ids.length; i += 25) {
    await Promise.all(ids.slice(i, i + 25).map(one));
    if (i + 25 < ids.length) await sleep(1000);
  }
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `📣 <b>Рассылка ${AUD[aud]} завершена</b>\nДоставлено: ${ok} из ${ids.length}${ids.length - ok ? `\nНе доставлено ${ids.length - ok} — эти люди остановили бота.` : ''}` });
}

/* ---------- Канал ---------- */
const TIPS = [
  'Считайте прибыль <b>после всех комиссий</b>: биржи, вывода и банка. Спред 2% легко превращается в 0,5% чистыми.',
  'Ведите список контрагентов. Отметка «надёжный» или «чёрный список» экономит время и нервы на следующих сделках.',
  'Перед сделкой посчитайте <b>курс безубытка</b> — ниже него продавать нельзя, иначе круг уйдёт в минус.',
  'Связки между биржами дают больший спред, но учитывайте комиссию сети при переводе USDT. TRC20 обычно дешевле.',
  'Ставьте цель на день. Когда видишь прогресс, проще остановиться вовремя и не лезть в рискованные сделки.',
  'Не принимайте деньги от третьих лиц: оплата должна приходить с карты на имя покупателя в ордере.',
  'Раз в неделю смотрите аналитику: какая биржа и какой банк приносят больше прибыли — туда и смещайте объём.',
  'Мейкер или тейкер? Мейкер выставляет объявление и ждёт, тейкер берёт готовое. У мейкера спред выше, но и ожидание дольше.',
  'Сохраняйте чеки и историю сделок: при вопросах от банка по 115-ФЗ проще подтвердить происхождение денег.',
  'Делитесь результатами карточкой сделки — в PRO она без водяного знака и с процентами вместо сумм, если нужно.',
];
async function postTip(force = false) {
  const ap = await stGet('autopost', { on: false, idx: 0, last: 0 });
  if (!force && !ap.on) return false;
  const tip = TIPS[ap.idx % TIPS.length];
  const r = await tg('sendMessage', { chat_id: CHANNEL, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `💡 <b>Совет P2P</b>\n\n${tip}\n\n🧮 Считайте сделки в P2Pro — бесплатно.`, reply_markup: kb([[{ text: '🚀 Открыть P2Pro', url: BOT_LINK }]]) });
  if (r?.ok) await stSet('autopost', { ...ap, idx: ap.idx + 1, last: Date.now() });
  return !!r?.ok;
}
async function chMenu() {
  const ap = await stGet('autopost', { on: false, idx: 0, last: 0 });
  return { text: `<b>📢 Канал ${CHANNEL}</b>\n\nАвтопосты: <b>${ap.on ? 'включены' : 'выключены'}</b> — раз в неделю бот публикует совет по P2P с кнопкой P2Pro.` +
    (ap.last ? `\nПоследний автопост: ${date(ap.last)}` : '') + `\n\nЧтобы бот мог публиковать, у него в канале должно быть право «Публикация сообщений».`, markup: kb([
    [{ text: ap.on ? '⏸ Выключить автопосты' : '▶️ Включить автопосты', callback_data: 'ap' }],
    [{ text: '✍️ Написать пост', callback_data: 'cp' }, { text: '💡 Совет сейчас', callback_data: 'tip' }],
    [{ text: '‹ Меню', callback_data: 'm' }]]) };
}

/* ---------- Промокоды ---------- */
type Promo = { code: string; days: number; pct?: number; partner?: string | null; max_uses: number | null; uses: number; expires_at: string | null; active: boolean };
// Что даёт код: дни PRO, скидку (26-promo-discount.sql) или и то и другое
const promoWhat = (p: Promo) => [p.days ? `${p.days} дн. PRO` : '', p.pct ? `скидка ${p.pct}% на первую оплату` : ''].filter(Boolean).join(' + ') +
  (p.partner ? ` · только для пришедших по ссылке партнёра ${p.partner}` : '');
const promoLine = (p: Promo) => `${p.active ? '✅' : '⏸'} ${p.code} · ${[p.days ? p.days + ' дн' : '', p.pct ? '−' + p.pct + '%' : ''].filter(Boolean).join(' ')} · ${p.uses}${p.max_uses ? '/' + p.max_uses : ''}`;
async function promoList() {
  const { data } = await admin.from('promo_codes').select('*').order('created_at', { ascending: false }).limit(20);
  const list = (data ?? []) as Promo[];
  const rows: Btn[][] = list.map((p) => [{ text: promoLine(p), callback_data: `pc:${p.code}` }]);
  rows.push([adminBtn('➕ Создать промокод','pa:promonew','primary')],[{ text: '‹ Меню', callback_data: 'm' }]);
  return { text: `<b>🎟 Промокоды</b>${list.length ? '' : '\n\nПока нет ни одного.'}\n\nСоздать: <code>/promo КОД ДНИ ЛИМИТ СРОК</code>\nНапример <code>/promo START30 30 100 14</code> — 30 дней PRO, 100 активаций, действует 14 дней. Лимит и срок можно не писать.\nСкидка вместо дней: <code>/promo PARTNER 15%</code> — минус 15% на первую оплату PRO. И то и другое: <code>/promo PARTNER 7+15%</code>.\nТолько для тех, кто пришёл по ссылке партнёра: допишите <code>p:код_партнёра</code>, например <code>/promo CRYPSIDEX 15% p:crypsidex</code>.\n\nПользователь вводит код в приложении: Профиль → «Есть промокод?»`, markup: kb(rows) };
}
async function promoCard(code: string) {
  const { data: p } = await admin.from('promo_codes').select('*').eq('code', code).maybeSingle() as { data: Promo | null };
  if (!p) return promoList();
  return { text: `<b>🎟 ${p.code}</b>\n\n${promoWhat(p)}\nАктиваций: ${p.uses}${p.max_uses ? ' из ' + p.max_uses : ' (без лимита)'}\n` +
    `Действует: ${p.expires_at ? 'до ' + date(p.expires_at) : 'бессрочно'}\nСтатус: ${p.active ? '✅ активен' : '⏸ выключен'}`, markup: kb([
    [{ text: p.active ? '⏸ Выключить' : '▶️ Включить', callback_data: `pt:${p.code}` }, { text: '🗑 Удалить', callback_data: `pd:${p.code}` }],
    [adminBtn('👥 Активации','pa:promouses:'+p.code+':0')],
    [{ text: '‹ Промокоды', callback_data: 'pl' }, { text: '‹ Меню', callback_data: 'm' }]]) };
}
async function promoCreate(args: string[]) {
  // ДНИ: «30» — дни PRO, «15%» — скидка на первую оплату (27-promo-once.sql), «7+15%» — и то и другое
  // p:код — код только для тех, кто пришёл по ссылке этого партнёра (28-promo-partner.sql)
  const pArg = args.find((x) => /^p:/i.test(x)), partner = pArg ? pArg.slice(2).toLowerCase() : null;
  args = args.filter((x) => x !== pArg);
  if (partner !== null) {
    const { data: pr } = PCODE.test(partner) ? await admin.from('partners').select('code').eq('code', partner).maybeSingle() : { data: null };
    if (!pr) return `Партнёра с кодом «${esc(partner)}» нет. Код партнёра — из его ссылки: …?start=p_<b>код</b>`;
  }
  const [raw = '', d = '', lim = '', exp = ''] = args, code = raw.toUpperCase(), max = lim ? Number(lim) : null, ttl = exp ? Number(exp) : null;
  const dv = d.replace(/\s/g, ''), m = dv.match(/^(\d+)$/) ?? dv.match(/^()(\d+)%$/) ?? dv.match(/^(\d+)\+(\d+)%$/), days = Number(m?.[1] || 0), pct = Number(m?.[2] || 0);
  if (!/^[A-Z0-9_-]{3,32}$/.test(code) || !m || days > 3650 || pct > 90 || (!days && !pct) || (max !== null && (!Number.isInteger(max) || max < 1)) || (ttl !== null && (!Number.isInteger(ttl) || ttl < 1)))
    return 'Напишите так: <code>/promo КОД ДНИ ЛИМИТ СРОК</code>\nКОД — латиница и цифры, 3–32 знака. ДНИ — от 1 до 3650, или скидка: <code>15%</code> (до 90%), или <code>7+15%</code>. ЛИМИТ и СРОК (в днях) — по желанию.';
  const { error } = await admin.from('promo_codes').insert({ code, days, ...(pct ? { pct } : {}), ...(partner ? { partner } : {}), max_uses: max, expires_at: ttl ? new Date(Date.now() + ttl * DAY).toISOString() : null });
  if (error) return error.code === '23505' ? `Код ${code} уже есть.` : 'Ошибка: ' + esc(error.message);
  return `✅ Промокод <code>${code}</code> создан: ${promoWhat({ days, pct, partner } as Promo)}${max ? `, ${max} активаций` : ''}${ttl ? `, действует до ${date(Date.now() + ttl * DAY)}` : ''}.`;
}

/* ---------- Оплата звёздами ---------- */
type StarQuote = { payer_id: string; gift_to: string | null; period: 'm' | 'y'; amount: number; expires_at: string };
async function starQuote(id: unknown): Promise<StarQuote | null> {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const { data, error } = await admin.from('pro_star_quotes').select('payer_id,gift_to,period,amount,expires_at').eq('id', id).maybeSingle();
  if (error) throw error;
  return data as StarQuote | null;
}
// Счёт создаёт функция telegram-auth (по запросу мини-аппа). Telegram перед списанием спрашивает нас — проверяем счёт
async function preCheckout(q: { id: string; currency: string; total_amount: number; invoice_payload: string }) {
  let ok = false, why = 'Счёт устарел — откройте оплату в P2Pro заново';
  try {
    const p = JSON.parse(q.invoice_payload);
    if (p?.q) {
      const row = await starQuote(p.q);
      const u = row ? await userById(row.payer_id) : null;
      const g = row?.gift_to ? await userById(row.gift_to) : null;
      if (row && u && q.currency === 'XTR' && row.amount === q.total_amount && Date.parse(row.expires_at) > Date.now() && (!row.gift_to || g)) {
        ok = !isBanned(u) && (!g || !isBanned(g));
        if (!ok) why = 'Аккаунт заблокирован — напишите в поддержку';
      }
    } else {
      const u = p?.u ? await userById(String(p.u)) : null;
      const price = u ? await priceOf(u.id) : null;
      const g = p?.g ? await userById(String(p.g)) : null;
      // Старый счёт: проверяем по прежним правилам, независимо от общей акции.
      if (q.currency === 'XTR' && u && (p?.p === 'm' || p?.p === 'y') && (price![p.p as 'm' | 'y'] === q.total_amount || (p?.g && STARS[p.p] === q.total_amount)) && (!p?.g || g)) { ok = !isBanned(u); if (!ok) why = 'Аккаунт заблокирован — напишите в поддержку'; }
    }
  } catch (_) { /* битый payload */ }
  await tg('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: why });
}
// Оплата прошла: выдаём PRO (один платёж — одна выдача) и сообщаем покупателю и владельцу
async function paid(msg: Msg & { successful_payment: { currency: string; total_amount: number; invoice_payload: string; telegram_payment_charge_id: string } }) {
  const sp = msg.successful_payment;
  let p: { u?: string; p?: string; g?: string; q?: string } = {};
  try { p = JSON.parse(sp.invoice_payload); } catch (_) { /* не наш счёт */ }
  if (p.q) {
    // Уже принятая оплата обязана выдать ранее обещанный срок, даже если акция закончилась.
    // Проверяем сумму и получателя по сохранённому счёту, а не по сегодняшней цене.
    try {
      const row = await starQuote(p.q);
      if (!row || sp.currency !== 'XTR' || sp.total_amount !== row.amount) throw new Error('Invalid locked quote');
      p = { u: row.payer_id, p: row.period, ...(row.gift_to ? { g: row.gift_to } : {}) };
    } catch (e) {
      console.error('star quote paid', e);
      await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `⚠️ <b>Не удалось проверить акционный счёт Stars</b>\nПлатёж: <code>${esc(sp.telegram_payment_charge_id)}</code>` });
      await send(msg.chat.id, 'Оплата получена, но PRO не включился автоматически. Напишите в поддержку.', false);
      return;
    }
  }
  const period = p.p === 'y' ? 'y' : 'm';
  // Подарок: PRO получает друг (g), платёж и возврат звёзд — у покупателя
  const { data, error } = await admin.rpc('stars_grant_pro', { p_user: p.g || p.u, p_period: period, p_charge: sp.telegram_payment_charge_id, p_stars: sp.total_amount, p_tg: msg.from?.id ?? null });
  if (error) {
    console.error('stars grant', error);
    await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `⚠️ <b>Оплата звёздами не применилась</b>\n${sp.total_amount} ⭐ от ${msg.from?.id}\nПлатёж: <code>${esc(sp.telegram_payment_charge_id)}</code>\nОшибка: ${esc(error.message)}` });
    await send(msg.chat.id, 'Оплата получена, но PRO не включился автоматически. Мы уже разбираемся — напишите в поддержку, если PRO не появится в течение часа.', false);
    return;
  }
  if (!(data as { fresh: boolean }).fresh) return;   // Telegram прислал тот же платёж повторно
  const until = (data as { pro_until: string }).pro_until;
  const u = p.u ? await userById(p.u) : null, g = p.g ? await userById(p.g) : null;
  if (g) {
    await giftNotify(g.id, u, period, until);
    await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', reply_markup: openBtn(),
      text: `🎁 <b>Подарок отправлен!</b>\n\n${esc(nameOf(g))} получил P2Pro PRO ${period === 'y' ? 'на год' : 'на месяц'} — до <b>${date(until)}</b>. Мы сообщили ему в боте. Спасибо!` });
  } else await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', reply_markup: openBtn(),
    text: `✅ <b>Оплата прошла!</b>\n\nP2Pro PRO ${period === 'y' ? 'на год' : 'на месяц'} — действует до <b>${date(until)}</b>. Спасибо!` });
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML',
    text: `💰 <b>Оплата ${sp.total_amount} ⭐</b>${g ? ' · 🎁 подарок' : ''}\nPRO · ${period === 'y' ? 'год' : 'месяц'}\n${u ? who(u) : esc(String(p.u))}${g ? `\n→ для ${who(g)}` : ''}\nПлатёж: <code>${esc(sp.telegram_payment_charge_id)}</code>` });
}
// Сообщение другу о подарке
async function giftNotify(toId: string, from: AUser | null, period: string, until: string) {
  // Ник дарителя — из tg_users (пишет только сервер): ник в профиле человек может подменить на чужой
  const nick = from ? await tgNick(from.id) : null;
  const fromName = from ? (nick ? '@' + nick : nameOf(from)) : 'Друг';
  return notify(toId, `🎁 <b>Вам подарили P2Pro PRO!</b>\n\n${esc(fromName)} подарил вам PRO ${period === 'y' ? 'на год' : 'на месяц'} — действует до <b>${date(until)}</b>.\n\nБезлимитная история, контрагенты, Excel, график и уведомления о курсе уже включены.`, openBtn('🚀 Открыть P2Pro'));
}
// Возврат звёзд: /refund НОМЕР_ПЛАТЕЖА (номер приходит в уведомлении об оплате)
async function refund(charge: string) {
  if (!charge) return 'Напишите так: <code>/refund НОМЕР_ПЛАТЕЖА</code> — номер есть в уведомлении об оплате.';
  const { data: row } = await admin.from('star_payments').select('tg_id, refunded').eq('charge_id', charge).maybeSingle();
  if (!row) return 'Платёж не найден.';
  if (row.refunded) return 'По этому платежу уже сделан возврат.';
  if (!row.tg_id) return 'У платежа нет Telegram id — вернуть звёзды автоматически нельзя.';
  const r = await tg('refundStarPayment', { user_id: row.tg_id, telegram_payment_charge_id: charge });
  // Уже возвращено в Telegram (например, прошлая попытка не дописала базу) — просто доделываем запись
  if (!r?.ok && !/ALREADY_REFUNDED/i.test(r?.description ?? '')) return 'Telegram не принял возврат: ' + esc(r?.description ?? 'нет ответа');
  const { data, error } = await admin.rpc('stars_refund', { p_charge: charge });
  if (error) return 'Звёзды вернули, но срок PRO не уменьшился: ' + esc(error.message) + '\nПовторите /refund — запись доделается.';
  if (!(data as { ok: boolean }).ok) return 'По этому платежу уже сделан возврат.';
  await tg('sendMessage', { chat_id: row.tg_id, parse_mode: 'HTML', reply_markup: kb([[{ text: '💬 Поддержка', url: SUPPORT }]]),
    text: `↩️ <b>Возврат ${(data as { stars: number }).stars} ⭐</b>\n\nЗвёзды вернулись на ваш баланс Telegram, оплаченные дни PRO отменены.` });
  return `↩️ Возврат ${(data as { stars: number }).stars} ⭐ сделан, дни PRO сняты.`;
}

/* ---------- Персональная цена ---------- */
async function priceView(u: AUser, back: number) {
  const p = await priceOf(u.id), id = u.id;
  return { text: `<b>💲 Цена PRO для</b> ${who(u)}\n\nСейчас (месяц / год): <b>${priceLine(p)}</b>${p.custom ? ' (персональная)' : ' (обычная)'}\n` +
    `Обычная: ${STARS.m} ⭐ / ${STARS.y} ⭐ · ${RUB.m} ₽ / ${RUB.y.toLocaleString('ru-RU')} ₽\n\n⭐ — оплата звёздами в Telegram, ₽ — оплата криптой (USDT по курсу) в приложении и на сайте.\n\n` +
    `Кнопка скидки меняет обе цены. Точная цена командой:\n<code>/price ${esc(contactOf(u))} 250 1900</code> — в звёздах\n<code>/pricerub ${esc(contactOf(u))} 350 2900</code> — в рублях\n(год можно не писать — посчитается с той же скидкой).\n\nЧеловек увидит новую цену в окне оплаты и получит сообщение, если цена ниже обычной.`,
    markup: kb([
      [10, 20, 30].map((d) => ({ text: `−${d}%`, callback_data: `ps:${id}:${d}:${back}` })),
      [40, 50, 70].map((d) => ({ text: `−${d}%`, callback_data: `ps:${id}:${d}:${back}` })),
      ...(p.custom ? [[{ text: '↩️ Вернуть обычную цену', callback_data: `px:${id}:${back}` }]] : []),
      [{ text: '‹ К карточке', callback_data: `u:${id}:${back}` }]]) };
}
// cur: 'stars' — цена в звёздах, 'rub' — в рублях. Вторая валюта остаётся как была
async function setPrice(u: AUser, m: number, y?: number, cur: 'stars' | 'rub' = 'stars') {
  const B = cur === 'rub' ? RUB : STARS, sign = cur === 'rub' ? ' ₽' : ' ⭐';
  y = y ?? Math.max(1, Math.round(m * B.y / B.m));   // год — с той же скидкой, что и месяц
  if (!Number.isInteger(m) || m < 1 || m > 100000 || !Number.isInteger(y) || y < 1 || y > 1000000) throw new Error(`Цена — целое число${sign} от 1`);
  const p = await priceOf(u.id);
  const row = cur === 'rub' ? { m: p.m, y: p.y, rm: m, ry: y } : { m, y };
  const { error } = await admin.from('custom_prices').upsert({ user_id: u.id, ...row, updated_at: new Date().toISOString() });
  if (error) throw error;
  const f = (v: number) => v.toLocaleString('ru-RU');
  const notified = m < B.m ? await notify(u.id, `🎁 <b>Персональная цена P2Pro PRO для вас</b>\n\n<s>${f(B.m)}</s> <b>${f(m)}${sign}</b> в месяц · <s>${f(B.y)}</s> <b>${f(y)}${sign}</b> в год` +
    (cur === 'rub' ? ' — при оплате криптовалютой (USDT).\n\nОткройте приложение: Профиль → «Подключить PRO» → «Крипта».' : '.\n\nОткройте приложение: Профиль → «Подключить PRO».'),
    openBtn(cur === 'rub' ? '💎 Подключить PRO' : '⭐ Подключить PRO')) : false;
  return { m, y, notified };
}
// Скидка кнопкой: сразу и в звёздах, и в рублях, одним сообщением человеку
async function setDiscount(u: AUser, d: number) {
  const k = (v: number) => Math.max(1, Math.round(v * (1 - d / 100))), r = { m: k(STARS.m), y: k(STARS.y), rm: k(RUB.m), ry: k(RUB.y) };
  const { error } = await admin.from('custom_prices').upsert({ user_id: u.id, ...r, updated_at: new Date().toISOString() });
  if (error) {   // 15-xrocket.sql ещё не запущен — меняем только звёзды
    const s = await setPrice(u, r.m, r.y);
    return { ...r, rm: RUB.m, ry: RUB.y, notified: s.notified };
  }
  const notified = await notify(u.id, `🎁 <b>Персональная скидка ${d}% на P2Pro PRO</b>\n\n` +
    `В Telegram (звёзды): <s>${STARS.m}</s> <b>${r.m} ⭐</b> в месяц · <s>${STARS.y}</s> <b>${r.y} ⭐</b> в год\n` +
    `Криптой (USDT): <s>${RUB.m} ₽</s> <b>${r.rm} ₽</b> · <s>${RUB.y.toLocaleString('ru-RU')} ₽</s> <b>${r.ry.toLocaleString('ru-RU')} ₽</b>\n\nОткройте приложение: Профиль → «Подключить PRO».`, openBtn('⭐ Подключить PRO'));
  return { ...r, notified };
}

/* ---------- Вход на сайт через бота (12-tglogin.sql) ---------- */
// Сайт открывает бота по ссылке ?start=login_НОМЕР. Спрашиваем «Войти или отмена»; сайт сам узнает ответ у telegram-auth
const LOGIN_TTL = 5 * 60e3;
async function loginPrompt(msg: Msg) {
  const id = (msg.text ?? '').trim().slice('/start login_'.length);
  if (!/^[a-f0-9]{32}$/.test(id)) return send(msg.chat.id, 'Ссылка для входа неверная. Нажмите «Войти через Telegram» на сайте ещё раз.', false);
  await admin.from('login_requests').upsert({ id }, { onConflict: 'id', ignoreDuplicates: true });
  await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML',
    text: `🔐 <b>Вход на сайт P2Pro</b>\n\nНажмите «Войти», если вы сейчас входите на сайт P2Pro в браузере.\n\n⚠️ Если вы ничего не открывали или эту ссылку вам кто-то прислал — нажмите «Отмена»: иначе этот человек войдёт в ваш аккаунт.`,
    reply_markup: kb([[{ text: '✅ Войти', callback_data: `lg:${id}` }, { text: '✖️ Отмена', callback_data: `ln:${id}` }]]) });
}
async function loginAnswer(cq: { id: string; data?: string; from: { id: number; first_name?: string; last_name?: string; username?: string }; message?: { chat: { id: number }; message_id: number } }) {
  const [k, id = ''] = String(cq.data).split(':'), yes = k === 'lg';
  const patch = yes ? { status: 'ok', tg: { id: cq.from.id, first_name: cq.from.first_name, last_name: cq.from.last_name, username: cq.from.username } } : { status: 'no' };
  const { data } = await admin.from('login_requests').update(patch).eq('id', id).eq('status', 'new').gt('created_at', new Date(Date.now() - LOGIN_TTL).toISOString()).select('id');
  const done = !!data?.length;
  const text = !done ? 'Эта ссылка для входа уже использована или устарела. Нажмите «Войти через Telegram» на сайте ещё раз.'
    : yes ? '✅ <b>Вход подтверждён.</b>\n\nВернитесь в браузер, где открыт сайт P2Pro, — вы уже вошли.' : '✖️ Вход отменён.';
  if (cq.message) await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, parse_mode: 'HTML' });
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: done ? (yes ? 'Вход подтверждён' : 'Отменено') : 'Ссылка устарела' });
}

/* ---------- Итоги дня (14-daily.sql) ---------- */
// В 23:59 МСК расписание будит бота ({cron:'daily'}): он находит всех, у кого сегодня были сделки, и для каждого
// вызывает сам себя ({daily_user}) — каждая карточка рисуется в отдельном запуске, чтобы хватило ресурсов.
// Команда /itogi присылает итоги прямо сейчас. Карточка — PNG из SVG (resvg), шрифты лежат на сайте в /fonts
const CUR: Record<string, string> = { RUB: '₽', KZT: '₸', UAH: '₴', BYN: 'Br', UZS: 'сум', EUR: '€', USD: '$' };
const money = (v: number, cur: string, dec = 2) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('ru-RU', { minimumFractionDigits: dec, maximumFractionDigits: dec })} ${CUR[cur] ?? cur}`;
const plural = (n: number, a: string, b: string, c: string) => { const m = n % 100, k = n % 10; return m > 10 && m < 20 ? c : k === 1 ? a : k > 1 && k < 5 ? b : c; };
type DayTrade = { ts: string; data: { profit?: number; sum?: number; cur?: string; ex?: string; bank?: string } };

async function daySummary(userId: string, day: string) {
  const start = Date.parse(day + 'T00:00:00+03:00');
  const { data } = await admin.from('trades').select('ts, data').eq('user_id', userId).eq('deleted', false)
    .gte('ts', new Date(start).toISOString()).lt('ts', new Date(start + DAY).toISOString());
  const list = ((data ?? []) as DayTrade[]).filter((t) => t.data && isFinite(+t.data.profit!));
  if (!list.length) return null;
  // Основная валюта — в которой больше всего сделок; остальные покажем строкой ниже
  const byCur = new Map<string, DayTrade[]>();
  for (const t of list) { const c = t.data.cur || 'RUB'; byCur.set(c, [...(byCur.get(c) ?? []), t]); }
  const [cur, main] = [...byCur.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const profit = main.reduce((a, t) => a + (+t.data.profit! || 0), 0), turnover = main.reduce((a, t) => a + (+t.data.sum! || 0), 0);
  const best = Math.max(...main.map((t) => +t.data.profit! || 0));
  const count = (k: (t: DayTrade) => string) => { const m = new Map<string, number>(); for (const t of list) { const v = k(t); if (v) m.set(v, (m.get(v) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]); };
  const exes = count((t) => t.data.ex ?? '').map((e) => e[0]);
  const pair = count((t) => [t.data.ex, t.data.bank].filter(Boolean).join(' · '))[0];
  const others = [...byCur.entries()].filter(([c]) => c !== cur).map(([c, l]) => money(l.reduce((a, t) => a + (+t.data.profit! || 0), 0), c));
  const { data: prof } = await admin.from('profiles').select('settings').eq('id', userId).maybeSingle();
  const goal = cur === (prof?.settings?.goalCur || 'RUB') ? +(prof?.settings?.goal ?? 0) || 0 : 0;   // цель — в своей валюте из Профиля
  return { n: list.length, cur, profit, turnover, best, exes, pair, others, goal, rateOff: !!prof?.settings?.rateOff };
}
// Биржевой курс USDT — с биржи xRocket (тот же, что в калькуляторе). Биржа не ответила — запасной источник CoinGecko.
// rateSrc — откуда взят последний курс: его название показываем в карточках и сообщениях
let rateSrc = 'xRocket';
const RS = () => rateSrc === 'xRocket' ? 'биржа xRocket' : 'CoinGecko';
// Адреса курса xRocket: новый (с ноября 2026, внутри платёжного API; отдаёт список [{currency, rate}] без изменения за сутки)
// и старый (объект {USDT: {rate, rateChangePercent24h}}) — на случай, если его вернут
const XR_RATES = ['https://pay.api.xrocket.exchange/api/v1/rates?base=', 'https://exchange.api.xrocket.exchange/api/v1/rates?base='];
// Курс сутки назад из нашей истории (rate_history) — чтобы самим посчитать «изменение за сутки». Обновляем раз в 5 минут
let dayAgoC: { at: number; row: { usdt: number; fx: Record<string, number> | null } | null } | null = null;
async function rateDayAgo(base: string) {
  if (!dayAgoC || Date.now() - dayAgoC.at > 5 * 60e3) {
    const { data } = await admin.from('rate_history').select('usdt, fx').gte('ts', new Date(Date.now() - DAY).toISOString()).order('ts').limit(1);
    dayAgoC = { at: Date.now(), row: (data?.[0] as { usdt: number; fx: Record<string, number> | null } | undefined) ?? null };
  }
  const r = dayAgoC.row;
  return r ? (base === 'RUB' ? +r.usdt : +(r.fx?.[base] ?? 0)) || 0 : 0;
}
async function xrRate(base: string): Promise<{ rate: number; ch: number } | null> {
  for (const u of XR_RATES) try {
    const j = await fetch(u + base, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
    const it = Array.isArray(j) ? j.find((x: { currency?: string }) => x?.currency === 'USDT') : j?.USDT, rate = +it?.rate;
    if (!(rate > 0)) continue;
    if (it.rateChangePercent24h != null && isFinite(+it.rateChangePercent24h)) return { rate, ch: +it.rateChangePercent24h };
    const old = await rateDayAgo(base).catch(() => 0);
    return { rate, ch: old > 0 ? (rate - old) / old * 100 : 0 };
  } catch (_) { /* пробуем следующий адрес */ }
  return null;
}
// CoinGecko: USDT в рублях, тенге, гривне, сумах, евро. Белорусского рубля там нет — считаем через официальный курс рубля
let cgCache: { at: number; t: Record<string, number> } | null = null;
async function cgRate(base: string): Promise<{ rate: number; ch: number } | null> {
  try {
    if (!cgCache || Date.now() - cgCache.at > 60e3) {
      const j = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=rub,kzt,uah,uzs,eur&include_24hr_change=true', { signal: AbortSignal.timeout(6000) }).then((r) => r.json());
      if (!(+j?.tether?.rub > 0)) return null;
      cgCache = { at: Date.now(), t: j.tether };
    }
    const t = cgCache.t, b = base.toLowerCase();
    if (+t[b] > 0) return { rate: +t[b], ch: +t[b + '_24h_change'] || 0 };
    if (base === 'BYN') {
      const fx = await fetch('https://open.er-api.com/v6/latest/RUB', { signal: AbortSignal.timeout(6000) }).then((r) => r.json()).catch(() => null), k = +fx?.rates?.BYN;
      if (k > 0) return { rate: +t.rub * k, ch: +t.rub_24h_change || 0 };
    }
  } catch (_) { /* нет связи */ }
  return null;
}
async function usdtRate(): Promise<{ rate: number; ch: number } | null> {
  const x = await xrRate('RUB'); if (x) { rateSrc = 'xRocket'; return x; }
  const c = await cgRate('RUB'); if (c) rateSrc = 'CoinGecko';
  return c;
}
const rub2 = (v: number) => v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

let rsv: Promise<{ Resvg: new (svg: string, o: unknown) => { render(): { asPng(): Uint8Array; pixels: Uint8Array; width: number; height: number } }; fonts: Uint8Array[] }> | null = null;
function renderer() {
  return rsv ??= (async () => {
    const m = await import('npm:@resvg/resvg-wasm@2.6.2');
    await m.initWasm(fetch('https://unpkg.com/@resvg/resvg-wasm@2.6.2/index_bg.wasm'));
    const fonts = await Promise.all(['Unbounded-800', 'Onest-400', 'Onest-600', 'JetBrainsMono-600'].map((f) =>
      fetch(`${APP}fonts/${f}.ttf`).then((r) => { if (!r.ok) throw new Error('font ' + f); return r.arrayBuffer(); }).then((b) => new Uint8Array(b))));
    return { Resvg: m.Resvg, fonts };
  })().catch((e) => { rsv = null; throw e; });
}

function dayCardSvg(d: { kicker?: string; bestLabel?: string; pairLabel?: string; pro: boolean; date: string; rate: string; title: string; big: string; pos: boolean; sub: string; count: string; turnover: string; best: string; goalLabel: string; goal: string; pair: string }) {
  const W = 1080, H = 1350, x = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const col = d.pos ? '#3CD38A' : '#FF6B6B', bw = (W - 220) / 2;
  const box = (bx: number, by: number, w: number, label: string, value: string) => `<rect x="${bx}" y="${by}" width="${w}" height="150" rx="26" fill="#ffffff" fill-opacity=".045" stroke="#ffffff" stroke-opacity=".08"/>
    <text x="${bx + 34}" y="${by + 54}" font-family="Onest" font-size="28" fill="#8691A2">${x(label)}</text>
    <text x="${bx + 34}" y="${by + 112}" font-family="JetBrains Mono" font-weight="600" font-size="40" fill="#E8ECF2">${x(value)}</text>`;
  let grid = '', wm = '';
  for (let i = 1; i < 12; i++) grid += `<line x1="${i * 90}" y1="0" x2="${i * 90}" y2="${H}" stroke="#fff" stroke-opacity=".025"/>`;
  for (let i = 1; i < 15; i++) grid += `<line x1="0" y1="${i * 90}" x2="${W}" y2="${i * 90}" stroke="#fff" stroke-opacity=".025"/>`;
  if (!d.pro) for (let k = -4; k <= 4; k++) wm += `<text x="0" y="${k * 260}" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="110" fill="#fff" fill-opacity=".065">P2Pro · FREE</text>`;
  const bigSize = Math.min(136, Math.floor(880 / (d.big.length * 0.74)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="22%" cy="16%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".22"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="90%" cy="85%" r="55%"><stop offset="0" stop-color="${col}" stop-opacity=".14"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>${grid}
  <rect x="100" y="100" width="120" height="120" rx="32" fill="#F2B54B"/>
  <text x="160" y="172" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="46" fill="#1B1405">P2</text>
  <text x="160" y="200" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="15" letter-spacing="5" fill="#1B1405">PRO</text>
  <text x="250" y="160" font-family="Unbounded" font-weight="800" font-size="48" fill="#E8ECF2">P2Pro</text>
  <text x="250" y="202" font-family="Onest" font-size="28" fill="#8691A2">Учёт P2P-сделок</text>
  <text x="${W - 100}" y="${d.rate ? 152 : 168}" text-anchor="end" font-family="Onest" font-size="28" fill="#8691A2">${x(d.date)}</text>
  ${d.rate ? `<text x="${W - 100}" y="198" text-anchor="end" font-family="JetBrains Mono" font-weight="600" font-size="24" fill="#8691A2">${x(d.rate)}</text>` : ''}
  <text x="100" y="360" font-family="Onest" font-weight="600" font-size="30" letter-spacing="9" fill="#F2B54B">${x(d.kicker ?? 'ИТОГИ ДНЯ')}</text>
  <text x="100" y="430" font-family="Unbounded" font-weight="800" font-size="46" fill="#E8ECF2">${x(d.title)}</text>
  <text x="96" y="580" font-family="Unbounded" font-weight="800" font-size="${bigSize}" fill="${col}">${x(d.big)}</text>
  <text x="100" y="644" font-family="Onest" font-size="32" fill="#8691A2">${x(d.sub)}</text>
  ${box(100, 700, bw, 'Сделок', d.count)}${box(120 + bw, 700, bw, 'Оборот', d.turnover)}
  ${box(100, 870, bw, d.bestLabel ?? 'Лучшая сделка', d.best)}${box(120 + bw, 870, bw, d.goalLabel, d.goal)}
  ${box(100, 1040, W - 200, d.pairLabel ?? 'Чаще всего', d.pair)}
  <line x1="100" y1="${H - 140}" x2="${W - 100}" y2="${H - 140}" stroke="#fff" stroke-opacity=".1"/>
  <text x="100" y="${H - 84}" font-family="Onest" font-size="30" fill="#8691A2">Посчитано в P2Pro</text>
  <text x="${W - 100}" y="${H - 84}" text-anchor="end" font-family="Onest" font-weight="600" font-size="30" fill="#F2B54B">@P2ProAppBot</text>
  <g transform="translate(${W / 2} ${H / 2}) rotate(-26)">${wm}</g></svg>`;
}

const dayButtons = (off: boolean, back = false) => kb([[{ text: '🚀 Открыть P2Pro', web_app: { url: APP } }],
  [off ? { text: '🔔 Присылать итоги каждый день', callback_data: 'don' } : { text: '🔕 Не присылать итоги', callback_data: 'doff' }], ...(back ? [[BACK]] : [])]);
// «‹ Назад» в меню /start: экран, открытый кнопкой меню, превращается обратно в приветствие
const BACK: Btn = { text: '‹ Назад', callback_data: 'my:back' };
const BOT_BTNS = ['rate', 'day', 'month', 'pro', 'useful', 'subask', 'subok'];   // + просьба подписаться на канал и подтверждённые подписки   // кнопки меню /start, которые считаем в статистике
// Статистика кнопок бота за последние n дней: люди и нажатия по каждой кнопке (+ всё время для одной кнопки)
type BC = { day: string; action: string; tg_id: number; cnt: number };
async function botClicks(only?: string) {
  const since = mskDay(Date.now() - 29 * DAY), d7 = mskDay(Date.now() - 6 * DAY);
  const rows = await rowsAll<BC>('bot_clicks', 'day, action, tg_id, cnt', 'day', (q) => only ? q.eq('action', only).order('tg_id') : q.gte('day', since).order('action').order('tg_id'));
  const F = new Map<string, { u7: Set<number>; u30: Set<number>; all: Set<number>; c7: number; c30: number; call: number }>();
  for (const r of rows) {
    const f = F.get(r.action) ?? { u7: new Set(), u30: new Set(), all: new Set(), c7: 0, c30: 0, call: 0 }; F.set(r.action, f);
    f.all.add(r.tg_id); f.call += r.cnt;
    if (r.day >= since) { f.u30.add(r.tg_id); f.c30 += r.cnt; }
    if (r.day >= d7) { f.u7.add(r.tg_id); f.c7 += r.cnt; }
  }
  return BOT_BTNS.map((k) => { const f = F.get(k); return { k, u7: f?.u7.size ?? 0, u30: f?.u30.size ?? 0, uall: f?.all.size ?? 0, c7: f?.c7 ?? 0, c30: f?.c30 ?? 0, call: f?.call ?? 0 }; });
}

// Итоги дня одному человеку. manual — по команде /itogi: присылаем, даже если итоги отключены, и отвечаем, когда сделок нет
async function dailySend(userId: string, day: string, manual = false, back = false, mid?: number) {
  const { data: t } = await admin.from('tg_users').select('tg_id, daily_off').eq('user_id', userId).maybeSingle();
  if (!t?.tg_id || (t.daily_off && !manual)) return;
  const d = await daySummary(userId, day);
  const dateLong = new Date(Date.parse(day + 'T12:00:00+03:00')).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
  if (!d) {
    const text=`📊 Сегодня (${dateLong}) сделок пока нет.\n\nЗапишите сделку в P2Pro — итоги дня придут в 23:59.`;
    const markup=dayButtons(!!t.daily_off,back);
    if(back && mid) return richCardEdit(t.tg_id,mid,text,markup);
    if (manual) await tg('sendMessage', { chat_id: t.tg_id,text,reply_markup:markup });
    return;
  }
  const pro = isPro(await subOf(userId)), avg = d.profit / d.n, xr = d.rateOff ? null : await usdtRate();
  const pct = d.turnover ? d.profit / d.turnover * 100 : 0, goalPct = d.goal ? Math.round(d.profit / d.goal * 100) : 0;
  const title = `${d.n} ${plural(d.n, 'сделка', 'сделки', 'сделок')}${d.exes.length ? ' · ' + d.exes.slice(0, 2).join(', ') : ''}`.slice(0, 34);
  const text = `📊 <b>Итоги дня · ${dateLong}</b>\n\n` +
    `💰 Прибыль: <b>${money(d.profit, d.cur)}</b>${d.others.length ? ` (и ${d.others.join(', ')})` : ''}\n` +
    `🔁 Сделок: ${d.n} · оборот ${Math.round(d.turnover).toLocaleString('ru-RU')} ${CUR[d.cur] ?? d.cur}\n` +
    `🏆 Лучшая сделка: ${money(d.best, d.cur)}\n` +
    (d.goal ? `🎯 Цель ${d.goal.toLocaleString('ru-RU')} ${CUR[d.cur] ?? d.cur}: ${goalPct >= 100 ? `выполнена на ${goalPct}% ✅` : `${goalPct}%`}\n` : '') +
    (d.pair ? `🔥 Чаще всего: ${esc(d.pair[0])} (${d.pair[1]})\n` : '') +
    (xr ? `💱 Курс USDT на конец дня: ${rub2(xr.rate)} ₽ (${xr.ch >= 0 ? '+' : '−'}${rub2(Math.abs(xr.ch))}% за сутки) · ${RS()}\n` : '') +
    (pro ? '' : `\n<i>Карточка без водяного знака — в PRO.</i>`);
  let png: Uint8Array | null = null;
  try {
    const r = await renderer();
    const svg = dayCardSvg({ pro, date: dateLong, rate: xr ? `USDT ${rub2(xr.rate)} ₽ · ${rateSrc}` : '', title, big: money(d.profit, d.cur), pos: d.profit >= 0,
      sub: `${pct >= 0 ? '+' : ''}${pct.toFixed(2).replace('.', ',')}% к обороту · средняя ${money(avg, d.cur)}`,
      count: String(d.n), turnover: `${Math.round(d.turnover).toLocaleString('ru-RU')} ${CUR[d.cur] ?? d.cur}`, best: money(d.best, d.cur, 0),
      goalLabel: d.goal ? `Цель ${d.goal.toLocaleString('ru-RU')} ${CUR[d.cur] ?? d.cur}` : 'Средняя сделка', goal: d.goal ? `${goalPct}%${goalPct >= 100 ? ' ✓' : ''}` : money(avg, d.cur, 0),
      pair: d.pair ? `${d.pair[0]} · ${d.pair[1]} ${plural(d.pair[1], 'раз', 'раза', 'раз')}`.slice(0, 40) : '—' });
    png = new r.Resvg(svg, { font: { fontBuffers: r.fonts, defaultFontFamily: 'Onest', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1080 } }).render().asPng();
  } catch (e) { console.error('day card', e); }
  if(back && mid) return richCardEdit(t.tg_id,mid,text,dayButtons(!!t.daily_off,back),png,`P2Pro-${day}.png`);
  if (png) {
    const fd = new FormData();
    fd.append('chat_id', String(t.tg_id)); fd.append('caption', text); fd.append('parse_mode', 'HTML');
    fd.append('reply_markup', JSON.stringify(dayButtons(!!t.daily_off, back)));
    fd.append('photo', new Blob([png], { type: 'image/png' }), `P2Pro-${day}.png`);
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (r?.ok) return;
  }
  await tg('sendMessage', { chat_id: t.tg_id, text, parse_mode: 'HTML', reply_markup: dayButtons(!!t.daily_off, back) });   // картинка не вышла — хотя бы текст
}

async function dailyFanout() {
  const day = mskDay(Date.now()), start = Date.parse(day + 'T00:00:00+03:00');
  const { data: rows } = await admin.from('trades').select('user_id').eq('deleted', false)
    .gte('ts', new Date(start).toISOString()).lt('ts', new Date(start + DAY).toISOString());
  const withTrades = new Set((rows ?? []).map((r: { user_id: string }) => r.user_id));
  const tgs = await rowsAll<{ user_id: string; daily_off: boolean | null }>('tg_users', 'user_id, daily_off', 'tg_id');
  const banned = new Set((await allUsers()).filter(isBanned).map((u) => u.id));
  const ids = tgs.filter((t) => withTrades.has(t.user_id) && !t.daily_off && !banned.has(t.user_id)).map((t) => t.user_id);
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(ids.slice(i, i + 5).map((uid: string) => fetch(`${SB_URL}/functions/v1/telegram-bot`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET }, body: JSON.stringify({ daily_user: uid, day }) }).catch(() => {})));
  }
}

async function dailyToggle(cq: { id: string; data?: string; from: { id: number }; message?: { chat: { id: number }; message_id: number; rich_message?:unknown; reply_markup?:unknown } }) {
  const off = cq.data === 'doff';
  await admin.from('tg_users').update({ daily_off: off }).eq('tg_id', cq.from.id);
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: off ? 'Итоги дня больше не придут. Получить вручную: /itogi' : 'Итоги будут приходить каждый день в 23:59' });
  if (cq.message?.rich_message && cq.message.chat.id===cq.from.id && JSON.stringify(cq.message.rich_message).includes('my:back')) {
    const uid=await userOfTg(cq.from.id);
    if(uid) await dailySend(uid,mskDay(Date.now()),true,true,cq.message.message_id);
  } else if (cq.message) await tg('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: dayButtons(off, JSON.stringify(cq.message.reply_markup ?? '').includes('my:back')) });
}

/* ---------- Курс USDT: история, уведомления (16-rate-gifts.sql) и карточка в канал ---------- */
// Раз в 10 минут: записываем курс (для графика в приложении) и проверяем уведомления «выше / ниже»
async function rateTick(now: number) {
  const r = await usdtRate(); if (!r) return;
  // Курс в других валютах — для их собственного графика в приложении (29-rate-fx.sql)
  const fxv = await Promise.all(FX_HIST.map((c) => fiatRate(c))), fx: Record<string, number> = {};
  FX_HIST.forEach((c, i) => { if (fxv[i] > 0) fx[c] = fxv[i]; });
  const { error: he } = await admin.from('rate_history').insert({ usdt: r.rate, fx });
  if (he) await admin.from('rate_history').insert({ usdt: r.rate }).then(() => {}, () => {});   // 29-rate-fx.sql ещё не запущен
  await admin.from('rate_history').delete().lt('ts', new Date(now - 8 * DAY).toISOString()).then(() => {}, () => {});
  const { data: al } = await admin.from('rate_alerts').select('id, user_id, dir, price').is('fired_at', null);
  for (const a of (al ?? []) as { id: number; user_id: string; dir: string; price: number }[]) {
    if (a.dir === 'above' ? r.rate < +a.price : r.rate > +a.price) continue;
    if (!isPro(await subOf(a.user_id))) continue;   // уведомления — в PRO; закончится PRO — подождут продления
    const { data: upd } = await admin.from('rate_alerts').update({ fired_at: new Date(now).toISOString() }).eq('id', a.id).is('fired_at', null).select('id');
    if (!upd?.length) continue;   // уже сработало в параллельном запуске
    await notify(a.user_id, `🔔 <b>Курс USDT ${a.dir === 'above' ? 'выше' : 'ниже'} ${rub2(+a.price)} ₽</b>\n\nСейчас (${RS()}): <b>${rub2(r.rate)} ₽</b> (${r.ch >= 0 ? '+' : '−'}${rub2(Math.abs(r.ch))}% за сутки).\n\nНовое уведомление можно поставить в P2Pro: калькулятор → строка курса.`, openBtn('💱 Открыть P2Pro'));
  }
}
type RatePost = { on: boolean; times: number[]; done: Record<string, string> };   // times — часы по МСК; done — в какой день час уже опубликован
const RP_DEF: RatePost = { on: false, times: [10, 20], done: {} };
const RP_HOURS = [8, 9, 10, 12, 14, 16, 18, 20, 22];
const RP_FIATS: [string, string, string][] = [['KZT', 'Тенге', '₸'], ['UAH', 'Гривна', '₴'], ['BYN', 'Бел. рубль', 'Br'], ['EUR', 'Евро', '€'], ['KGS', 'Сом', 'с'], ['UZS', 'Сум', 'сум']];
const FX_HIST = ['KZT', 'UAH', 'BYN', 'UZS', 'EUR'];   // такие же валюты курса, как в приложении (XR_CURS без рубля)
async function fiatRate(base: string) {
  return (rateSrc === 'xRocket' ? await xrRate(base) : null)?.rate || (await cgRate(base))?.rate || 0;
}
function rateCardSvg(d: { when: string; rate: string; ch: number; hist: number[]; fiats: { name: string; v: string }[] }) {
  const W = 1080, H = 1080, x = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const up = d.ch >= 0, col = up ? '#3CD38A' : '#FF6B6B';
  let chart = '';
  if (d.hist.length > 2) {
    const lo = Math.min(...d.hist), hi = Math.max(...d.hist), pad = (hi - lo) * .15 || .05, cw = W - 200, ch = 170, y0 = 470;
    const pts = d.hist.map((v, i) => `${(100 + i / (d.hist.length - 1) * cw).toFixed(1)},${(y0 + ch - (v - lo + pad) / (hi - lo + 2 * pad) * ch).toFixed(1)}`);
    chart = `<path d="M${pts.join(' L')} L${100 + cw},${y0 + ch} L100,${y0 + ch}Z" fill="url(#cg)"/><polyline points="${pts.join(' ')}" fill="none" stroke="${col}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${pts[pts.length - 1].split(',')[0]}" cy="${pts[pts.length - 1].split(',')[1]}" r="10" fill="${col}"/>
      <text x="100" y="${y0 + ch + 44}" font-family="Onest" font-size="26" fill="#8691A2">24 часа назад</text><text x="${W - 100}" y="${y0 + ch + 44}" text-anchor="end" font-family="Onest" font-size="26" fill="#8691A2">сейчас</text>`;
  }
  const cell = (i: number, f: { name: string; v: string }) => { const cx = 100 + (i % 3) * 300, cy = 770 + Math.floor(i / 3) * 120;
    return `<rect x="${cx}" y="${cy}" width="280" height="104" rx="22" fill="#fff" fill-opacity=".045" stroke="#fff" stroke-opacity=".08"/>
      <text x="${cx + 26}" y="${cy + 40}" font-family="Onest" font-size="24" fill="#8691A2">${x(f.name)}</text>
      <text x="${cx + 26}" y="${cy + 82}" font-family="Onest" font-weight="600" font-size="34" fill="#E8ECF2">${x(f.v)}</text>`; };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="20%" cy="12%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".22"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="88%" cy="55%" r="50%"><stop offset="0" stop-color="${col}" stop-opacity=".13"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient>
    <linearGradient id="cg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".3"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>
  <rect x="100" y="90" width="100" height="100" rx="28" fill="#F2B54B"/>
  <text x="150" y="150" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="38" fill="#1B1405">P2</text>
  <text x="150" y="174" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="13" letter-spacing="4" fill="#1B1405">PRO</text>
  <text x="226" y="138" font-family="Unbounded" font-weight="800" font-size="40" fill="#E8ECF2">Курс USDT</text>
  <text x="226" y="178" font-family="Onest" font-size="26" fill="#8691A2">${x(d.when)}</text>
  <text x="100" y="300" font-family="Onest" font-weight="600" font-size="28" letter-spacing="8" fill="#F2B54B">USDT → РУБЛЬ</text>
  <text x="94" y="420" font-family="Unbounded" font-weight="800" font-size="120" fill="#E8ECF2">${x(d.rate)}</text>
  <rect x="${W - 330}" y="345" width="230" height="64" rx="32" fill="${col}" fill-opacity=".14"/>
  <text x="${W - 215}" y="388" text-anchor="middle" font-family="JetBrains Mono" font-weight="600" font-size="30" fill="${col}">${up ? '▲' : '▼'} ${x(rub2(Math.abs(d.ch)))}%</text>
  ${chart}
  ${d.fiats.map((f, i) => cell(i, f)).join('')}
  <text x="100" y="${H - 50}" font-family="Onest" font-size="26" fill="#8691A2">${rateSrc === 'xRocket' ? 'Биржа xRocket' : 'Источник: CoinGecko'} · за 1 USDT</text>
  <text x="${W - 100}" y="${H - 50}" text-anchor="end" font-family="Onest" font-weight="600" font-size="26" fill="#F2B54B">@P2ProAppBot</text></svg>`;
}
// Карточка курса: в канал (chat = CHANNEL) или владельцу для предпросмотра. Рисуется в отдельном запуске функции
async function ratePost(chat: number | string, btn?: Btn, back = false, mid?: number) {
  const main = await usdtRate(); if (!main) return false;
  const vals = await Promise.all(RP_FIATS.map(([c]) => fiatRate(c)));
  const { data: hist } = await admin.from('rate_history').select('usdt').gte('ts', new Date(Date.now() - DAY).toISOString()).order('ts');
  const now = new Date();
  const when = now.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' }) + ', ' + now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) + ' МСК';
  const fiats = RP_FIATS.map(([, name, sym], i) => ({ name, v: vals[i] ? `${vals[i] >= 1000 ? Math.round(vals[i]).toLocaleString('ru-RU') : rub2(vals[i])} ${sym}` : '—' }));
  const caption = `💱 <b>Курс USDT · ${esc(when)}</b>\n\n🇷🇺 <b>${rub2(main.rate)} ₽</b> (${main.ch >= 0 ? '+' : '−'}${rub2(Math.abs(main.ch))}% за сутки)\n` +
    RP_FIATS.map(([, name], i) => vals[i] ? `${name}: ${fiats[i].v}` : '').filter(Boolean).join(' · ') +
    `\n\n${rateSrc === 'xRocket' ? 'Биржа xRocket' : 'Источник: CoinGecko'}. Считайте P2P-сделки в P2Pro — бесплатно.`;
  const markup = kb([[btn ?? { text: '🚀 Открыть P2Pro', url: BOT_LINK }], ...(back ? [[BACK]] : [])]);
  try {
    const r = await renderer();
    const svg = rateCardSvg({ when, rate: `${rub2(main.rate)} ₽`, ch: main.ch, hist: ((hist ?? []) as { usdt: number }[]).map((h) => +h.usdt), fiats });
    const png = new r.Resvg(svg, { font: { fontBuffers: r.fonts, defaultFontFamily: 'Onest', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1080 } }).render().asPng();
    if(back && mid && typeof chat==='number') return richCardEdit(chat,mid,caption,markup,png,'P2Pro-rate.png');
    const fd = new FormData();
    fd.append('chat_id', String(chat)); fd.append('caption', caption); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(markup));
    fd.append('photo', new Blob([png], { type: 'image/png' }), 'P2Pro-rate.png');
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (res?.ok) return true;
    console.error('rate post', res);
  } catch (e) { console.error('rate card', e); }
  if(back && mid && typeof chat==='number') return richCardEdit(chat,mid,caption,markup);
  const t = await tg('sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup: markup });   // картинка не вышла — хотя бы текст
  return !!t?.ok;
}
const selfCall = (body: unknown) => fetch(`${SB_URL}/functions/v1/telegram-bot`, { method: 'POST',
  headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET }, body: JSON.stringify(body) }).then((r) => r.text()).catch(() => '');
async function rcMenu() {
  const rp = await stGet<RatePost>('ratepost', RP_DEF);
  const hh = (h: number) => String(h).padStart(2, '0') + ':00';
  return { text: `<b>💱 Курс в канал ${CHANNEL}</b>\n\nБот сам рисует карточку: курс USDT в рублях, изменение и график за сутки, тенге, гривна, бел. рубль, евро, сом и сум. Под постом — кнопка P2Pro.\n\n` +
    `Автопубликация: <b>${rp.on ? 'включена' : 'выключена'}</b>\nВремя (МСК): <b>${rp.times.length ? [...rp.times].sort((a, b) => a - b).map(hh).join(', ') : 'не выбрано'}</b>\n\nНажмите на час, чтобы добавить или убрать его.`, markup: kb([
    [{ text: rp.on ? '⏸ Выключить' : '▶️ Включить', callback_data: 'rct' }],
    RP_HOURS.slice(0, 5).map((h) => ({ text: (rp.times.includes(h) ? '✅ ' : '') + hh(h), callback_data: `rch:${h}` })),
    RP_HOURS.slice(5).map((h) => ({ text: (rp.times.includes(h) ? '✅ ' : '') + hh(h), callback_data: `rch:${h}` })),
    [{ text: '👁 Прислать мне', callback_data: 'rcp' }, { text: '📤 Опубликовать сейчас', callback_data: 'rcn' }],
    [{ text: '‹ Меню', callback_data: 'm' }]]) };
}

/* ---------- Отложенные рассылки и посты ---------- */
type Sched = { id: string; kind: string; aud?: Aud; chat: number; mid: number; at: number };
const whenText = (t: number) => new Date(t).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) + ' МСК';
// «18:30» — сегодня (или завтра, если уже прошло), «25.10 10:00» — в этот день. Время московское
function parseWhen(t: string): number | null {
  const m = t.trim().match(/^(?:(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?\s+)?(\d{1,2})[:.](\d{2})$/);
  if (!m) return null;
  const now = Date.now(), msk = new Date(now + 3 * 3600e3), h = +m[4], mi = +m[5];
  const y = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : msk.getUTCFullYear(), mo = m[2] ? +m[2] - 1 : msk.getUTCMonth(), d = m[1] ? +m[1] : msk.getUTCDate();
  if (h > 23 || mi > 59 || mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  let at = Date.UTC(y, mo, d, h, mi) - 3 * 3600e3;
  if (new Date(at + 3 * 3600e3).getUTCDate() !== d) return null;   // 31.02 и подобные — нет такой даты
  if (!m[1] && at <= now) at += DAY;
  return at > now && at - now < 60 * DAY ? at : null;
}
async function schedList() {
  const list = (await stGet<Sched[]>('sched', [])).sort((a, b) => a.at - b.at);
  const what = (s: Sched) => s.kind === 'post' ? `пост в ${CHANNEL}` : `рассылка ${AUD[s.aud ?? 'all']}`;
  return { text: `<b>⏰ Запланировано</b>\n\n` + (list.length ? list.map((s) => `• ${whenText(s.at)} — ${what(s)}`).join('\n') + '\n\nНажмите, чтобы отменить. Отправка — с точностью до 10 минут.'
    : 'Пока ничего. Создайте рассылку или пост и нажмите «⏰ Запланировать».'), markup: kb([
    ...list.map((s) => [{ text: `✖ ${whenText(s.at)} · ${s.kind === 'post' ? 'пост' : 'рассылка'}`, callback_data: `sx:${s.id}` }]),
    [{ text: '‹ Меню', callback_data: 'm' }]]) };
}

/* ---------- Утренний отчёт владельцу ---------- */
async function morningReport() {
  const now = Date.now(), y = mskDay(now - DAY), start = Date.parse(y + 'T00:00:00+03:00'), end = start + DAY, inY = (t?: string | null) => !!t && Date.parse(t) >= start && Date.parse(t) < end;
  const users = await allUsers(), subs = await allSubs(), month = mskDay(now).slice(0, 7);
  let rub = 0, rubN = 0, cr = 0, crN = 0, st = 0, stN = 0, monthRub = 0;
  for (const s of subs) for (const p of s.payments ?? []) {
    if (realPay(p) && mskDay(Date.parse(p.ts)).startsWith(month)) monthRub += +p.amount;
    if (!inY(p.ts)) continue;
    if (cryptoPay(p)) { cr += +p.amount; crN++; } else if (realPay(p)) { rub += +p.amount; rubN++; }
    if (starPay(p)) { st += +p.amount; stN++; }
  }
  const pro = subs.filter(isPro), exp = pro.filter((s) => Date.parse(s.pro_until!) - now <= 3 * DAY).length;
  const { count: trades } = await admin.from('trades').select('id', { count: 'exact', head: true }).eq('deleted', false).gte('ts', new Date(start).toISOString()).lt('ts', new Date(end).toISOString());
  const fresh = users.filter((u) => inY(u.created_at)), active = users.filter((u) => inY(u.last_sign_in_at)).length, f = (v: number) => v.toLocaleString('ru-RU');
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', reply_markup: kb([[{ text: '📊 Статистика', callback_data: 'st' }, { text: '🌅 Настройки отчёта', callback_data: 'rp' }]]),
    text: `🌅 <b>Доброе утро! Итоги за ${date(start + 12 * 3600e3)}</b>\n\n` +
      `🆕 Новых пользователей: <b>${fresh.length}</b>${fresh.length ? '\n' + fresh.slice(0, 5).map(who).join('\n') + (fresh.length > 5 ? '\n…' : '') : ''}\n` +
      `🔑 Заходили: ${active} · 📒 Сделок записано: ${trades ?? 0}\n\n` +
      `💰 Оплаты: <b>${f(rub + cr)} ₽</b> (${rubN + crN} шт.)${crN ? ` · из них криптой ${f(cr)} ₽` : ''}\n⭐ Звёздами: <b>${f(st)} ⭐</b> (${stN} шт.)\n` +
      `📅 Выручка с начала месяца: <b>${f(monthRub)} ₽</b>\n\n⭐ PRO сейчас: ${pro.length}${exp ? ` · закончится за 3 дня: ${exp}` : ''}` });
}
async function rpMenu() {
  const rp = await stGet('report', { on: true, day: '' });
  return { text: `<b>🌅 Утренний отчёт</b>\n\nКаждое утро в 9:00 МСК: новые пользователи, кто заходил, сколько сделок, оплаты рублями, криптой и звёздами, выручка с начала месяца, у кого скоро закончится PRO.\n\nСейчас: <b>${rp.on ? 'включён' : 'выключен'}</b>`, markup: kb([
    [{ text: rp.on ? '⏸ Выключить' : '▶️ Включить', callback_data: 'rpt' }, { text: '📨 Прислать сейчас', callback_data: 'rpn' }],
    [{ text: '‹ Меню', callback_data: 'm' }]]) };
}

/* ---------- Ответы ---------- */
// Новое сообщение или замена текущего (когда нажали кнопку)
// Telegram Rich Messages: кнопки встроены в карточку, как в новом интерфейсе.
// Сохраняем старые inline keyboard и сообщения как резервный вариант.
const attrEsc = (s: string) => esc(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const richRows = (markup: unknown, icons = true): string | null => {
  const rows = (markup as { inline_keyboard?: Btn[][] } | null)?.inline_keyboard;
  if (!Array.isArray(rows) || !rows.length || rows.some(r => !r.length || r.length > 8)) return null;
  let html = '';
  for (const row of rows) {
    html += '<tg-button-row>';
    for (const b of row) {
      // Не теряем функции неизвестных кнопок при переходе на новый формат.
      if (Object.keys(b).some(k => !['text','callback_data','url','web_app','icon_custom_emoji_id','style'].includes(k))) return null;
      const kinds = [typeof b.callback_data === 'string', typeof b.url === 'string', !!b.web_app?.url].filter(Boolean).length;
      if (kinds !== 1 || typeof b.text !== 'string') return null;
      const type = b.callback_data !== undefined ? 'callback_data' : b.url !== undefined ? 'url' : 'web_app';
      const target = b.callback_data ?? b.url ?? b.web_app!.url;
      let style = b.style;
      if (!style && (b.web_app || /^(✅|▶️ Включить|Да, )/.test(b.text))) style = b.web_app ? 'primary' : 'success';
      if (!style && /^(🗑 Да|⛔ Да|🚫 Да|⏸ Выключить)/.test(b.text)) style = 'danger';
      const icon = icons && b.icon_custom_emoji_id && /^\d+$/.test(b.icon_custom_emoji_id) ? `<tg-emoji emoji-id="${b.icon_custom_emoji_id}">✨</tg-emoji> ` : '';
      html += `<tg-button type="${type}" ${type === 'callback_data' ? 'data' : 'url'}="${attrEsc(target)}"${style ? ' style="' + style + '"' : ''}>${icon}${esc(b.text)}</tg-button>`;
    }
    html += '</tg-button-row>';
  }
  return html;
};
function richHtml(text: string, markup: unknown, icons = true, banner = false, heading = true): string | null {
  const rows = richRows(markup, icons);
  if (!rows || !text || text.length > 3800 || /<\/?(?:pre|blockquote)(?:\s|>)/i.test(text)) return null;
  // Telegram не рисует привычные пустые строки между отдельными <p>.
  // Оставляем исходные переносы внутри абзаца как <br><br>.
  const title = heading ? text.match(/^<b>([^<>]+)<\/b>\n\n+/) : null;
  const body = title ? text.slice(title[0].length) : text;
  const paras = (title ? '<h2>' + title[1] + '</h2>' : '') + '<p>' + body.replace(/\n/g,'<br>') + '</p>';
  return (banner ? `<img src="${APP}img/og.jpg"/>` : '') + paras + rows;
}
async function richSend(chatId: number, msgId: number | null, text: string, markup: unknown, banner = false, heading = true) {
  const rich = richHtml(text, markup, true, banner, heading);
  if (!rich) return null;
  const send = (html: string) => tg(msgId ? 'editMessageText' : 'sendRichMessage', {
    chat_id: chatId, ...(msgId ? { message_id: msgId, reply_markup: { inline_keyboard: [] } } : {}), rich_message: { html }
  });
  let r = await send(rich);
  if (r?.ok || /not modified/i.test(String(r?.description))) return r;
  // Если ограничены эмодзи или Telegram не загрузил картинку — тот же экран без них.
  if (r && (banner || rich.includes('<tg-emoji'))) {
    const simple = richHtml(text, markup, false, false, heading);
    if (simple && simple !== rich) r = await send(simple);
  }
  return r;
}
// Рисуем динамическое изображение прямо в редактируемом RichMessage.
// Внешний файл прикладывается к multipart; никаких промежуточных сообщений.
async function richCardEdit(chatId:number, mid:number, text:string, markup:unknown, png?:Uint8Array|null, fileName='P2Pro.png'):Promise<boolean> {
  const html=richHtml(text,markup,true,false,false);
  if(png && html) {
    try {
      const fd=new FormData();
      fd.append('chat_id',String(chatId));fd.append('message_id',String(mid));
      fd.append('reply_markup',JSON.stringify({inline_keyboard:[]}));
      fd.append('rich_message',JSON.stringify({
        html:'<img src="tg://photo?id=card"/>'+html,
        media:[{id:'card',media:{type:'photo',media:'attach://card'}}]
      }));
      fd.append('card',new Blob([png],{type:'image/png'}),fileName);
      const r=await fetch(`https://api.telegram.org/bot${TOKEN}/editMessageText`,{method:'POST',body:fd}).then(x=>x.json()).catch(()=>null);
      if(r?.ok || /not modified/i.test(String(r?.description))) return true;
      console.error('rich card edit',r?.description);
    }catch(e){console.error('rich card',e);}
  }
  // Если клиент/сервер не принял картинку, сохранить хотя бы текст и новые
  // кнопки в том же сообщении; старую карточку не удаляем и новую не посылаем.
  const r=await richSend(chatId,mid,text,markup,false,false);
  return !!r?.ok || /not modified/i.test(String(r?.description));
}
async function show(chatId: number, msgId: number | null, text: string, markup: unknown) {
  const body = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) };
  if (markup) {
    const r = await richSend(chatId, msgId, text, markup);
    if (r?.ok || /not modified/i.test(r?.description ?? '')) return;
  }
  if (msgId) {
    const r = await tg('editMessageText', { ...body, message_id: msgId });
    if (r?.ok || /not modified/.test(r?.description ?? '')) return;
  }
  if (msgId && markup) {
    const r = await richSend(chatId, null, text, markup);
    if (r?.ok) return;
  }
  await tg('sendMessage', body);
}

type Campaign = { title:string; enabled:boolean; starts_at:string|null; ends_at:string|null; rm:number; ry:number; m:number; y:number; updated_at:string };
async function campaignRead(): Promise<Campaign> {
  const { data,error } = await admin.from('pro_campaign').select('*').eq('singleton',true).single();
  if (error || !data) throw new Error('Раздел акций не подключён к базе');
  return data as Campaign;
}
async function campaignChange(act: 'campaign_save'|'campaign_toggle', body:Record<string,unknown>): Promise<Campaign> {
      const cur = await campaignRead();
      if (typeof body.updated_at !== 'string' || body.updated_at !== cur.updated_at) throw new Error('Настройки изменились. Обновите раздел.');
      const now = new Date();
      let patch: Record<string, unknown> = {};
      if (act === 'campaign_save') {
        if (cur.enabled) throw new Error('Сначала выключите акцию, чтобы изменить настройки');
        const title = String(body.title ?? '').trim();
        if (!title || title.length > 80) throw new Error('Название — от 1 до 80 символов');
        const parseDate = (v: unknown) => {
          if (v === null || v === '') return null;
          if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v) || !Number.isFinite(Date.parse(v))) throw new Error('Проверьте даты акции');
          return new Date(v).toISOString();
        };
        const starts_at = parseDate(body.starts_at), ends_at = parseDate(body.ends_at);
        if (starts_at && ends_at && Date.parse(starts_at) >= Date.parse(ends_at)) throw new Error('Окончание должно быть позже начала');
        patch = { title, starts_at, ends_at, enabled: false };
        for (const [k, max] of Object.entries({ rm: RUB.m, ry: RUB.y, m: STARS.m, y: STARS.y })) {
          const v = body[k];
          if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) throw new Error('Цена должна быть целым числом от 1 до обычной цены');
          patch[k] = v;
        }
      } else {
        if (typeof body.enabled !== 'boolean') throw new Error('Неверный статус акции');
        if (body.enabled) {
          const start = cur.starts_at || now.toISOString();
          if (!cur.ends_at || Date.parse(cur.ends_at) <= Math.max(now.getTime(), Date.parse(start))) throw new Error('Укажите будущее время окончания акции');
          if (cur.rm === RUB.m && cur.ry === RUB.y && cur.m === STARS.m && cur.y === STARS.y) throw new Error('Укажите хотя бы одну цену со скидкой');
          patch = { enabled: true, starts_at: start };
        } else patch = { enabled: false };
      }
      const { data, error } = await admin.from('pro_campaign').update({ ...patch, updated_at: now.toISOString() }).eq('singleton', true).eq('updated_at', cur.updated_at).select('*').maybeSingle();
      if (error || !data) throw new Error('Не удалось сохранить. Обновите раздел.');
      return data as Campaign;
}

const CA_BASE = { rm:490, ry:3990, m:350, y:2650 };
const caDate = (d: string|null) => d ? new Date(d).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}) + ' МСК' : 'не задано';
const caStatus = (c:Campaign) => !c.enabled ? '⚪ Выключена' : Date.parse(c.ends_at || '') <= Date.now() ? '⌛ Завершена' : Date.parse(c.starts_at || '') > Date.now() ? '🕓 Запланирована' : '🟢 Действует';
const caPrices = (c:Campaign) => `<b>Рубли · СБП, карта, крипта</b>\nМесяц: <b>${c.rm} ₽</b> · год: <b>${c.ry} ₽</b>\n<b>Telegram Stars</b>\nМесяц: <b>${c.m} ⭐</b> · год: <b>${c.y} ⭐</b>`;
function campaignPanel(c:Campaign) {
  const edit = c.enabled ? [] : [
    [adminBtn('✏️ Название','ca:edit:title')],
    [adminBtn('₽ Цены','ca:edit:rub','primary'),adminBtn('⭐ Цены','ca:edit:stars','primary')],
    [adminBtn('⚡ Быстрая скидка','ca:pct')],
    [adminBtn('🕐 Начало','ca:edit:start'),adminBtn('🏁 Окончание','ca:edit:end')],
  ];
  return { text: `<b>🏷 Акции PRO</b>\n\n${esc(c.title)} · <b>${caStatus(c)}</b>\n\n${caPrices(c)}\n\nНачало: ${c.starts_at ? caDate(c.starts_at) : 'с момента включения'}\nОкончание: ${caDate(c.ends_at)}\n\n${c.enabled ? 'Чтобы изменить цены, сначала выключите акцию.' : 'Настройки сохраняются без запуска. Включение — только с подтверждением.'}\n\nПри оплате применяется меньшая из общей и персональной цен. Комиссия платёжки может прибавляться отдельно. Уже созданные счета и подписки сохраняются.`,
    markup:kb([...edit,[adminBtn(c.enabled?'⏸ Выключить акцию':'▶️ Включить акцию','ca:confirm',c.enabled?'danger':'success')],[adminBtn('🔄 Обновить','ca'),adminBtn('‹ Меню','m')]]) };
}
const CA_HINTS: Record<string,string> = {
 title:'Пришлите название акции (до 80 символов).',
 rub:'Пришлите две цены в рублях через пробел: месяц и год. Например: <code>299 2990</code>.',
 stars:'Пришлите две цены в звёздах через пробел: месяц и год. Например: <code>250 1900</code>.',
 start:'Пришлите дату и время по Москве: <code>28.12.2026 10:00</code>. Или <code>сейчас</code> — начнётся при включении.',
 end:'Пришлите дату и время окончания по Москве: <code>08.01.2027 00:00</code>.',
 percent:'Пришлите процент скидки от 1 до 90. Он применяется отдельно к каждой из четырёх обычных цен.'
};
function caParseMsk(text:string): string | null {
  const m=text.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})$/);
  if (!m) throw new Error('Формат: ДД.ММ.ГГГГ ЧЧ:ММ');
  const iso=`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00`;
  const at=Date.parse(iso+'+03:00');
  if (!Number.isFinite(at) || new Date(at+10800000).toISOString().slice(0,19)!==iso) throw new Error('Проверьте дату и время');
  return new Date(at).toISOString();
}
function caDiscount(p:number) {
  if (!Number.isInteger(p)||p<1||p>90) throw new Error('Скидка — от 1 до 90%');
  return Object.fromEntries(Object.entries(CA_BASE).map(([k,v])=>[k,Math.max(1,Math.round(v*(100-p)/100))]));
}
async function campaignSaveDraft(c:Campaign, patch:Record<string,unknown>) {
  return campaignChange('campaign_save',{...c,...patch,updated_at:c.updated_at});
}
async function campaignCallback(chatId:number,msgId:number|null,a:string,b:string) {
  if (chatId!==ADMIN_ID) return;
  const panel=(c:Campaign)=>{const v=campaignPanel(c);return show(chatId,msgId,v.text,v.markup);};
  const c=await campaignRead();
  // Закрытие/смена экрана отменяет старое подтверждение включения.
  if(a!=='yes') await stSet('ca_confirm',null);
  if (!a) return panel(c);
  if (a==='edit') {
    if (c.enabled) throw new Error('Сначала выключите акцию');
    if (!CA_HINTS[b]) throw new Error('Неизвестный параметр');
    await stSet('await',{kind:'ca',key:b,version:c.updated_at,at:Date.now()});
    return show(chatId,msgId,`<b>✏️ Настройка акции</b>\n\n${CA_HINTS[b]}\n\nСохранение не включает акцию.`,kb([[adminBtn('Отмена','ca')]]));
  }
  if (a==='pct') {
    if(c.enabled) throw new Error('Сначала выключите акцию');
    return show(chatId,msgId,'<b>⚡ Быстрая скидка</b>\n\nПроцент рассчитывается от обычных цен. Акция останется выключенной.',kb([
      [10,20,25].map(n=>adminBtn('−'+n+'%',`ca:discount:${n}`)),
      [30,40,50].map(n=>adminBtn('−'+n+'%',`ca:discount:${n}`)),
      [adminBtn('Свой процент','ca:edit:percent')],[adminBtn('‹ Назад','ca')]
    ]));
  }
  if(a==='discount') {
    if(c.enabled) throw new Error('Сначала выключите акцию');
    return panel(await campaignSaveDraft(c,caDiscount(Number(b))));
  }
  if(a==='confirm') {
    const nonce=crypto.randomUUID().slice(0,12), enabled=!c.enabled;
    await stSet('ca_confirm',{nonce,enabled,version:c.updated_at,at:Date.now()});
    return show(chatId,msgId,`<b>${enabled?'Включить общую акцию?':'Выключить общую акцию?'}</b>\n\n${enabled?caPrices(c)+'\n\nОкончание: '+caDate(c.ends_at)+'\nЦены будут доступны всем в заданный период.':'Новые счета будут по обычным или персональным ценам.'}\n\nПодтвердите действие.`,kb([[adminBtn(enabled?'✅ Подтверждаю включение':'⏸ Подтверждаю отключение','ca:yes:'+nonce,enabled?'success':'danger')],[adminBtn('Отмена','ca')]]));
  }
  if(a==='yes') {
    const d=await stGet<{nonce:string;enabled:boolean;version:string;at:number}|null>('ca_confirm',null);
    if(!d||d.nonce!==b||Date.now()-d.at>5*60e3||d.version!==c.updated_at) throw new Error('Подтверждение устарело. Откройте раздел снова.');
    const taken=await stTake<typeof d>('ca_confirm');
    if(!taken||taken.nonce!==b) throw new Error('Подтверждение уже использовано');
    return panel(await campaignChange('campaign_toggle',{enabled:d.enabled,updated_at:d.version}));
  }
  return panel(c);
}
async function campaignInput(chatId:number,text:string,key:string,version?:string) {
  try {
    const c=await campaignRead();
    if(c.enabled || c.updated_at!==version) { await stSet('await',null); throw new Error('Настройки изменились. Откройте акцию заново.'); }
    let patch:Record<string,unknown>={};
    if(key==='title') patch={title:text};
    else if(key==='rub'||key==='stars') {
      const t=text.trim().split(/\s+/);
      if(t.length!==2||!t.every(x=>/^\d+$/.test(x))) throw new Error('Нужны две целые цены через пробел');
      patch=key==='rub'?{rm:Number(t[0]),ry:Number(t[1])}:{m:Number(t[0]),y:Number(t[1])};
    } else if(key==='start') patch={starts_at:/^(сейчас|now|-)$/i.test(text.trim())?null:caParseMsk(text)};
    else if(key==='end') patch={ends_at:caParseMsk(text)};
    else if(key==='percent') patch=caDiscount(Number(text.trim().replace(/%$/,'')));
    else throw new Error('Неизвестный параметр');
    const saved=await campaignSaveDraft(c,patch);await stSet('await',null);
    const v=campaignPanel(saved);return show(chatId,null,'✅ Настройки сохранены. Акция выключена.\n\n'+v.text,v.markup);
  }catch(e){return show(chatId,null,'⚠️ '+esc(String((e as Error)?.message??e))+'\n\n'+(CA_HINTS[key]??''),kb([[adminBtn('Отмена','ca')]]));}
}

/* ---------- Личная реферальная программа (отдельно от партнёров каналов) ---------- */
type RFConfig={enabled:boolean;pro_days:number;pct:number;updated_at:string};
type RFStats={invited:number;verified:number;registered:number;days:number;payers:number;rub:number;stars:number;held_rub:number;held_stars:number;paid_rub:number;paid_stars:number};
const RF_ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rfLink=(code:string)=>'https://t.me/P2ProAppBot?start=r_'+code.slice(0,10);
const rfRub=(v:number)=>Number(v).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
const rfStars=(v:number)=>Number(v).toLocaleString('ru-RU')+' ⭐';
async function rfConfig():Promise<RFConfig|null>{
  const {data,error}=await admin.from('referral_config').select('enabled,pro_days,pct,updated_at').eq('singleton',true).maybeSingle();
  if(error) {console.error('referral config',error.code);return null;}
  return data as RFConfig|null;
}
// The invite feature itself is shown only when the owner enables it.
async function rfEnabled(){
  return (await rfConfig())?.enabled === true;
}
async function rfRpc<T>(name:string,args:Record<string,unknown>={}):Promise<T>{
  const {data,error}=await admin.rpc(name,args);
  if(error)throw new Error(error.message||'Ошибка сервера');
  return data as T;
}
// Only events after the feature was requested; previous test registrations are not replayed.
const RF_NOTIFY_SINCE='2026-12-27T23:51:53.000Z';
type RFEvent={key:string;tg:number;at:string;text:string};
let rfNoticeRunning=false;
let rfNoticeLast=0;
async function rfNotifyOnce(event:RFEvent){
  const key='rfn:'+event.key;
  // The mute preference and claim are stored server-side. The unique key gives one winner
  // even when separate bot invocations reconcile or deliver the same event simultaneously.
  const muted=await admin.from('bot_state').select('value').eq('key','rfmute:'+event.tg).maybeSingle();
  if(muted.error)throw new Error('referral notify preferences');
  const claim=await admin.from('bot_state').insert({key,value:{state:muted.data?.value===true?'muted':'claimed'}});
  if(claim.error?.code==='23505')return;
  if(claim.error)throw new Error('referral notify claim');
  if(muted.data?.value===true)return;
  const r=await tg('sendMessage',{chat_id:event.tg,text:event.text,parse_mode:'HTML',reply_markup:kb([[{text:'🎁 Мои рефералы',callback_data:'my:ref'}]])});
  if(r?.ok){await stSet(key,{state:'sent'});return;}
  // Explicit Telegram rate limit/server rejection: known not delivered, retry on a subsequent tick.
  // A lost network response is ambiguous; retain the claim rather than risk a duplicate.
  if(r?.ok===false && (r.error_code===429 || Number(r.error_code)>=500)){await admin.from('bot_state').delete().eq('key',key);return;}
  await stSet(key,{state:r?'rejected':'unknown'});
}
async function rfNotify(){
  if(rfNoticeRunning||Date.now()-rfNoticeLast<5000)return;
  rfNoticeRunning=true;rfNoticeLast=Date.now();
  try{
    const since=new Date(Math.max(Date.parse(RF_NOTIFY_SINCE),Date.now()-7*DAY)).toISOString();
    type Invite={referee_tg:number;referrer_tg:number;verified_at:string|null;granted_at:string|null;pro_days:number};
    type Comm={source:string;payment_id:string;referrer_tg:number;currency:string;commission:number;paid_at:string};
    const [verified,registered,commissions]=await Promise.all([
      rowsAll<Invite>('referral_invites','referee_tg,referrer_tg,verified_at,granted_at,pro_days','referee_tg',q=>q.gte('verified_at',since)),
      rowsAll<Invite>('referral_invites','referee_tg,referrer_tg,verified_at,granted_at,pro_days','referee_tg',q=>q.gte('granted_at',since)),
      rowsAll<Comm>('referral_commissions','source,payment_id,referrer_tg,currency,commission,paid_at','payment_id',q=>q.gte('paid_at',since).is('reversed_at',null).gt('commission',0).order('source'))
    ]);
    const events:RFEvent[]=[
      ...verified.map(x=>({key:'verify:'+x.referee_tg,tg:Number(x.referrer_tg),at:x.verified_at!,text:'👥 <b>По вашей ссылке пришёл новый друг!</b>\n\nОн прошёл проверку. После регистрации в P2Pro приглашение будет засчитано.'})),
      ...registered.map(x=>({key:'register:'+x.referee_tg,tg:Number(x.referrer_tg),at:x.granted_at!,text:`🎉 <b>Новый реферал зарегистрировался!</b>\n\n${x.pro_days>0?`Вам начислено <b>+${x.pro_days} дн. PRO</b>.`:'Приглашение засчитано.'}`})),
      ...commissions.map(x=>({key:'pay:'+x.source+':'+x.payment_id,tg:Number(x.referrer_tg),at:x.paid_at,text:`💸 <b>Ваш реферал оформил PRO!</b>\n\nНачислено: <b>+${x.currency==='stars'?rfStars(x.commission):rfRub(x.commission)}</b>. Вознаграждение станет доступно через 7 дней после оплаты.`}))
    ];
    // Chronological processing, only recipient's own aggregate and no invitee identifying details.
    events.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
    for(const ev of events)try{await rfNotifyOnce(ev);}catch(e){console.error('referral notice',String(e));}
  }finally{rfNoticeRunning=false;}
}
async function rfReconcile(){
  await rfRpc('referral_reconcile').catch(e=>console.error('referral reconcile',String(e)));
  background(rfNotify().catch(e=>console.error('referral notify',String(e))));
}
async function rfHash(code:string,salt:string){
  const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(salt+':'+code));
  return Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('');
}
function rfCaptchaSvg(code:string){
  const rand=(n:number)=>crypto.getRandomValues(new Uint32Array(1))[0]%n;
  let dots='',letters='',lines='';
  for(let i=0;i<190;i++) dots+=`<circle cx="${rand(540)}" cy="${rand(180)}" r="${1+rand(3)}" fill="${i%2?'#F2B54B':'#778392'}" opacity=".23"/>`;
  for(let i=0;i<code.length;i++){const x=50+78*i+rand(10),y=112+rand(29)-14,angle=rand(35)-17;
    letters+=`<text x="${x}" y="${y}" text-anchor="middle" transform="rotate(${angle} ${x} ${y})" font-family="JetBrains Mono" font-weight="600" font-size="75" fill="${i%2?'#F2B54B':'#E3E9F0'}">${code[i]}</text>`;}
  for(let i=0;i<6;i++)lines+=`<path d="M0 ${20+rand(140)} Q270 ${rand(180)} 540 ${20+rand(140)}" stroke="${i%2?'#E4AB45':'#798393'}" stroke-width="2.5" opacity=".64" fill="none"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="180" viewBox="0 0 540 180"><rect width="540" height="180" rx="14" fill="#141921"/>${dots}${letters}${lines}</svg>`;
}
async function rfSendCaptcha(tgId:number,linkCode:string,answer:string){
  const r=await renderer();
  const png=new r.Resvg(rfCaptchaSvg(answer),{font:{fontBuffers:r.fonts,defaultFontFamily:'JetBrains Mono',loadSystemFonts:false}}).render().asPng();
  const fd=new FormData();
  fd.append('chat_id',String(tgId));
  fd.append('photo',new Blob([png],{type:'image/png'}),'P2Pro-verification.png');
  fd.append('caption','🛡 Подтвердите, что вы человек.\n\nВведите 6 символов с картинки одним сообщением. Регистр букв не важен. Код действует 10 минут, 5 попыток.');
  fd.append('reply_markup',JSON.stringify(kb([[{text:'🔄 Новая капча',callback_data:'rfc:'+linkCode}]])));
  const out=await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`,{method:'POST',body:fd,signal:AbortSignal.timeout(15000)}).then(r=>r.json()).catch(()=>null);
  if(!out?.ok)throw new Error('captcha photo');
}
async function rfStart(tgId:number,linkCode:string):Promise<boolean>{
  if(!Number.isSafeInteger(tgId)||tgId<=0||!(/^(?:[a-f0-9]{10}|[a-f0-9]{32})$/).test(linkCode))return false;
  // Old full URLs stay valid. Resolve short aliases to the same canonical code before CAPTCHA/attribution.
  if(linkCode.length===10){
    try{const full=await rfRpc<string|null>('referral_resolve',{p_code:linkCode});if(!full||!(/^[a-f0-9]{32}$/).test(full))return false;linkCode=full;}
    catch(e){console.error('referral short code',e);return false;}
  }
  const ans=Array.from(crypto.getRandomValues(new Uint8Array(6)),v=>RF_ALPHABET[v%RF_ALPHABET.length]).join('');
  const salt=crypto.randomUUID().replace(/-/g,'');
  const hash=await rfHash(ans,salt);
  let result:string;
  try{result=await rfRpc<string>('referral_begin',{p_tg:tgId,p_code:linkCode,p_hash:hash,p_salt:salt});}
  catch(e){console.error('referral begin',e);return false;}
  if(result==='ignored'||result==='verified'||result==='first_link')return false;
  if(result==='challenge'){
    try{await rfSendCaptcha(tgId,linkCode,ans);}
    catch(e){console.error('referral captcha upload',e);await tg('sendMessage',{chat_id:tgId,text:'Не удалось загрузить проверку. Через 30 секунд попробуйте снова.',reply_markup:kb([[{text:'🔄 Повторить',callback_data:'rfc:'+linkCode}]])});}
  } else {
    const txt=result==='limited'?'Лимит попыток исчерпан. Повторите проверку позже (до одного часа).':result==='recent'?'Капча уже отправлена. Введите код с последней картинки.':'Срок приглашения истёк. Можно пользоваться P2Pro без бонуса.';
    await send(tgId,txt,result==='expired');
  }
  return true;
}
async function rfAnswer(msg:Msg):Promise<boolean>{
  if(!msg.from||msg.chat.id!==msg.from.id||!msg.text||msg.text.startsWith('/'))return false;
  const tgId=msg.from.id,code=msg.text.replace(/\s/g,'').toUpperCase();
  if(!/^[A-Z2-9]{6}$/.test(code))return false;
  const {data,error}=await admin.from('referral_invites').select('challenge_salt,verified_at').eq('referee_tg',tgId).maybeSingle();
  if(error||!data?.challenge_salt||data.verified_at)return false;
  const result=await rfRpc<string>('referral_verify',{p_tg:tgId,p_hash:await rfHash(code,data.challenge_salt),p_salt:data.challenge_salt});
  if(result==='ok'){
    await send(tgId,'✅ Проверка пройдена. Откройте P2Pro и зарегистрируйтесь, чтобы приглашение засчиталось.',false);
    if(SUB_GATE&&!await isSubscribed(tgId))await subPrompt(tgId,msg.from.first_name??'');
    else await sendWelcome(tgId,tgId,msg.from.first_name??'');
    background(rfReconcile());
  }else if(result==='wrong')await send(tgId,'⛔ Код неверный. Попробуйте ещё раз.',false);
  else if(result==='limited')await send(tgId,'Лимит попыток исчерпан. Вернитесь к ссылке приглашения позже.',false);
  else if(result==='expired')await send(tgId,'Код устарел. Нажмите «Новая капча» под изображением.',false);
  else return false;
  return true;
}
async function rfCabinet(tgId:number,mid:number|undefined,mode='home'){
  const c=await rfConfig();
  const present=(text:string,rows:Btn[][])=>menuScreen(tgId,mid,text,rows);
  const back:Btn[]=[{text:'‹ К рефералам',callback_data:'my:ref'}];
  if(!c)return present('Реферальная программа пока недоступна.',[]);
  const code=await rfRpc<string|null>('referral_link',{p_tg:tgId});
  if(!code)return present(c.enabled?'Сначала откройте P2Pro и зарегистрируйтесь. После этого получите личную ссылку.':'Реферальная программа пока выключена.',c.enabled?[[appBtn()]]:[]);
  if(mode==='mute'||mode==='unmute'){await stSet('rfmute:'+tgId,mode==='mute');mode='balance';}
  // Old buttons and /ref still allow participants to see earned balances, but never advertise or expose an invite while paused.
  if(!c.enabled && (mode==='link'||mode==='rules')) mode='home';
  const link=rfLink(code);
  const share:Btn={text:'📤 Пригласить друга',style:'primary',url:'https://t.me/share/url?url='+encodeURIComponent(link)+'&text='+encodeURIComponent('P2Pro — калькулятор и дневник P2P-сделок')};
  if(mode==='link')return present(`🔗 <b>Ваша ссылка</b>\n\nНажмите на ссылку, чтобы скопировать её, или отправьте другу кнопкой ниже.\n\n<code>${link}</code>`,[...(c.enabled?[[share]]:[]),back]);
  if(mode==='rules'){
    const example=rfRub(300*Number(c.pct)/100);
    return present(`ℹ️ <b>Как это работает?</b>\n\n1. Отправьте другу свою ссылку.\n2. Друг должен быть новым пользователем, пройти проверку и открыть P2Pro.\n3. После регистрации вам начислится <b>+${c.pro_days} дн. PRO</b>.\n\nЕсли друг приобретёт PRO, вы получите <b>${c.pct}% от стоимости подписки</b>. Например, с оплаты 300 ₽ вам начислится ${example}.\n\nВознаграждение становится доступно через 7 дней. Для выплаты обратитесь в поддержку. Комиссия платёжной системы не учитывается; Stars округляются вниз. Возвраты отменяют начисления. Условия фиксируются при первом переходе друга.`,[back]);
  }
  await rfReconcile();
  const s=await rfRpc<RFStats>('referral_stats',{p_tg:tgId});
  const readyR=Number(s.rub)-Number(s.held_rub)-Number(s.paid_rub),readyS=Number(s.stars)-Number(s.held_stars)-Number(s.paid_stars);
  const avail=`${rfRub(Math.max(0,readyR))} · ${rfStars(Math.max(0,readyS))}`;
  if(mode==='balance'){const muted=await stGet<boolean>('rfmute:'+tgId,false);return present(`💰 <b>Мои вознаграждения</b>\n\n<b>К выплате сейчас</b>\n<b>${avail}</b>\n\nВсего заработано: ${rfRub(s.rub)} · ${rfStars(s.stars)}\nВ ожидании (7 дней): ${rfRub(s.held_rub)} · ${rfStars(s.held_stars)}\nУже выплачено: ${rfRub(s.paid_rub)} · ${rfStars(s.paid_stars)}${readyR<0||readyS<0?'\nСумма скорректирована после возврата оплаты.':''}\n\n<b>Приглашения</b>\nПерешли: ${s.invited}\nЗарегистрировались: ${s.registered}\nОформили PRO: ${s.payers}\n\nДля выплаты напишите в поддержку.`,[[{text:'💬 Запросить выплату',url:SUPPORT,style:'primary'}],[{text:muted?'🔕 Включить уведомления':'🔔 Отключить уведомления',callback_data:muted?'my:ref:unmute':'my:ref:mute'}],[{text:'🔄 Обновить',callback_data:'my:ref:balance'}],back]);}
  const benefits=c.enabled?`🎁 <b>+${c.pro_days} дн. PRO</b> за каждого нового зарегистрированного друга\n💸 <b>${c.pct}%</b> от его покупок PRO.`:'Приём новых приглашений приостановлен. Уже заработанные бонусы сохраняются.';
  return present(`🎁 <b>${c.enabled?'Приглашайте друзей':'Реферальные вознаграждения'}</b>\n\n${benefits}\n\n<b>Ваши результаты</b>\n👥 Зарегистрировались: <b>${s.registered}</b>\n⭐ Получено PRO: <b>+${s.days} дн.</b>\n💰 Доступно к выплате: <b>${avail}</b>`,[
    ...(c.enabled?[[share]]:[]),
    ...(c.enabled?[
      [{text:'🔗 Моя ссылка',callback_data:'my:ref:link'},{text:'💰 Баланс',callback_data:'my:ref:balance'}],
      [{text:'ℹ️ Как это работает',callback_data:'my:ref:rules'},{text:'🔄 Обновить',callback_data:'my:ref'}]
    ]:[
      [{text:'💰 Баланс',callback_data:'my:ref:balance'},{text:'🔄 Обновить',callback_data:'my:ref'}]
    ])
  ]);
}
async function rfAdminView(chat:number,mid:number|null){
  const c=await rfConfig();
  if(!c)return show(chat,mid,'Реферальная система пока недоступна.',toMenu());
  await rfReconcile();
  const [l,i,v,r,p,q]=await Promise.all([
    admin.from('referral_links').select('tg_id',{count:'exact',head:true}),
    admin.from('referral_invites').select('referee_tg',{count:'exact',head:true}),
    admin.from('referral_invites').select('referee_tg',{count:'exact',head:true}).not('verified_at','is',null),
    admin.from('referral_invites').select('referee_tg',{count:'exact',head:true}).not('registered_at','is',null),
    rowsAll<{currency:string;commission:number;reversed_at:string|null}>('referral_commissions','currency,commission,reversed_at','payment_id'),
    rowsAll<{currency:string;amount:number}>('referral_payouts','currency,amount','request_id')
  ]);
  if([l,i,v,r].some(x=>x.error))throw new Error('Не удалось получить статистику');
  const sum=(arr:{currency:string;commission?:number;amount?:number;reversed_at?:string|null}[],cur:string)=>arr.filter(x=>x.currency===cur&&!x.reversed_at).reduce((a,x)=>a+Number(x.commission??x.amount??0),0);
  return show(chat,mid,`🎁 <b>Реферальная программа</b>\n\nСтатус: <b>${c.enabled?'🟢 Включена':'⚪ Выключена'}</b>\nБонус: <b>${c.pro_days} дней PRO</b> за нового зарегистрированного друга\nКомиссия: <b>${c.pct}%</b> от оплат друга\nКапча обязательна · ожидание выплаты 7 дней\n\nСсылок: ${l.count??0}\nПереходов: ${i.count??0}\nПроверены: ${v.count??0}\nРегистраций: ${r.count??0}\nНачислено: ${rfRub(sum(p,'rub'))} · ${rfStars(sum(p,'stars'))}\nВыплачено: ${rfRub(sum(q,'rub'))} · ${rfStars(sum(q,'stars'))}\n\nИзменения применяются к новым приглашениям. Старая партнёрка отдельно; деньги не переводятся автоматически.`,kb([
    [adminBtn('✏️ Бонус и процент','rf:cfg','primary')],
    [adminBtn('👥 Рефереры','rf:list:0'),adminBtn('🔎 Поиск по Telegram ID','rf:find')],
    [adminBtn('💸 Учесть ручную выплату','rf:payout')],
    [adminBtn(c.enabled?'⏸ Выключить':'▶️ Включить программу','rf:toggle',c.enabled?'danger':'success')],
    [adminBtn('🔄 Обновить','rf'),adminBtn('‹ Меню','m')]
  ]));
}
async function rfAdminPerson(chat:number,mid:number|null,id:number){
  const {data}=await admin.from('referral_links').select('tg_id').eq('tg_id',id).maybeSingle();
  if(!data)return show(chat,mid,'Реферер не найден.',kb([[adminBtn('‹ Назад','rf')]]));
  await rfReconcile();const s=await rfRpc<RFStats>('referral_stats',{p_tg:id});
  return show(chat,mid,`👤 <b>Реферер ${id}</b>\n\nПереходов: ${s.invited} · проверены: ${s.verified}\nРегистрации: ${s.registered} · оплатили: ${s.payers}\nНачислено дней PRO: ${s.days}\nНачислено: ${rfRub(s.rub)} / ${rfStars(s.stars)}\nОжидает: ${rfRub(s.held_rub)} / ${rfStars(s.held_stars)}\nВыплачено: ${rfRub(s.paid_rub)} / ${rfStars(s.paid_stars)}\nК выплате: <b>${rfRub(Math.max(0,s.rub-s.held_rub-s.paid_rub))} / ${rfStars(Math.max(0,s.stars-s.held_stars-s.paid_stars))}</b>`,kb([[adminBtn('💸 Учесть выплату','rf:payout')],[adminBtn('‹ Назад','rf')]]));
}
async function rfAdminCallback(chat:number,mid:number|null,a:string,b:string){
  if(chat!==ADMIN_ID)throw new Error('Только владелец');
  if(a!=='yes')await stSet('rf_confirm',null);
  const c=await rfConfig();if(!c)throw new Error('Недоступно');
  if(a==='cfg'||a==='find'||a==='payout'){
    await stSet('await',{kind:'rf',key:a,version:c.updated_at,at:Date.now()});
    const text=a==='cfg'?'Пришлите два числа: дни PRO (0–30) и процент (0–50). Например <code>3 10</code>.':a==='find'?'Пришлите числовой Telegram ID реферера.':'Только после фактически выполненной ручной выплаты. Пришлите <code>TelegramID сумма rub</code> или <code>TelegramID сумма stars</code>. Например <code>123456789 50 rub</code>.';
    return show(chat,mid,text,kb([[adminBtn('Отмена','rf')]]));
  }
  if(a==='list'){
    const page=Math.max(0,Math.min(1000,Math.floor(Number(b)||0)));
    const {data,error}=await admin.from('referral_links').select('tg_id').order('tg_id').range(page*10,page*10+10);
    if(error)throw new Error('Ошибка списка');
    const arr=(data??[]).slice(0,10),rows:Btn[][]=[];
    for(const x of arr){const s=await rfRpc<RFStats>('referral_stats',{p_tg:x.tg_id});rows.push([adminBtn(`${x.tg_id} · ${s.registered} рег. · ${rfRub(s.rub)}`,'rf:who:'+x.tg_id)]);}
    const nav:Btn[]=[];if(page>0)nav.push(adminBtn('‹','rf:list:'+(page-1)));if((data??[]).length>10)nav.push(adminBtn('›','rf:list:'+(page+1)));if(nav.length)rows.push(nav);
    rows.push([adminBtn('‹ Назад','rf')]);return show(chat,mid,'<b>Рефереры</b>\n\n'+(arr.length?'Выберите аккаунт.':'Пока нет рефереров.'),kb(rows));
  }
  if(a==='who'&&/^\d{1,15}$/.test(b))return rfAdminPerson(chat,mid,Number(b));
  if(a==='toggle'){
    const nonce=crypto.randomUUID().slice(0,8);
    await stSet('rf_confirm',{kind:'toggle',nonce,version:c.updated_at,enabled:!c.enabled,exp:Date.now()+5*60000});
    return show(chat,mid,`<b>${c.enabled?'Выключить':'Включить'} реферальную программу?</b>\n\n${c.enabled?'Новые приглашения больше не принимаются; уже заработанное сохраняется.':`Начисления: ${c.pro_days} дн. PRO и ${c.pct}% от оплат, все новые приглашения с капчей.`}`,kb([[adminBtn('Подтвердить','rf:yes:'+nonce,c.enabled?'danger':'success')],[adminBtn('Отмена','rf')]]));
  }
  if(a==='yes'){
    const v=await stTake<{kind:string;nonce:string;version?:string;enabled?:boolean;tg?:number;amount?:number;currency?:string;request?:string;exp:number}>('rf_confirm');
    if(!v||v.nonce!==b||Date.now()>v.exp)throw new Error('Подтверждение устарело');
    if(v.kind==='toggle'){
      const {data,error}=await admin.from('referral_config').update({enabled:v.enabled,updated_at:new Date().toISOString()}).eq('singleton',true).eq('updated_at',v.version).select('singleton').maybeSingle();
      if(error||!data)throw new Error('Настройки изменились, откройте меню снова');
    }else if(v.kind==='payout'){
      await rfReconcile();await rfRpc('referral_record_payout',{p_tg:v.tg,p_currency:v.currency,p_amount:v.amount,p_request:v.request});
    }else throw new Error('Неизвестное действие');
  }
  return rfAdminView(chat,mid);
}
async function rfAdminInput(chat:number,text:string,key:string,version?:string){
  if(chat!==ADMIN_ID)throw new Error('Только владелец');
  const parts=text.trim().split(/\s+/);
  if(key==='cfg'){
    const d=Number(parts[0]),p=Number(parts[1]?.replace(',','.').replace(/%$/,''));
    if(parts.length!==2||!Number.isInteger(d)||d<0||d>30||!Number.isFinite(p)||p<0||p>50||Math.abs(p*100-Math.round(p*100))>1e-7)return show(chat,null,'Введите дни (0–30) и процент (0–50), например <code>3 10</code>.',kb([[adminBtn('Отмена','rf')]]));
    const {data,error}=await admin.from('referral_config').update({pro_days:d,pct:p,updated_at:new Date().toISOString()}).eq('singleton',true).eq('updated_at',version).select('singleton').maybeSingle();
    if(error||!data)throw new Error('Настройки изменились, откройте меню снова');
    await stSet('await',null);return rfAdminView(chat,null);
  }
  if(key==='find'){
    if(parts.length!==1||!/^\d{1,15}$/.test(parts[0]))return show(chat,null,'Введите числовой Telegram ID.',kb([[adminBtn('Отмена','rf')]]));
    await stSet('await',null);return rfAdminPerson(chat,null,Number(parts[0]));
  }
  if(key==='payout'){
    const tgId=Number(parts[0]),amount=Number(parts[1]?.replace(',','.')),currency=parts[2]?.toLowerCase();
    if(parts.length!==3||!Number.isSafeInteger(tgId)||tgId<=0||!Number.isFinite(amount)||amount<=0||amount>1e9||Math.abs(amount*100-Math.round(amount*100))>1e-7||!['rub','stars'].includes(currency)||currency==='stars'&&!Number.isInteger(amount))return show(chat,null,'Формат: <code>TelegramID сумма rub</code> или <code>TelegramID сумма stars</code>.',kb([[adminBtn('Отмена','rf')]]));
    await rfReconcile();const s=await rfRpc<RFStats>('referral_stats',{p_tg:tgId});
    if(amount>(currency==='rub'?s.rub-s.held_rub-s.paid_rub:s.stars-s.held_stars-s.paid_stars)+1e-7)return show(chat,null,'Сумма превышает доступный к выплате остаток.',kb([[adminBtn('Отмена','rf')]]));
    const nonce=crypto.randomUUID().slice(0,8),request=crypto.randomUUID();
    await stSet('await',null);await stSet('rf_confirm',{kind:'payout',nonce,tg:tgId,amount,currency,request,exp:Date.now()+5*60000});
    return show(chat,null,`Записать уже выполненную ручную выплату <b>${currency==='rub'?rfRub(amount):rfStars(amount)}</b> рефереру <code>${tgId}</code>?\n\nЭто только запись в учёте, не перевод денег.`,kb([[adminBtn('✅ Подтвердить учёт','rf:yes:'+nonce,'success')],[adminBtn('Отмена','rf')]]));
  }
}

/* ---------- Расширенная админка Telegram: те же данные и операции, что на сайте ---------- */
// Этот префикс обрабатывается только в личном чате владельца. Подтверждения живут 5 минут,
// одноразовые, привязаны к конкретному действию и не принимаются из старых карточек.
type PaDraft = { nonce?: string; act: string; args: Record<string, unknown>; back: string; exp: number };
const PA_PAGE = 8;
const paBtn = (text: string, a: string, style?: Btn['style']) => adminBtn(text, 'pa:' + a, style);
const paNum = (n: unknown) => (+Number(n || 0)).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
const paMoney = (rub: number, stars: number) => paNum(rub) + ' ₽ · ' + paNum(stars) + ' ⭐';
const paLimit = (v: unknown, n = 80) => esc(String(v ?? '').slice(0, n));
function paPage(n: number, total: number) {
  const max = Math.max(0, Math.ceil(total / PA_PAGE) - 1);
  return Math.min(max, Math.max(0, Number.isFinite(n) ? Math.trunc(n) : 0));
}
function paNav(prefix: string, page: number, total: number): Btn[] {
  return [paBtn('‹', prefix + ':' + Math.max(0, page - 1)), adminBtn((page + 1) + '/' + Math.max(1, Math.ceil(total / PA_PAGE)), 'nop'), paBtn('›', prefix + ':' + (page + 1))];
}
const paStatsMenu = () => ({ text: '<b>📊 Статистика и аналитика</b>\n\nПоказатели проекта, выручка, воронка по источникам и использование функций.', markup: kb([
  [paBtn('📈 Сводка','dash','primary'), adminBtn('📊 Текущая статистика','st')], [paBtn('🧭 Воронка','growth:30'), paBtn('🧩 Функции','usage')], [paBtn('💳 Оплаты','pays:all:0')], [adminBtn('‹ Меню','m')]
]) });
const paFeatures: Record<string,string> = { rate:'Курс USDT', day:'Мой день', month:'Мой месяц', pro:'Мой PRO', useful:'Полезное', subask:'Подписка на канал', subok:'Подписались на канал', calc:'Калькулятор', hist:'История', stats:'Аналитика', tools:'Инструменты', prof:'Профиль', save:'Сохранение сделки', csv:'Экспорт Excel', fdx:'Fraudex', bl:'Чёрный список', cal:'Календарь' };
async function paUsage() {
  type R = { day: string; feature: string; user_id: string; cnt: number };
  const since = mskDay(Date.now()-29*DAY), d7 = mskDay(Date.now()-6*DAY);
  const rows = await rowsAll<R>('feature_usage','day, feature, user_id, cnt','day',q=>q.gte('day',since).order('feature').order('user_id'));
  const all = new Set<string>(), week = new Set<string>();
  const f = new Map<string,{u7:Set<string>;u30:Set<string>;c7:number;c30:number}>();
  for (const r of rows) {
    all.add(r.user_id); if (r.day >= d7) week.add(r.user_id);
    const x = f.get(r.feature) ?? {u7:new Set<string>(),u30:new Set<string>(),c7:0,c30:0}; f.set(r.feature,x);
    x.u30.add(r.user_id); x.c30 += r.cnt;
    if (r.day >= d7) { x.u7.add(r.user_id); x.c7 += r.cnt; }
  }
  const lines = [...f].sort((a,b)=>b[1].u30.size-a[1].u30.size).slice(0,20).map(([k,x])=>paLimit(paFeatures[k]??k,40)+': '+x.u7.size+' / '+x.u30.size+' чел. · '+paNum(x.c7)+' / '+paNum(x.c30)+' раз');
  const bot = await botClicks().catch(()=>[]);
  return '<b>🧩 Использование функций</b>\n\nАктивных: '+week.size+' за 7 дн. · '+all.size+' за 30 дн.\n\n<b>Приложение · 7 / 30 дней</b>\n'+(lines.join('\n')||'Нет данных')+'\n\n<b>Кнопки бота · 7 / 30 дней</b>\n'+(bot.map(x=>paLimit(paFeatures[x.k]??x.k,40)+': '+x.u7+' / '+x.u30+' чел. · '+paNum(x.c7)+' / '+paNum(x.c30)+' раз').join('\n')||'Нет данных');
}
async function paDash() {
  const d=await adminDash(), m=d.money;
  return '<b>📈 Сводка P2Pro</b>\n\n<b>Сегодня (МСК)</b>\nРегистрации: '+d.today.signups+' · запуски бота: '+(d.today.starts??'—')+'\nАктивных: '+d.today.active+' · трейдеров: '+d.today.traders+'\nСделок: '+d.today.trades+' · пробных: '+d.today.trials+'\n\n<b>Пользователи и подписки</b>\nВсего: '+d.users.total+' · Telegram: '+d.users.tg+' · блок: '+d.users.banned+'\nНовых: '+d.users.d7+' за 7 дн. · '+d.users.d30+' за 30 дн.\nPRO: '+d.pro.now+' · пробных активных: '+d.pro.trialActive+'\nПробных за всё время: '+d.trials.total+' · конверсия в оплату: '+d.trials.converted+'\nСделок всего: '+d.trades.total+' · за 7 дн.: '+d.trades.d7+'\n\n<b>Выручка · число оплат</b>\n'+[['Сегодня',m.today],['7 дней',m.week],['30 дней',m.month],['Всё время',m.total]].map(([k,x])=>String(k)+': '+paMoney((x as typeof m.total).rub,(x as typeof m.total).stars)+' · '+(x as typeof m.total).n).join('\n');
}
async function paGrowth(days: number) {
  const d = await adminGrowth([7,30,90].includes(days)?days:0), f=d.funnel;
  const lines = d.sources.slice(0,24).map(x=>paLimit(x.label,55)+': '+x.starts+' → '+x.accounts+' → '+x.trade+' → '+x.trial+' → '+x.paid+' · '+paMoney(x.rub,x.stars));
  return '<b>🧭 Воронка · '+(days?days+' дн.':'всё время')+'</b>\n\nЗапуски: '+(f.starts??'—')+'\nАккаунты: '+f.accounts+'\nЗаписали сделки: '+f.trade+'\nПробные: '+f.trial+'\nПлательщики: '+f.paid+'\nВыручка: '+paMoney(f.rub,f.stars)+'\n\n<b>Источники</b>\nЗапуск → аккаунт → сделка → пробный → оплата\n'+(lines.join('\n')||'Нет данных')+(d.sources.length>24?'\nПоказаны 24 крупнейших источника.':'');
}
async function paUsers(filter='all',page=0) {
  const all=await adminUsers(), list=all.filter(u=>filter==='all'||filter==='banned'&&u.banned||filter==='pro'&&u.pro&&!u.banned||filter==='free'&&!u.pro&&!u.banned||filter==='paid'&&u.paid>0);
  page=paPage(page,list.length);
  const title:Record<string,string>={all:'Все',pro:'PRO',free:'Free',banned:'Заблокированы',paid:'Платили в рублях'};
  return {text:'<b>👥 Пользователи · '+(title[filter]??title.all)+'</b>\nВсего: '+list.length+'\n\nНажмите на карточку, чтобы управлять аккаунтом.',markup:kb([
    ...list.slice(page*PA_PAGE,(page+1)*PA_PAGE).map(u=>[adminBtn((u.banned?'🚫 ':u.pro?'⭐ ':'')+String(u.nick?'@'+u.nick:u.name).slice(0,30)+' · '+u.trades+' сделок','u:'+u.id)]),paNav('users:'+filter,page,list.length),
    [paBtn('Все','users:all:0'),paBtn('PRO','users:pro:0'),paBtn('Free','users:free:0')],[paBtn('Блок','users:banned:0'),paBtn('Платили ₽','users:paid:0')],[adminBtn('🔍 Поиск','fs'),adminBtn('‹ Пользователи','am:users')]
  ])};
}
function paPaymentKey(p:Pay) {
  let n=2166136261;
  for(const ch of JSON.stringify(p))n=Math.imul(n^ch.charCodeAt(0),16777619);
  return (n>>>0).toString(16).padStart(8,'0');
}
type PaPay = Pay & { refund?:boolean; invoice?:string; code?:string; paid?:string };
async function paPayments(filter='all', page=0, uid?:string) {
  const [subs,users,nicks] = await Promise.all([uid?subOf(uid).then(x=>x?[x]:[]):allSubs(),allUsers(),nicksMap()]);
  const names=new Map(users.map(x=>[x.id,nameOfU(x)]));
  const rows=subs.flatMap(s=>((s.payments??[]) as PaPay[]).map(p=>({p,uid:s.user_id}))).filter(x=>filter==='all'||payKind(x.p)===filter).sort((a,b)=>Date.parse(b.p.ts)-Date.parse(a.p.ts));
  page=paPage(page,rows.length);
  const list=rows.slice(page*PA_PAGE,(page+1)*PA_PAGE);
  const desc=list.map(x=>date(x.p.ts)+' · '+paLimit(nicks.get(x.uid)?.username?'@'+nicks.get(x.uid)?.username:names.get(x.uid)??'—',32)+'\n'+paLimit(METHOD_RU[x.p.method??'']??x.p.method??'—',20)+' · '+(payKind(x.p)==='free'?(x.p.days??0)+' дн.':paNum(x.p.amount)+(payKind(x.p)==='stars'?' ⭐':' ₽'))+(x.p.refund?' · возврат':'')+(x.p.period?' · '+(x.p.period==='y'?'год':'месяц'):''));
  const buttons: Btn[][] = list.map((x,j)=>[adminBtn('👤 '+String(names.get(x.uid)??'—').slice(0,30),'u:'+x.uid),...(uid&&payKind(x.p)!=='free'?[paBtn('🗑 Убрать','paydel:'+uid+':'+paPaymentKey(x.p),'danger')]:[])]);
  const nav = uid ? paNav('upays:'+uid,page,rows.length) : paNav('pays:'+filter,page,rows.length);
  return {text:'<b>💳 '+(uid?'Оплаты пользователя':'Оплаты P2Pro')+'</b>\nВсего записей: '+rows.length+'\n\n'+(desc.join('\n\n')||'Нет оплат'),markup:kb([
    ...buttons,nav,...(!uid?[[paBtn('Все','pays:all:0'),paBtn('₽','pays:rub:0'),paBtn('⭐','pays:stars:0'),paBtn('Подарки','pays:free:0')]]:[]),
    [uid?adminBtn('‹ Карточка','u:'+uid):paBtn('‹ Статистика','stats')]
  ])};
}
// Партнёрские ссылки для каналов — отдельная система, не пользовательская рефералка.
async function paPartners(page=0) {
  const d=await partnerData(); page=paPage(page,d.list.length);
  const list=d.list.slice(page*PA_PAGE,(page+1)*PA_PAGE);
  return {text:'<b>🤝 Партнёры P2Pro</b>\n\nВсего: '+d.list.length+' · активных: '+d.list.filter(x=>x.active).length+'\n\nПереходы, регистрации, оплаты и ручной учёт выплат. Это не общая реферальная программа.',markup:kb([
    ...list.map(p=>[paBtn((p.active?'🟢 ':'⚪ ')+(p.name||p.code).slice(0,38)+' · '+p.pct+'%','partner:'+p.code)]),
    paNav('partners',page,d.list.length),[paBtn('➕ Новый партнёр','pnew','primary')],[adminBtn('‹ Меню','m')]
  ])};
}
async function paPartner(code:string, tab='card', page=0) {
  const d=await partnerData(), p=d.list.find(x=>x.code===code); if(!p)throw new Error('Партнёр не найден');
  if(tab==='people') {
    const list=d.people.filter(x=>x.code===code).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
    page=paPage(page,list.length);
    return {text:'<b>👥 Приглашённые · '+paLimit(p.name||p.code)+'</b>\n\n'+(list.slice(page*PA_PAGE,(page+1)*PA_PAGE).map(x=>paLimit(x.nick?'@'+x.nick:x.label||String(x.tg),42)+' · '+date(x.at)+'\n'+(x.registered?'Зарегистрирован':'Только запуск')+(x.pro?' · PRO':'')+' · '+paMoney(x.rub,x.stars)).join('\n\n')||'Пока никого'),markup:kb([paNav('ppeople:'+code,page,list.length),[paBtn('‹ Партнёр','partner:'+code)]])};
  }
  if(tab==='payouts') {
    const list=d.pays.filter(x=>x.code===code).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));page=paPage(page,list.length);
    return {text:'<b>💸 Записи выплат · '+paLimit(p.name||p.code)+'</b>\n\n'+(list.slice(page*PA_PAGE,(page+1)*PA_PAGE).map(x=>date(x.at)+' · '+paNum(x.amount)+(x.cur==='stars'?' ⭐':' ₽')+(x.note?' · '+paLimit(x.note,90):'')).join('\n\n')||'Выплат пока нет'),markup:kb([
      ...list.slice(page*PA_PAGE,(page+1)*PA_PAGE).map(x=>[paBtn('🗑 Запись №'+x.id,'payoutdel:'+x.id+':'+code,'danger')]),paNav('ppayouts:'+code,page,list.length),
      [paBtn('➕ Учесть выплату','payout:'+code)],[paBtn('‹ Партнёр','partner:'+code)]
    ])};
  }
  return {text:'<b>🤝 '+paLimit(p.name||p.code)+'</b>\n\nКод: <code>'+esc(p.code)+'</code> · '+p.pct+'% · '+(p.active?'🟢 активен':'⚪ отключён')+'\nСсылка: <code>'+esc(p.link)+'</code>\n'+(p.note?'Заметка: '+paLimit(p.note,300)+'\n':'')+'Кабинет: '+(p.tg_id?'подключён · '+paLimit(p.tg_name||String(p.tg_id),64):'не подключён')+'\n\nПришли: '+p.joined+' · зарегистрировались: '+p.registered+'\nОплатили: '+p.payers+' · PRO: '+p.pro+'\nВыручка: '+paMoney(p.rub,p.stars)+'\nДоля: '+paMoney(p.shareRub,p.shareStars)+'\nВыплачено: '+paMoney(p.paidRub,p.paidStars)+'\n<b>К выплате: '+paMoney(Math.max(0,p.owedRub), Math.max(0,p.owedStars))+'</b>',markup:kb([
    [paBtn('✏️ Редактировать','pedit:'+code),paBtn(p.active?'⏸ Отключить':'▶️ Включить','ptoggle:'+code)],
    [paBtn('👥 Люди','ppeople:'+code+':0'),paBtn('💸 Учёт выплат','ppayouts:'+code+':0')],
    [paBtn('🔗 Ссылка на кабинет','pinvite:'+code)],...(p.tg_id?[[paBtn('Отключить кабинет','punlink:'+code,'danger')]]:[]),
    [paBtn('🗑 Удалить партнёра','pdelete:'+code,'danger')],[paBtn('‹ Партнёры','partners:0')]
  ])};
}
async function paUser(id:string) {
  const u=await adminUser(id);if(!u)throw new Error('Пользователь не найден');
  const m=u.more, lines=(u.trades??[]).slice(0,10).map(x=>date(x.ts)+' · '+paLimit(x.ex,24)+' / '+paLimit(x.bank,24)+' · '+paNum(x.sum)+' '+paLimit(x.cur,8)+' · прибыль '+paNum(x.profit));
  const totals=(x:Record<string,number>)=>Object.entries(x).map(([k,v])=>paNum(v)+' '+paLimit(k,8)).join(' · ')||'—';
  return {text:'<b>👤 '+paLimit(u.name,80)+'</b>\n\n'+(u.nick?'@'+paLimit(u.nick,32)+' · ':'')+'Сделок: '+u.tradeCount+'\nПрибыль: '+totals(u.profit)+'\n'+(u.trial?'Пробный: '+date(u.trial.started_at)+' — '+date(u.trial.ends_at)+'\n':'')+
    (m?'За 7 / 30 дней: '+m.n7+' / '+m.n30+'\nОборот: '+totals(m.turnover)+'\nАктивных дней: '+m.days+' · за 30 дней: '+m.days30+'\nСредняя прибыль: '+paNum(m.avg)+' '+paLimit(m.cur,8)+' · прибыльных '+m.plusPct+'%\nБиржи: '+m.ex.map(x=>paLimit(x.name,30)+' ('+x.n+')').join(', ')+'\nБанки: '+m.bank.map(x=>paLimit(x.name,30)+' ('+x.n+')').join(', ')+'\nИсточник: '+paLimit(m.source?.name??'—',80)+' · канал: '+(m.channel==null?'—':m.channel?'да':'нет')+'\nФункции: '+m.feats.map(x=>paLimit(paFeatures[x.name]??x.name,28)+' ('+x.n+')').join(', ')+'\nКнопки бота: '+Object.entries(m.clicks).map(([k,v])=>paLimit(paFeatures[k]??k,30)+' ('+v+')').join(', ')+'\n':'')+
    '\n<b>Последние сделки</b>\n'+(lines.join('\n')||'Нет записей'),markup:kb([
     [paBtn('💳 Все оплаты','upays:'+id+':0'),paBtn('💬 Сообщение','umsg:'+id)],
     [paBtn('🎁 Выдать любые дни','ugive:'+id),paBtn('💲 Цена ₽ / ⭐','uprice:'+id)],
     [adminBtn('‹ Карточка','u:'+id)]
    ])};
}
async function paUseful() {
  const c=await usefulCfg();
  return {text:'<b>📚 Полезное</b>\n\nРаздел '+(c.on?'включён':'выключен')+'\nКнопка: '+paLimit(c.btn,40)+'\nЗаголовок: '+paLimit(c.title,100)+'\nОписание: '+paLimit(c.intro,300)+'\n\nПроектов: '+c.items.length+' из 10',markup:kb([
    [paBtn(c.on?'⏸ Выключить':'▶️ Включить','utoggle')],[paBtn('✏️ Название и описание','uset'),paBtn('👀 Превью','upreview')],
    ...c.items.map((x,i)=>[paBtn((x.on?'🟢 ':'⚪ ')+x.name.slice(0,36),'uitem:'+i)]),...(c.items.length<10?[[paBtn('➕ Добавить','uadd','primary')]]:[]),[adminBtn('‹ Настройки','am:settings')]
  ])};
}
async function paUsefulItem(index:number) {
  const c=await usefulCfg(), x=c.items[index];if(!x)throw new Error('Проект не найден');
  return {text:'<b>'+paLimit(x.name,60)+'</b>\n\n'+paLimit(x.about,500)+'\nКнопка: '+paLimit(x.btn,40)+'\nСсылка: '+paLimit(x.url,256)+'\nСтатус: '+(x.on?'включён':'выключен'),markup:kb([
    [paBtn('✏️ Редактировать','uiedit:'+index),paBtn(x.on?'⏸ Выключить':'▶️ Включить','uitoggle:'+index)],
    [paBtn('↑ Выше','uimove:'+index+':-1'),paBtn('↓ Ниже','uimove:'+index+':1')],[paBtn('🗑 Удалить','uidel:'+index,'danger')],[paBtn('‹ Полезное','useful')]
  ])};
}
async function paBlList(status:string,page=0) {
  if(!['pending','approved','rejected','removed','all'].includes(status))status='pending';
  await blCols(); let q=admin.from('bl_reports').select(BL_COLS,{count:'exact'}).order('created_at',{ascending:false});
  if(status!=='all')q=q.eq('status',status);
  page=Math.max(0,Math.min(10000,Math.trunc(page)||0));const {data,error,count}=await q.range(page*PA_PAGE,(page+1)*PA_PAGE-1);
  if(error)throw error;
  const labels:Record<string,string>={pending:'На проверке',approved:'Одобрены',rejected:'Отклонены',removed:'Сняты',all:'Все'};
  return {text:'<b>🛡 Жалобы · '+labels[status]+'</b>\nВсего: '+(count??0)+'\n\nВыберите жалобу, чтобы проверить доказательства и историю.',markup:kb([
    ...(data??[]).map((r:BlRow)=>[paBtn('#'+r.id+' · '+r.shown.slice(0,32)+' · '+blKind(r).slice(0,20),'blcard:'+r.id)]),
    paNav('blist:'+status,page,count??0),[paBtn('На проверке','blist:pending:0'),paBtn('Одобрены','blist:approved:0')],[paBtn('Отклонены','blist:rejected:0'),paBtn('Сняты','blist:removed:0')],[paBtn('Все','blist:all:0'),adminBtn('‹ База','bl:m')]
  ])};
}
async function paBlCard(id:number) {
  const r=await blGet(id);if(!r)throw new Error('Жалоба не найдена');
  const rows:Btn[][]=[];
  if(r.proofs.length)rows.push([paBtn('📎 Доказательства ('+r.proofs.length+')','blproof:'+id)]);
  if(r.status==='pending')rows.push([paBtn('✅ Одобрить','bla:'+id,'success'),adminBtn('❌ Отклонить','bl:x:'+id,'danger')]);
  rows.push([adminBtn('✏️ Тип нарушения','bl:t:'+id)]);
  if(r.status==='approved') { rows.push([paBtn('🔄 Во Fraudex','blfdx:'+id)]); rows.push([paBtn('Снять из базы','blrem:'+id+':0','danger'),paBtn('Апелляция принята','blrem:'+id+':1','danger')]); }
  if(r.reporter)rows.push([paBtn('Сбросить предупреждения автора','blwarn:'+id)]);
  if(r.status==='approved'&&r.reporter&&!r.reward)rows.push([adminBtn('🎁 +3 дня','bl:r:'+id+':d3'),adminBtn('+7 дней','bl:r:'+id+':d7'),adminBtn('+30 дней','bl:r:'+id+':d30')],[adminBtn('−20%','bl:r:'+id+':p20'),adminBtn('−50%','bl:r:'+id+':p50'),adminBtn('Без награды','bl:r:'+id+':no')]);
  rows.push([adminBtn('‹ База','bl:m')]);
  return {text:(await blOwnerCard(r)).replace('Новая жалоба','Жалоба')+'\n\nСтатус: '+paLimit(r.status,16)+' · '+date(r.created_at)+(r.reason?'\nПричина: '+paLimit(r.reason,300):'')+(r.reward?'\nНаграда: '+paLimit(BL_REWARDS[r.reward]??r.reward):'')+(r.fdx?'\nFraudex: '+paLimit(r.fdx,130):''),markup:kb(rows)};
}
async function paConfirm(chat:number,mid:number|null,act:string,args:Record<string,unknown>,back:string,desc:string) {
  const nonce=crypto.randomUUID().replace(/-/g,'').slice(0,24);
  await stSet('pa:confirm',{nonce,act,args,back,exp:Date.now()+5*60e3} as PaDraft);
  return show(chat,mid,desc+'\n\n<b>Подтвердите действие.</b> Подтверждение действует 5 минут и только один раз.',kb([[paBtn('Подтвердить','yes:'+nonce,'danger'),paBtn('Отмена',back)]]));
}
async function paPrompt(chat:number,mid:number|null,key:string,a:string,desc:string,back:string,version?:string) {
  await stSet('await',{kind:'pa',key,version,a,back,at:Date.now()});
  return show(chat,mid,desc,kb([[paBtn('Отмена',back)]]));
}
// Прямые действия владельца после одноразового подтверждения. Не вызываются из публичного меню.
async function paApply(d:PaDraft):Promise<string> {
  const a=d.args, id=String(a.id??''), code=String(a.code??'');
  if(d.act==='pdelete') {const {error}=await admin.from('partners').delete().eq('code',code);if(error)throw error;return 'Партнёр удалён.';}
  if(d.act==='punlink') {const {data}=await admin.from('partners').select('tg_id').eq('code',code).maybeSingle();await partnerUnlink(code);if(data?.tg_id){await pcCommands(Number(data.tg_id),false);await tg('sendMessage',{chat_id:data.tg_id,text:'Кабинет партнёра P2Pro отключён владельцем.'});}return 'Кабинет отключён.';}
  if(d.act==='payout') {
    const {amount,cur,note}=a, val=r2(Number(amount));if(!(val>0)||val>1e7||!['rub','stars'].includes(String(cur))||(cur==='stars'&&!Number.isInteger(val)))throw new Error('Неверная сумма');
    const {error}=await admin.from('partner_payouts').insert({code,amount:val,cur,note:String(note??'').slice(0,200)});if(error)throw error;return 'Выплата учтена вручную, деньги не отправлялись.';
  }
  if(d.act==='payoutdel') {const {error}=await admin.from('partner_payouts').delete().eq('id',Number(id)).eq('code',code);if(error)throw error;return 'Запись выплаты удалена.';}
  if(d.act==='ugive'||d.act==='umsg'||d.act==='uprice') {
    const u=await userById(id);if(!u)throw new Error('Пользователь не найден');
    if(d.act==='ugive') {const r=await giveDays(u,Number(a.days));return 'PRO до '+date(r.until)+(r.notified?'. Уведомление отправлено.':'. Уведомление не доставлено.');}
    if(d.act==='uprice') {if(a.cur==='pct'){const r=await setDiscount(u,Number(a.m));return 'Скидка сохранена.'+(r.notified?' Уведомление отправлено.':'');}const r=await setPrice(u,Number(a.m),a.y?Number(a.y):undefined,a.cur==='rub'?'rub':'stars');return 'Цена сохранена.'+(r.notified?' Уведомление отправлено.':'');}
    return await notify(u.id,fmtText(String(a.text)),kb([[{text:'💬 Поддержка',url:SUPPORT}]]))?'Сообщение доставлено.':'Сообщение не доставлено.';
  }
  if(d.act==='paydel') {
    const {data:sb,error:se}=await admin.from('subscriptions').select('payments').eq('user_id',id).maybeSingle();if(se||!sb)throw new Error('Подписка не найдена');
    const list=(sb.payments??[]) as PaPay[], matches=list.filter(p=>JSON.stringify(p)===String(a.payment));
    if(matches.length!==1)throw new Error('История изменилась или запись неоднозначна; обновите список');
    const {data,error}=await admin.from('subscriptions').update({payments:list.filter(p=>JSON.stringify(p)!==String(a.payment))}).eq('user_id',id).eq('payments',JSON.stringify(list)).select('user_id');
    if(error||!data?.length)throw new Error('История изменилась; обновите список');
    return 'Запись убрана из истории. Деньги не возвращались, PRO без изменений.';
  }
  if(d.act==='bldecide') {await blDecide(Number(id),'approve');return 'Жалоба одобрена.';}
  if(d.act==='blrem') {const r=await blRemove(String(a.nick),a.appeal===true);return 'Снято жалоб: '+r.n+' · предупреждений: '+r.warned;}
  if(d.act==='blwarn') {const r=await blGet(Number(id));if(!r?.reporter)throw new Error('Автор не найден');await stSet('blw:'+r.reporter,{n:0,at:Date.now()});return 'Предупреждения сброшены.';}
  if(d.act==='blfdx') {const r=await blGet(Number(id));if(!r||r.status!=='approved')throw new Error('Жалоба не одобрена');return 'Fraudex: '+String(await fdxPush({...r,fdx:''}));}
  if(d.act==='bladd') {
    const fid=String(a.file??''), images:string[]=[];
    if(fid) {
      const file=await tg('getFile',{file_id:fid}); if(!file?.ok||!file.result?.file_path||Number(file.result.file_size??0)>2097152)throw new Error('Не удалось получить фото до 2 МБ');
      const path=String(file.result.file_path);if(!/^[a-zA-Z0-9_./-]+$/.test(path)||path.includes('..'))throw new Error('Неверный файл');
      const response=await fetch('https://api.telegram.org/file/bot'+TOKEN+'/'+path);if(!response.ok)throw new Error('Фото недоступно');
      const bytes=new Uint8Array(await response.arrayBuffer());if(bytes.length>2097152)throw new Error('Фото больше 2 МБ');
      let raw='';for(let i=0;i<bytes.length;i+=16000)raw+=String.fromCharCode(...bytes.slice(i,i+16000));images.push(btoa(raw));
    }
    const result=await blAdmin('bl_add',{nick:a.nick,kind:a.kind,kind_text:a.kindText,note:a.note,images});
    return 'Добавлено в базу. '+JSON.stringify(result).slice(0,180);
  }
  if(d.act==='uidel'||d.act==='uitoggle'||d.act==='uimove'||d.act==='utoggle'||d.act==='usefulsave') {
    const cfg=await usefulCfg();if(JSON.stringify(cfg)!==String(a.version))throw new Error('Настройки изменились, откройте заново');
    let next=structuredClone(cfg), i=Number(a.i);
    if(d.act==='utoggle')next.on=!next.on;
    else if(d.act==='usefulsave')next=usefulClean(a.cfg);
    else { if(!Number.isInteger(i)||!next.items[i])throw new Error('Проект не найден');
      if(d.act==='uidel')next.items.splice(i,1);
      else if(d.act==='uitoggle')next.items[i].on=!next.items[i].on;
      else {const j=i+Number(a.delta);if(j<0||j>=next.items.length)throw new Error('Нельзя переместить');[next.items[i],next.items[j]]=[next.items[j],next.items[i]];}
    }
    await stSet('useful',usefulClean(next));return 'Настройки сохранены.';
  }
  if(d.act==='partnersave'){if(a.expected){const {data}=await admin.from('partners').select('*').eq('code',code).maybeSingle();if(JSON.stringify(data)!==a.expected)throw new Error('Партнёр изменился, откройте заново');}await partnerSave(a);return 'Партнёр сохранён.';}
  throw new Error('Неизвестное действие');
}


async function paCallback(chat:number,mid:number|null,act:string,a:string,b:string) {
  // Additional gate: parent route already checks owner, and all state remains private.
  if(chat!==ADMIN_ID)throw new Error('Только в личном чате владельца');
  const view=(v:{text:string;markup:unknown})=>show(chat,mid,v.text,v.markup);
  const say=(t:string,rows:Btn[][])=>show(chat,mid,t,kb(rows));
  if(act==='yes') {
    if(!/^[a-f0-9]{24}$/.test(a))throw new Error('Неверное подтверждение');
    const old=await stGet<PaDraft|null>('pa:confirm',null);
    if(!old||old.nonce!==a||old.exp<Date.now())throw new Error('Подтверждение устарело или уже использовано');
    const d=await stTake<PaDraft>('pa:confirm');
    if(!d||d.nonce!==a||d.exp<Date.now())throw new Error('Подтверждение устарело или уже использовано');
    const result=await paApply(d);
    return say('✅ '+esc(result),[[paBtn('‹ Назад',d.back)],[adminBtn('‹ Меню','m')]]);
  }
  await stSet('pa:confirm',null);
  if(act==='stats')return view(paStatsMenu());
  if(act==='dash')return say(await paDash(),[[paBtn('🔄 Обновить','dash')],[paBtn('‹ Статистика','stats')]]);
  if(act==='usage')return say(await paUsage(),[[paBtn('🔄 Обновить','usage')],[paBtn('‹ Статистика','stats')]]);
  if(act==='growth')return say(await paGrowth(Number(a)),[[paBtn('7 дней','growth:7'),paBtn('30 дней','growth:30')],[paBtn('90 дней','growth:90'),paBtn('Всё время','growth:0')],[paBtn('‹ Статистика','stats')]]);
  if(act==='pays')return view(await paPayments(['all','free','rub','stars'].includes(a)?a:'all',Number(b)));
  if(act==='upays')return view(await paPayments('all',Number(b),a));
  if(act==='paydel') {
    // Здесь удаляется только тестовая запись истории, не настоящий платёж и не срок PRO.
    const s=await subOf(a), matches=((s?.payments??[]) as PaPay[]).filter(p=>paPaymentKey(p)===b), p=matches[0];
    if(matches.length!==1||!p||payKind(p)==='free')throw new Error('Запись оплаты не найдена');
    return paConfirm(chat,mid,'paydel',{id:a,payment:JSON.stringify(p)},'upays:'+a+':0','Убрать запись из истории?\nДата: '+mskTime(p.ts)+' МСК\nСумма: '+paNum(p.amount)+(payKind(p)==='stars'?' ⭐':' ₽')+(p.refund?' (возврат)':'')+'\nЭто не возврат денег. Выручка и данные партнёров изменятся; PRO останется без изменений.');
  }
  if(act==='user')return view(await paUser(a));
  if(act==='users')return view(await paUsers(['all','pro','free','banned','paid'].includes(a)?a:'all',Number(b)));
  if(act==='export') {
    const r=await usersExport();
    return say(r.sent?'✅ CSV отправлен вам в личный чат.':'⚠️ Telegram не принял файл. Попробуйте позже.',[[adminBtn('‹ Пользователи','am:users')]]);
  }
  if(act==='ugive'||act==='umsg'||act==='uprice') {
    const u=await userById(a);if(!u)throw new Error('Пользователь не найден');
    const t=act==='ugive'?'Пришлите число дней 1–3650.':act==='umsg'?'Пришлите текст личного сообщения (до 3500 знаков, **жирный** можно).':'Пришлите <code>rub 299 2990</code> (рубли), <code>stars 250 1900</code> (звёзды) или <code>pct 30</code> (скидка %).';
    return paPrompt(chat,mid,act,a,who(u)+'\n\n'+t,'user:'+a);
  }
  if(act==='partners')return view(await paPartners(Number(a)));
  if(act==='partner')return view(await paPartner(a));
  if(act==='ppeople'||act==='ppayouts')return view(await paPartner(a,act==='ppeople'?'people':'payouts',Number(b)));
  if(act==='pnew')return paPrompt(chat,mid,act,'','➕ Новый партнёр. Пришлите одним сообщением:\n<code>КОД | Название | Процент | Примечание</code>\nНапример <code>channel1 | Мой канал | 20 | Договорённость</code>.','partners:0');
  if(act==='pedit'||act==='ptoggle'||act==='pdelete'||act==='punlink'||act==='pinvite'||act==='payout') {
    if(!PCODE.test(a))throw new Error('Некорректный код');const {data:p}=await admin.from('partners').select('*').eq('code',a).maybeSingle() as {data:PRow|null};
    if(!p)throw new Error('Партнёр не найден');
    const back='partner:'+a;
    if(act==='pedit')return paPrompt(chat,mid,act,a,'✏️ Редактирование <b>'+paLimit(p.name||a)+'</b>\nПришлите <code>Название | Процент | Примечание</code>\nКод не меняется. Текущий процент: '+p.pct+'%.',back,JSON.stringify(p));
    if(act==='payout')return paPrompt(chat,mid,act,a,'Учесть уже совершённую выплату вручную. Денег бот не отправляет.\n<code>rub | 500 | Примечание</code> либо <code>stars | 100 | Примечание</code>.',back);
    if(act==='pinvite'){
      const link=await partnerInvite(a);
      return say('🔗 Одноразовая ссылка подключения кабинета партнёра:\n<code>'+esc(link)+'</code>\nПередайте её только этому партнёру.',[[{text:'Открыть приглашение',url:link}],[paBtn('‹ Партнёр',back)]]);
    }
    if(act==='ptoggle')return paConfirm(chat,mid,'partnersave',{...p,active:!p.active,expected:JSON.stringify(p)},back,'Изменить статус партнёра <b>'+paLimit(p.name||a)+'</b> на '+(!p.active?'активный':'выключенный')+'?');
    if(act==='pdelete')return paConfirm(chat,mid,act,{code:a},'partners:0','Удалить <b>'+paLimit(p.name||a)+'</b>? Связанные рефералы и записи выплат могут удалиться. Для временного отключения используйте паузу.');
    return paConfirm(chat,mid,act,{code:a},back,'Отключить Telegram-кабинет партнёра <b>'+paLimit(p.name||a)+'</b>? Он получит уведомление.');
  }
  if(act==='payoutdel'){
    const {data}=await admin.from('partner_payouts').select('*').eq('id',Number(a)).eq('code',b).maybeSingle() as {data:PPay|null};if(!data)throw new Error('Запись выплаты не найдена');
    return paConfirm(chat,mid,act,{id:a,code:b},'ppayouts:'+b+':0','Удалить запись о выплате №'+data.id+' · '+paNum(data.amount)+(data.cur==='stars'?' ⭐':' ₽')+'? Это изменит только учёт выплат.');
  }
  if(act==='useful')return view(await paUseful());
  if(act==='upreview'){const r=await usefulSend(chat);if(!r?.ok)throw new Error('Telegram не принял превью');return say('Превью отправлено ниже.',[[paBtn('‹ Полезное','useful')]]);}
  if(act==='uitem')return view(await paUsefulItem(Number(a)));
  if(['uset','uadd','uiedit','utoggle','uitoggle','uidel','uimove'].includes(act)){
    const c=await usefulCfg(), index=Number(a), x=c.items[index], ver=JSON.stringify(c);
    if(act==='uset')return paPrompt(chat,mid,act,'','Настройки раздела:\n<code>Заголовок | Текст кнопки | Описание</code>\nПустое описание можно оставить после последнего |.','useful',ver);
    if(act==='uadd'||act==='uiedit'){
      if(act==='uiedit'&&!x)throw new Error('Проект не найден');
      if(act==='uadd'&&c.items.length>=10)throw new Error('Не более 10 проектов');
      return paPrompt(chat,mid,act,a,'Пришлите:\n<code>Название | Текст кнопки | https://ссылка | Описание</code>',act==='uadd'?'useful':'uitem:'+a,ver);
    }
    if(act!=='utoggle'&&!x)throw new Error('Проект не найден');
    return paConfirm(chat,mid,act,{version:ver,i:index,delta:Number(b)},act==='uidel'||act==='utoggle'||act==='uimove'?'useful':'uitem:'+a,act==='uidel'?'Удалить проект <b>'+paLimit(x.name,60)+'</b>?':act==='utoggle'?'Изменить доступность раздела для пользователей?':act==='uimove'?'Переместить проект <b>'+paLimit(x.name,60)+'</b>?':'Изменить доступность проекта <b>'+paLimit(x.name,60)+'</b>?');
  }
  if(act==='blist')return view(await paBlList(a,Number(b)));
  if(act==='blcard')return view(await paBlCard(Number(a)));
  if(act==='blproof'){
    const r=await blGet(Number(a));if(!r)throw new Error('Жалоба не найдена');
    // Доказательства не публикуются и не раздаются по ссылкам: загружаем в личный чат владельца.
    let sent=0;for(const path of r.proofs.slice(0,3)){
      const bytes=await blDownload(path);if(!bytes)continue;
      const fd=new FormData();fd.append('chat_id',String(chat));fd.append('caption','Доказательство к жалобе №'+r.id);fd.append('document',new Blob([bytes]),'proof-'+(sent+1)+'.'+(path.endsWith('.png')?'png':path.endsWith('.webp')?'webp':'jpg'));
      const response=await fetch('https://api.telegram.org/bot'+TOKEN+'/sendDocument',{method:'POST',body:fd}).then(x=>x.json()).catch(()=>null);if(response?.ok)sent++;
    }
    return say('Доказательств отправлено: '+sent+' из '+r.proofs.length,[[paBtn('‹ Жалоба','blcard:'+a)]]);
  }
  if(act==='blsearch')return paPrompt(chat,mid,act,'','Пришлите ник или часть ника для поиска в общей базе.', 'blist:approved:0');
  if(act==='bladd')return paPrompt(chat,mid,act,'','Добавить в общую базу вручную:\n<code>Ник | Тип | Комментарий</code>\nТип: '+Object.entries(BL_KINDS).map(([k,v])=>'<code>'+esc(k)+'</code> — '+esc(v)).join('; ')+'\nДля other укажите своё описание в комментарии. Можно отправить фото со строкой в подписи.', 'blist:approved:0');
  if(['bla','blrem','blwarn','blfdx'].includes(act)){
    const r=await blGet(Number(a));if(!r)throw new Error('Жалоба не найдена');
    const back='blcard:'+a;
    if(act==='bla'){
      if(r.status!=='pending')throw new Error('Жалоба уже рассмотрена');
      return paConfirm(chat,mid,'bldecide',{id:a},back,'Одобрить жалобу №'+r.id+' на '+paLimit(r.shown,40)+'? Автор и пользователи с этим контрагентом могут получить уведомление.');
    }
    if(act==='blwarn'){if(!r.reporter)throw new Error('Автор не найден');return paConfirm(chat,mid,act,{id:a},back,'Сбросить предупреждения автора жалобы №'+r.id+'?');}
    if(r.status!=='approved')throw new Error('Жалоба не одобрена');
    if(act==='blfdx')return paConfirm(chat,mid,act,{id:a},back,'Повторить отправку одобренной жалобы №'+r.id+' в Fraudex?');
    return paConfirm(chat,mid,act,{id:a,nick:r.nick,appeal:b==='1'},back,'Снять <b>все</b> одобренные жалобы на '+paLimit(r.shown,40)+' из базы?'+(b==='1'?' Авторы получат предупреждения.':''));
  }
  if(act==='promonew')return paPrompt(chat,mid,act,'','Создать промокод без команды:\n<code>КОД ДНИ ЛИМИТ СРОК</code>\nНапример <code>NEWYEAR 7+15% 50 14</code>. Лимит и срок необязательны, для партнёров в конце <code>p:код</code>.','promos');
  if(act==='promos')return view(await promoList());
  if(act==='promouses'){
    const {data,error}=await admin.from('promo_uses').select('user_id, used_at').eq('code',a).order('used_at',{ascending:false}).limit(100);
    if(error)throw error;
    const users=await allUsers(), by=new Map(users.map(x=>[x.id,x])), nicks=await nicksMap(), page=paPage(Number(b),data?.length??0);
    const list=(data??[]).slice(page*PA_PAGE,(page+1)*PA_PAGE);
    return say('<b>🎟 Активации '+paLimit(a,32)+'</b>\n\n'+(list.map((x:{user_id:string;used_at:string})=>date(x.used_at)+' · '+paLimit(nicks.get(x.user_id)?.username?'@'+nicks.get(x.user_id)?.username:(by.has(x.user_id)?nameOfU(by.get(x.user_id)!):'—'),40)).join('\n')||'Пока нет'),[
      ...list.map((x:{user_id:string})=>[adminBtn('👤 Карточка','u:'+x.user_id)]),paNav('promouses:'+a,page,data?.length??0),[adminBtn('‹ Промокод','pc:'+a)]
    ]);
  }
  throw new Error('Неизвестный раздел');
}
type PaAwait={kind:string;at:number;key?:string;a?:string;back?:string;version?:string};
async function paInput(msg:Msg,aw:PaAwait) {
  const chat=msg.chat.id;if(chat!==ADMIN_ID||msg.from?.id!==ADMIN_ID)throw new Error('Только владелец');
  const med=msg as Msg&{caption?:string;photo?:{file_id:string;file_size?:number}[]};
  const text=(msg.text??med.caption??'').trim(), a=aw.a??'', key=aw.key??'', back=aw.back??'stats';
  const fields=text.split('|').map(v=>v.trim());const fail=(t:string)=>show(chat,null,'⚠️ '+esc(t)+'\nПришлите ещё раз или отмените ввод.',kb([[paBtn('Отмена',back)]]));
  if(!text)return fail('Нужен текст');
  let action=key,args:Record<string,unknown>={},desc='';
  if(key==='ugive'){const days=Number(text);if(!Number.isInteger(days)||days<1||days>3650)return fail('Дни от 1 до 3650');args={id:a,days};desc='Выдать PRO на '+days+' дней?';}
  else if(key==='umsg'){if(text.length>3500)return fail('Не более 3500 знаков');args={id:a,text};desc='Отправить выбранному пользователю?\n\n'+fmtText(text.slice(0,700))+(text.length>700?'\n(показан фрагмент)':'');}
  else if(key==='uprice'){const [cur,m0,y0]=text.split(/\s+/),m=Number(m0),y=y0?Number(y0):undefined;
    if(!['rub','stars','pct'].includes(cur)||!Number.isInteger(m)||m<1||m>(cur==='pct'?90:100000)||(y!=null&&(!Number.isInteger(y)||y<1||y>1000000)))return fail('Формат: rub 299 2990, stars 250 1900 или pct 30');
    args={id:a,cur,m,y};desc='Сохранить '+(cur==='pct'?'скидку '+m+'%':'цену '+m+(cur==='rub'?' ₽':' ⭐')+' / '+(y??'по пропорции'))+'?';
  }
  else if(key==='pnew'||key==='pedit'){
    const p0=key==='pnew'?null:JSON.parse(aw.version??'null') as PRow|null, code=key==='pnew'?(fields.shift()??'').toLowerCase():a, [name,pct0,note='']=fields,pctVal=Number(pct0);
    if(!PCODE.test(code)||!name||!pct0||!Number.isFinite(pctVal)||pctVal<0||pctVal>90)return fail('Введите код, название и процент 0–90');
    if(p0){const {data:p}=await admin.from('partners').select('*').eq('code',a).maybeSingle();if(JSON.stringify(p)!==aw.version)return fail('Партнёр изменился, откройте редактирование заново');}
    action='partnersave';args={code,name,pct:pctVal,note,active:p0?.active??true,create:key==='pnew',expected:aw.version};desc='Сохранить партнёра '+paLimit(name,60)+' · '+pctVal+'%? Прежняя партнёрская доля рассчитывается с действующим процентом.';
  }
  else if(key==='payout'){
    const [cur,amt,note='']=fields, amount=r2(Number(amt?.replace(',','.')));
    if(!['rub','stars'].includes(cur)||!(amount>0)||amount>1e7||(cur==='stars'&&!Number.isInteger(amount)))return fail('Формат: rub | 500 | заметка или stars | 100 | заметка');
    args={code:a,cur,amount,note};desc='Учесть уже совершённую выплату '+paNum(amount)+(cur==='stars'?' ⭐':' ₽')+' партнёру '+paLimit(a,24)+'? Реальные деньги не отправляются.';
  }
  else if(key==='uset'||key==='uadd'||key==='uiedit'){
    const c=await usefulCfg();if(JSON.stringify(c)!==aw.version)return fail('Настройки изменились, откройте форму заново');
    const next=structuredClone(c);
    if(key==='uset'){
      if(fields.length<2||!fields[0]||!fields[1])return fail('Укажите заголовок и текст кнопки');
      [next.title,next.btn]=fields;next.intro=fields[2]??'';
    }else{
      const [name,btn,url,about='']=fields;if(!name||!btn||!urlOk(url??''))return fail('Нужны название, текст кнопки и корректная HTTPS-ссылка');
      const i=Number(a);if(key==='uiedit'&&!next.items[i])return fail('Проект не найден');
      const item={name,btn,url,about,on:key==='uiedit'?next.items[i].on:true};if(key==='uadd'){if(next.items.length>=10)return fail('Не более 10 проектов');next.items.push(item);}else next.items[i]=item;
    }
    action='usefulsave';args={cfg:usefulClean(next),version:aw.version};desc='Сохранить изменения раздела «Полезное»?';
  }
  else if(key==='blsearch'){
    const q=blNick(text);if(!q)return fail('Укажите ник');
    const found=[...blSummary(await blApproved()).values()].filter(x=>x.nick.includes(q)).slice(0,20);
    const approved=await blApproved(found.map(x=>x.nick));await stSet('await',null);
    return show(chat,null,'<b>Результаты поиска</b>\n\n'+(found.map(x=>paLimit(x.shown,40)+' · '+x.n+' жал.').join('\n')||'Не найдено'),kb([
      ...found.flatMap(x=>{const r=approved.find(r=>r.nick===x.nick);return r?[[paBtn(x.shown.slice(0,40),'blcard:'+r.id)]]:[];}),[paBtn('🔍 Другой поиск','blsearch'),adminBtn('‹ База','bl:m')]
    ]));
  }
  else if(key==='bladd'){
    const [shown,kind,note='']=fields,nick=blNick(shown);
    if(!blOkNick(nick)||!(kind in BL_KINDS))return fail('Нужен корректный ник и тип из списка');
    if(!note.trim())return fail('Укажите причину добавления');
    const photo=med.photo?.[med.photo.length-1];if((photo?.file_size??0)>2097152)return fail('Фото должно быть до 2 МБ');
    args={nick:shown,kind,kindText:kind==='other'?note.slice(0,60):'',note,file:photo?.file_id};desc='Добавить '+paLimit(shown,40)+' в общую базу за «'+paLimit(BL_KINDS[kind],40)+'»? '+(photo?'Приложено фото. ':'Без вложения. ')+'Пользователи с этим контрагентом могут получить уведомление.';
  }
  else if(key==='promonew'){
    const result=await promoCreate(text.split(/\s+/));if(!result.startsWith('✅'))return show(chat,null,result,kb([[paBtn('Отмена','promos')]]));
    await stSet('await',null);return show(chat,null,result,kb([[adminBtn('‹ Промокоды','pl')]]));
  }
  else return fail('Неизвестная форма');
  if(['ugive','umsg','uprice'].includes(key)){const u=await userById(a);if(!u)return fail('Пользователь не найден');desc=who(u)+'\n\n'+desc;}
  await stSet('await',null);
  return paConfirm(chat,null,action,args,back,desc);
}

async function adminCallback(cq: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } }) {
  const chatId = cq.message?.chat.id ?? ADMIN_ID, msgId = cq.message?.message_id ?? null;
  if (chatId !== ADMIN_ID) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Откройте личный чат с ботом' }); return; }
  const [k, a = '', b = '', c = ''] = String(cq.data ?? '').split(':');
  let toastText = '';
  const view = async (v: { text: string; markup: unknown }) => show(chatId, msgId, v.text, v.markup);
  try {
    // Любая другая кнопка отменяет ожидание текста рассылки/поста: иначе следующий поиск по @нику стал бы рассылкой
    if (!['ba', 'cp', 'go', 'no', 'nop', 'sq'].includes(k)) await stSet('await', null);
    if(k!=='pa'&&k!=='nop')await stSet('pa:confirm',null);
    if (k !== 'rf') await stSet('rf_confirm',null);
    if (k === 'm') { await stSet('await', null); await stSet('ca_confirm',null); await show(chatId, msgId, ADMIN_HELP, MENU()); }
    else if (k === 'am') { await stSet('ca_confirm',null); await view(adminSection(a)); }
    else if (k === 'ca') await campaignCallback(chatId, msgId, a, b);
    else if (k === 'rf') await rfAdminCallback(chatId,msgId,a,b);
    else if (k === 'pa') await paCallback(chatId,msgId,a,b,c);

    else if (k === 'wa') {   // одноразовый вход в админку (сайт или приложение «P2Pro Админ»): 5 минут, один раз
      const code = adminCode();
      await stSet('wa:' + code, { exp: Date.now() + 5 * 60e3 });
      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `🖥 <b>Вход в админку</b>\n\nКод для веб-админки (нажмите — скопируется):\n<code>${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}</code>\n\nИли откройте на сайте кнопкой ниже. Код и ссылка одноразовые, действуют 5 минут. Никому их не пересылайте.`,
        reply_markup: kb([[{ text: '🖥 Открыть на сайте', url: `${APP}admin#k=${code}` }]]) });
      toastText = 'Ссылка отправлена';
    }
    else if (k === 'bl') toastText = await blCallback(chatId, msgId, a, b, c);
    else if (k === 'wl') await wlCallback(chatId, msgId, a, b);
    else if (k === 'hw') { toastText = 'Проверяю…'; await show(chatId, msgId, await healthText(), toMenu([{ text: '🔄 Проверить', callback_data: 'hw' }])); }
    else if (k === 'st') await show(chatId, msgId, await statsText(), toMenu([{ text: '🔄 Обновить', callback_data: 'st' }]));
    else if (k === 'l') await view(await listView(Number(a) || 0));
    else if (k === 'fs') await show(chatId, msgId, '🔍 Пришлите @ник, почту или Telegram id пользователя.', toMenu());
    // рассылка
    else if (k === 'bc') await view(await bcMenu());
    else if (k === 'ba' && a in AUD) {
      await stSet('await', { kind: 'bc', aud: a, at: Date.now() });
      await show(chatId, msgId, `📣 Рассылка <b>${AUD[a as Aud]}</b>.\n\nПришлите сообщение: текст, фото с подписью или видео. Я покажу, как оно выглядит, и спрошу подтверждение.\nПод сообщением будет кнопка P2Pro.`, toMenu([{ text: 'Отмена', callback_data: 'bc' }]));
    }
    // канал
    else if (k === 'ch') await view(await chMenu());
    else if (k === 'ap') { const ap = await stGet('autopost', { on: false, idx: 0, last: 0 }); await stSet('autopost', { ...ap, on: !ap.on }); toastText = ap.on ? 'Автопосты выключены' : 'Автопосты включены'; await view(await chMenu()); }
    else if (k === 'tip') toastText = await postTip(true) ? 'Совет опубликован' : 'Не удалось: дайте боту право публикации в канале';
    else if (k === 'cp') {
      await stSet('await', { kind: 'post', at: Date.now() });
      await show(chatId, msgId, `✍️ Пришлите пост для ${CHANNEL}: текст, фото с подписью или видео. Перед публикацией я спрошу подтверждение. Под постом будет кнопка «Открыть P2Pro».`, toMenu([{ text: 'Отмена', callback_data: 'ch' }]));
    }
    // отправка черновика рассылки или поста
    else if (k === 'go') {
      const d = await stTake<{ kind: string; aud?: Aud; chat: number; mid: number }>('draft');
      if (!d) toastText = 'Уже отправлено или отменено';
      else if (d.kind === 'post') {
        const r = await tg('copyMessage', { chat_id: CHANNEL, from_chat_id: d.chat, message_id: d.mid, reply_markup: kb([[{ text: '🚀 Открыть P2Pro', url: BOT_LINK }]]) });
        await show(chatId, msgId, r?.ok ? `✅ Пост опубликован в ${CHANNEL}.` : `⚠️ Не удалось опубликовать: дайте боту право «Публикация сообщений» в канале.`, toMenu([{ text: '📢 Канал', callback_data: 'ch' }]));
      } else {
        await show(chatId, msgId, `📣 Отправляю ${AUD[d.aud ?? 'all']}… Итог пришлю отдельным сообщением.`, toMenu());
        background(broadcast(d.chat, d.mid, d.aud ?? 'all'));
      }
    }
    else if (k === 'no') { await stTake('draft'); await stSet('await', null); await show(chatId, msgId, 'Отменено.', toMenu()); }
    // отложить черновик: спрашиваем время
    else if (k === 'sq') {
      if (!await stGet('draft', null)) toastText = 'Уже отправлено или отменено';
      else { await stSet('await', { kind: 'when', at: Date.now() }); await show(chatId, msgId, '⏰ Когда отправить? Пришлите время по Москве:\n<code>18:30</code> — сегодня (или завтра, если уже прошло)\n<code>25.10 10:00</code> — в этот день', kb([[{ text: 'Отмена', callback_data: 'no' }]])); }
    }
    else if (k === 'sl') await view(await schedList());
    else if (k === 'sx') { const list = await stGet<Sched[]>('sched', []); await stSet('sched', list.filter((s) => s.id !== a)); toastText = 'Отменено'; await view(await schedList()); }
    // курс в канал
    else if (k === 'rc') await view(await rcMenu());
    else if (k === 'rct' || k === 'rch') {
      const rp = await stGet<RatePost>('ratepost', RP_DEF), day = mskDay(Date.now()), hour = new Date(Date.now() + 3 * 3600e3).getUTCHours();
      if (k === 'rct') rp.on = !rp.on;
      else { const h = Number(a); rp.times = rp.times.includes(h) ? rp.times.filter((x) => x !== h) : [...rp.times, h]; }
      // Уже прошедшие сегодня часы не публикуем задним числом
      for (const h of rp.times) if (h <= hour && rp.done[h] !== day) rp.done[h] = day;
      await stSet('ratepost', rp); toastText = k === 'rct' ? (rp.on ? 'Автопубликация включена' : 'Автопубликация выключена') : 'Сохранено';
      await view(await rcMenu());
    }
    else if (k === 'rcp' || k === 'rcn') { toastText = 'Рисую карточку…'; background(selfCall({ rate_post: k === 'rcn' ? 'channel' : 'admin' })); }
    // утренний отчёт
    else if (k === 'rp') await view(await rpMenu());
    else if (k === 'rpt') { const rp = await stGet('report', { on: true, day: '' }); await stSet('report', { ...rp, on: !rp.on }); toastText = rp.on ? 'Отчёт выключен' : 'Отчёт включён'; await view(await rpMenu()); }
    else if (k === 'rpn') { toastText = 'Собираю отчёт…'; background(morningReport()); }
    // промокоды
    else if (k === 'pl') await view(await promoList());
    else if (k === 'pc') await view(await promoCard(a));
    else if (k === 'pt') { const { data: p } = await admin.from('promo_codes').select('active').eq('code', a).maybeSingle(); if (p) await admin.from('promo_codes').update({ active: !p.active }).eq('code', a); await view(await promoCard(a)); }
    else if (k === 'pd') await show(chatId, msgId, `Удалить промокод <b>${esc(a)}</b>? Уже выданные дни PRO у пользователей останутся.`, kb([[{ text: '🗑 Да, удалить', callback_data: `pdd:${a}` }, { text: 'Отмена', callback_data: `pc:${a}` }]]));
    else if (k === 'pdd') { await admin.from('promo_codes').delete().eq('code', a); toastText = 'Удалено'; await view(await promoList()); }
    // пользователь
    else if (['u', 'g', 'r', 'rr', 'b', 'bb', 'ub', 'pr', 'ps', 'px'].includes(k)) {
      const u = await userById(a);
      const page = Number(k === 'g' || k === 'ps' ? c : b) || 0;
      if (!u) toastText = 'Пользователь не найден';
      else if (k === 'u') await view(await cardView(u, page));
      else if (k === 'pr') await view(await priceView(u, page));
      else if (k === 'ps') { const r = await setDiscount(u, Number(b)); toastText = `Цена: ${r.m} ⭐ · ${r.rm} ₽`; const v = await cardView(u, page); await show(chatId, msgId, v.text + (r.notified ? '\n\n📨 Пользователю отправлено сообщение о новой цене.' : ''), v.markup); }
      else if (k === 'px') { await admin.from('custom_prices').delete().eq('user_id', u.id); toastText = 'Обычная цена'; await view(await cardView(u, page)); }
      else if (k === 'r') await show(chatId, msgId, `Забрать PRO у ${who(u)}?\nПользователю придёт сообщение с кнопкой поддержки.`,
        kb([[{ text: '⛔ Да, забрать', callback_data: `rr:${u.id}:${page}` }, { text: 'Отмена', callback_data: `u:${u.id}:${page}` }]]));
      else if (k === 'rr') { const r = await revokePro(u); toastText = r.was ? 'PRO отключён' : 'PRO уже не было'; const v = await cardView(u, page); await show(chatId, msgId, v.text + (r.was ? '\n' + noteOf(u, r.notified) : ''), v.markup); }
      else if (k === 'b') await show(chatId, msgId, `Заблокировать ${who(u)}?\nОн не сможет войти в P2Pro и получит сообщение с кнопкой поддержки. Данные сохранятся.`,
        kb([[{ text: '🚫 Да, заблокировать', callback_data: `bb:${u.id}:${page}` }, { text: 'Отмена', callback_data: `u:${u.id}:${page}` }]]));
      else if (k === 'bb' || k === 'ub') {
        const ok = await setBan(u, k === 'bb'); toastText = k === 'bb' ? 'Заблокирован' : 'Разблокирован';
        const v = await cardView((await userById(u.id)) ?? u, page); await show(chatId, msgId, v.text + '\n' + noteOf(u, ok), v.markup);
      } else {
        const days = Number(b);
        if (!Number.isInteger(days) || days < 1 || days > 3650) toastText = 'Неверное число дней';
        else { const r = await giveDays(u, days); toastText = `Выдано +${days} дн.`; const v = await cardView(u, page); await show(chatId, msgId, v.text + '\n' + noteOf(u, r.notified), v.markup); }
      }
    }
  } catch (e) {
    console.error('admin', e);
    toastText = String((e as Error)?.message ?? 'Ошибка сервера').slice(0, 180);
  }
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: toastText || undefined });
}

// Сообщение от владельца: черновик рассылки/поста, команда или поиск. false — пусть отвечает обычный бот
/* ---------- Копия набора эмодзи/стикеров под своим названием ---------- */
// /copypack <ссылка t.me/addemoji/... или имя набора> [название]. Бот создаёт такой же набор на владельца,
// с чистым названием без чужих подписей. Файлы берутся с серверов Telegram, ничего не скачивается
type StSticker = { file_id: string; is_animated?: boolean; is_video?: boolean; emoji?: string; needs_repainting?: boolean };
async function copyPack(chatId: number, src: string, title: string) {
  // Ссылка может прийти со слэшем на конце или с названием через «/»: …/ИМЯ/P2Pro
  const [from, glued = ''] = src.replace(/^https?:\/\/t\.me\/(addemoji|addstickers)\//i, '').replace(/[?#].*$/, '').split('/');
  title = title.replace(/^ИМЯ\s*/i, '') || glued;
  if (!/^\w{1,64}$/.test(from)) return show(chatId, null, 'Пришлите так: <code>/copypack https://t.me/addemoji/ИМЯ P2Pro</code>\nПоследнее слово — название нового набора.', toMenu());
  const set = await tg('getStickerSet', { name: from });
  if (!set?.ok) return show(chatId, null, `Не нашёл набор <code>${esc(from)}</code>: ${esc(set?.description ?? 'нет ответа')}`, toMenu());
  const st = set.result as { title: string; sticker_type: string; stickers: StSticker[] };
  const me = await tg('getMe', {}); const bot = me?.result?.username ?? 'P2ProAppBot';
  const base = (title || st.title).replace(/@\w+/g, '').trim().slice(0, 64) || 'P2Pro';
  const fmt = (x: StSticker) => x.is_animated ? 'animated' : x.is_video ? 'video' : 'static';
  const input = (x: StSticker) => ({ sticker: x.file_id, format: fmt(x), emoji_list: [x.emoji || '⭐'] });
  const list = st.stickers;
  // Имя набора должно заканчиваться на _by_<бот>; если занято — добавляем цифру
  let name = '', res: { ok?: boolean; description?: string } | null = null;
  for (let k = 0; k < 5; k++) {
    name = `${base.toLowerCase().replace(/[^a-z0-9]/g, '') || 'pack'}${k ? k + 1 : ''}_by_${bot}`.slice(0, 64);
    res = await tg('createNewStickerSet', { user_id: ADMIN_ID, name, title: base, sticker_type: st.sticker_type,
      ...(st.sticker_type === 'custom_emoji' && list.some((x) => x.needs_repainting) ? { needs_repainting: true } : {}), stickers: list.slice(0, 50).map(input) });
    if (res?.ok || !/occupied|already/i.test(res?.description ?? '')) break;
  }
  if (!res?.ok) return show(chatId, null, `Не получилось создать набор: ${esc(res?.description ?? 'нет ответа')}`, toMenu());
  let fail = 0;
  for (const x of list.slice(50)) { const r = await tg('addStickerToSet', { user_id: ADMIN_ID, name, sticker: input(x) }); if (!r?.ok) fail++; }
  const link = `https://t.me/${st.sticker_type === 'custom_emoji' ? 'addemoji' : 'addstickers'}/${name}`;
  return show(chatId, null, `✅ Набор «${esc(base)}» готов: ${list.length - fail} из ${list.length}.\n${link}`, kb([[{ text: '➕ Открыть набор', url: link }], [{ text: '‹ Меню', callback_data: 'm' }]]));
}

async function adminMessage(msg: Msg): Promise<boolean> {
  const chatId = msg.chat.id, text = (msg.text ?? '').trim();
  const view0 = (v: { text: string; markup: unknown }) => show(chatId, null, v.text, v.markup);
  if (text.startsWith('/start')) return false;
  try {
    const aw = await stGet<{ kind: string; aud?: Aud; at: number; id?: number; key?: string; version?:string; a?:string; back?:string } | null>('await', null);
    if(text.startsWith('/')){await stSet('pa:confirm',null);await stSet('rf_confirm',null);}
    if(aw?.kind==='pa'){
      if(Date.now()-aw.at<60*60e3&&!text.startsWith('/')){await paInput(msg,aw);return true;}
      await stSet('await',null);
    }
    if (aw?.kind === 'rf') {
      if (Date.now()-aw.at < 60*60e3 && !text.startsWith('/')) { await rfAdminInput(chatId,text,aw.key??'',aw.version);return true; }
      await stSet('await',null);
    }
    if (aw?.kind === 'ca') {
      if (Date.now()-aw.at < 60*60e3 && !text.startsWith('/')) {
        if (!text) { await show(chatId,null,'Пришлите текст параметра или нажмите «Отмена».',kb([[adminBtn('Отмена','ca')]])); return true; }
        await campaignInput(chatId,text,aw.key??'',aw.version);return true;
      }
      await stSet('await',null);
    }
    if ((aw?.kind === 'wlt' || aw?.kind === 'wlb') && Date.now() - aw.at < 60 * 60e3 && text && !text.startsWith('/')) { await wlSave(msg, aw); return true; }
    // Чёрный список: своя причина отказа или свой тип нарушения — текстом
    if ((aw?.kind === 'blr' || aw?.kind === 'blk') && aw.id && Date.now() - aw.at < 60 * 60e3 && text && !text.startsWith('/')) {
      await stSet('await', null);
      if (aw.kind === 'blr') { await blDecide(aw.id, 'reject', { reason: text }); await show(chatId, null, `❌ Жалоба №${aw.id} отклонена: ${esc(text.slice(0, 300))}. Автор получил уведомление.`, toMenu()); }
      else { await blSetKind(aw.id, 'other', text); await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `✏️ Жалоба №${aw.id}: тип — «${esc(text.slice(0, 60))}». Теперь одобрите или отклоните её:`, reply_markup: blKb(aw.id) }); }
      return true;
    }
    // Время для отложенной рассылки/поста
    if (aw?.kind === 'when' && Date.now() - aw.at < 60 * 60e3 && !text.startsWith('/')) {
      const at = parseWhen(text);
      if (!at) { await show(chatId, null, 'Не понял время. Пришлите так: <code>18:30</code> или <code>25.10 10:00</code> (по Москве, не дальше 60 дней).', kb([[{ text: 'Отмена', callback_data: 'no' }]])); return true; }
      await stSet('await', null);
      const d = await stTake<{ kind: string; aud?: Aud; chat: number; mid: number }>('draft');
      if (!d) { await show(chatId, null, 'Черновик уже отправлен или отменён.', toMenu()); return true; }
      const list = await stGet<Sched[]>('sched', []);
      list.push({ id: crypto.randomUUID().slice(0, 8), kind: d.kind, aud: d.aud, chat: d.chat, mid: d.mid, at });
      await stSet('sched', list);
      await show(chatId, null, `⏰ Запланировано на <b>${whenText(at)}</b>: ${d.kind === 'post' ? `пост в ${CHANNEL}` : `рассылка ${AUD[d.aud ?? 'all']}`}.\nНе удаляйте это сообщение из чата с ботом до отправки.`, kb([[{ text: '⏰ Запланировано', callback_data: 'sl' }, { text: '‹ Меню', callback_data: 'm' }]]));
      return true;
    }
    if (aw && ['bc','post'].includes(aw.kind) && Date.now() - aw.at < 60 * 60e3 && !text.startsWith('/')) {
      await stSet('await', null);
      await stSet('draft', { kind: aw.kind, aud: aw.aud, chat: chatId, mid: msg.message_id });
      const n = aw.kind === 'bc' ? (await recipients(aw.aud ?? 'all')).length : 0;
      await show(chatId, null, aw.kind === 'post' ? `Опубликовать это сообщение в ${CHANNEL}?` : `Отправить это сообщение <b>${AUD[aw.aud ?? 'all']}</b>? Получателей: <b>${n}</b>.`,
        kb([[{ text: aw.kind === 'post' ? '✅ Опубликовать' : `✅ Отправить (${n})`, callback_data: 'go' }], [{ text: '⏰ Запланировать', callback_data: 'sq' }, { text: 'Отмена', callback_data: 'no' }]]));
      return true;
    }
    if (!text) return false;
    const [cmd, a = '', b = ''] = text.split(/\s+/), args = text.split(/\s+/).slice(1);
    const c = cmd.toLowerCase().replace(/@\w+$/, '');
    if (c === '/refadmin') { await rfAdminView(chatId,null); return true; }
    if (c === '/basepost') { await blPost(chatId, true); return true; }
    if (c === '/health') { await show(chatId, null, await healthText(), toMenu([{ text: '🔄 Проверить', callback_data: 'hw' }])); return true; }
    if (c === '/month') {   // свои итоги прошлого месяца — посмотреть, как выглядит рассылка 1-го числа
      const { data: me } = await admin.from('tg_users').select('user_id').eq('tg_id', ADMIN_ID).maybeSingle();
      if (me) await monthSend(me.user_id, monthShift(mskDay(Date.now()).slice(0, 7), a === 'now' ? 0 : -1), true);
      return true;
    }
    if (c === '/copypack') { await copyPack(chatId, a, args.slice(1).join(' ')); return true; }
    if (c === '/admin') {
      await tg('setMyCommands', { scope: { type: 'chat', chat_id: ADMIN_ID }, commands: [
        { command: 'admin', description: 'Админ-панель' }, { command: 'campaign', description: 'Общие акции PRO' }, { command: 'adminhelp', description: 'Справочник команд' }, { command: 'stats', description: 'Статистика' }, { command: 'basepost', description: 'Пост-счётчик базы мошенников' }, { command: 'health', description: 'Сторож: всё ли работает' }, { command: 'month', description: 'Мои итоги прошлого месяца' },
        { command: 'user', description: 'Карточка: /user @ник' }, { command: 'give', description: 'Выдать PRO: /give @ник 30' },
        { command: 'revoke', description: 'Забрать PRO: /revoke @ник' }, { command: 'promo', description: 'Промокод: /promo КОД ДНИ' },
        { command: 'price', description: 'Цена в ⭐: /price @ник 250 1900' }, { command: 'pricerub', description: 'Цена в ₽: /pricerub @ник 350 2900' }, { command: 'refund', description: 'Возврат звёзд: /refund НОМЕР' }, { command: 'cancel', description: 'Отменить рассылку/пост' }, { command: 'start', description: 'Открыть P2Pro' } ] });
      await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть P2Pro' }, { command: 'itogi', description: 'Итоги дня прямо сейчас' }] });
      await stSet('await', null); await stSet('ca_confirm',null);
      await show(chatId, null, ADMIN_HELP, MENU());
    } else if (c === '/campaign') { await stSet('await',null); await stSet('ca_confirm',null); await view0(campaignPanel(await campaignRead())); }
    else if (c === '/adminhelp') { await stSet('await',null); await view0(adminSection('help')); }
    else if (c === '/cancel') { await stSet('await', null); await stSet('ca_confirm',null); await stTake('draft'); await show(chatId, null, 'Отменено.', MENU()); }
    else if (c === '/payfail') await payFailMsg(chatId);   // пример сообщения «оплата не прошла»
    else if (c === '/stats') await show(chatId, null, await statsText(), toMenu([{ text: '🔄 Обновить', callback_data: 'st' }]));
    else if (c === '/promo') await show(chatId, null, await promoCreate(args), kb([[{ text: '🎟 Промокоды', callback_data: 'pl' }]]));
    else if (c === '/refund') await show(chatId, null, await refund(a), null);
    else if (c === '/price' || c === '/pricerub') {
      const rub = c === '/pricerub', sign = rub ? '₽' : '⭐';
      const u = a ? await findUser(a) : null, m = Number(b), y = args[2] ? Number(args[2]) : undefined;
      if (!u) await show(chatId, null, a ? NOT_FOUND : rub ? 'Напишите так: <code>/pricerub @ник 350 2900</code> — цена за месяц и за год в рублях (оплата криптой на сайте)' : 'Напишите так: <code>/price @ник 250 1900</code> — цена за месяц и за год в звёздах', null);
      else if (!b) await view0(await priceView(u, 0));
      else { const r = await setPrice(u, m, y, rub ? 'rub' : 'stars'); await show(chatId, null, `✅ ${who(u)}\nПерсональная цена: <b>${r.m} ${sign}</b> / <b>${r.y} ${sign}</b> в год.${r.notified ? '\n📨 Пользователю отправлено сообщение.' : ''}`, kb([[{ text: '👤 Карточка', callback_data: `u:${u.id}` }]])); }
    }
    else if (c === '/user' || !c.startsWith('/')) {
      const q = c === '/user' ? a : text;
      const u = q ? await findUser(q) : null;
      if (u) { const v = await cardView(u); await show(chatId, null, v.text, v.markup); }
      else await show(chatId, null, q ? NOT_FOUND : 'Напишите так: <code>/user @ник</code>', toMenu());
    } else if (c === '/give') {
      const days = Number(b), u = a ? await findUser(a) : null;
      if (!Number.isInteger(days) || days < 1 || days > 3650) await show(chatId, null, 'Напишите так: <code>/give @ник 30</code> — число дней от 1 до 3650', null);
      else if (!u) await show(chatId, null, NOT_FOUND, null);
      else { const r = await giveDays(u, days); await show(chatId, null, `✅ ${who(u)}\nPRO на ${days} дн. — до <b>${date(r.until)}</b>.${noteOf(u, r.notified)}`, kb([[{ text: '👤 Карточка', callback_data: `u:${u.id}` }]])); }
    } else if (c === '/revoke') {
      const u = a ? await findUser(a) : null;
      if (!u) await show(chatId, null, a ? NOT_FOUND : 'Напишите так: <code>/revoke @ник</code>', null);
      else { const r = await revokePro(u); await show(chatId, null, r.was ? `⛔ ${who(u)}\nPRO отключён, тариф Free.${noteOf(u, r.notified)}` : `${who(u)}\nPRO и так не было.`, null); }
    } else return false;
  } catch (e) {
    console.error('admin', e);
    await show(chatId, null, 'Ошибка сервера: ' + esc(String((e as Error)?.message ?? e).slice(0, 200)), null);
  }
  return true;
}

/* ================= ПО РАСПИСАНИЮ (09-cron.sql, каждые 10 минут) ================= */
// Оплата не прошла: Platega отменила счёт (СБП, карта или крипта). Через 20 минут пишем человеку — вдруг нужна помощь.
// Не пишем, если он потом оплатил или пробовал ещё раз (тогда напишем про последнюю попытку), и не чаще раза в сутки
// Сообщение человеку, у которого не прошла оплата. Владелец может посмотреть его командой /payfail
const payFailMsg = (chat: number) => tg('sendMessage', { chat_id: chat, parse_mode: 'HTML',
  text: '<b>Оплата PRO не завершилась</b>\n\nЕсли что-то пошло не так — банк отклонил платёж, не открылась страница оплаты или появился вопрос, — напишите нам. Поможем разобраться и оформить PRO.\n\nЕсли вы просто передумали, ничего делать не нужно 🙂',
  reply_markup: kb([[{ text: '💬 Написать в поддержку', url: 'https://t.me/MVSR_P2P' }], [{ text: '🔄 Попробовать снова', web_app: { url: APP + '?plans=1' } }]]) });
const PF_METHOD: Record<string, string> = { platega: 'СБП', platega_card: 'карта', platega_crypto: 'криптовалюта' };
async function payFails(now: number) {
  type Inv = { id: string; user_id: string | null; gift_from: string | null; provider: string; price_rub: number; created_at: string; status: string };
  const { data, error } = await admin.from('crypto_invoices').select('id, user_id, gift_from, provider, price_rub, created_at, status')
    .gte('created_at', new Date(now - 6 * 3600e3).toISOString()).like('provider', 'platega%');
  if (error) throw error;
  const rows = (data ?? []) as Inv[];
  const due = rows.filter((r) => r.status === 'canceled' && now - Date.parse(r.created_at) > 20 * 60e3);
  if (!due.length) return;
  const st = await stGet<{ inv: string[]; who: Record<string, number> }>('payfail', { inv: [], who: {} });
  const fresh = due.filter((r) => !st.inv.includes(r.id));
  if (!fresh.length) return;
  st.inv = [...fresh.map((r) => r.id), ...st.inv].slice(0, 300);
  for (const k of Object.keys(st.who)) if (now - st.who[k] > 2 * DAY) delete st.who[k];
  await stSet('payfail', st);   // сначала запоминаем: следующий запуск не напишет второй раз
  for (const r of fresh) {
    const payer = r.gift_from ?? r.user_id;
    if (!payer || (st.who[payer] && now - st.who[payer] < DAY)) continue;
    const later = rows.some((x) => (x.gift_from ?? x.user_id) === payer && x.id !== r.id && Date.parse(x.created_at) > Date.parse(r.created_at));
    if (later) continue;
    const { data: t } = await admin.from('tg_users').select('tg_id').eq('user_id', payer).maybeSingle();
    const tgId = Number(t?.tg_id);
    if (!tgId || tgId === ADMIN_ID) continue;
    st.who[payer] = now;
    const res = await payFailMsg(tgId);
    const u = await userById(payer);
    await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML',
      text: `😕 <b>Не прошла оплата</b> · ${PF_METHOD[r.provider] ?? r.provider} · ${r.price_rub.toLocaleString('ru-RU')} ₽\n${u ? who(u) : payer}\n${res?.ok ? 'Написал ему в бот с кнопкой поддержки' : 'Написать в бот не получилось (бот заблокирован?)'}` });
  }
  await stSet('payfail', { ...(await stGet('payfail', st)), who: st.who });
}

async function tick() {
  const now = Date.now();
  await rfReconcile();
  // 1. Новые пользователи и оплаты — уведомления владельцу. При первом запуске только запоминаем время
  const seen = await stGet<{ at: string } | null>('seen', null);
  const nowIso = new Date().toISOString();   // всё, что появится после этой отметки, покажем в следующий раз
  if (seen?.at) {
    const since = Date.parse(seen.at);
    const fresh = (await allUsers()).filter((u) => Date.parse(u.created_at) > since && Date.parse(u.created_at) <= Date.parse(nowIso)).reverse();
    if (fresh.length) await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML',
      text: (fresh.length === 1 ? '🆕 <b>Новый пользователь</b>\n' : `🆕 <b>Новых пользователей: ${fresh.length}</b>\n`) + fresh.slice(0, 10).map(who).join('\n') + (fresh.length > 10 ? '\n…' : '') });
    const { data: subs } = await admin.from('subscriptions').select('user_id, payments').gt('updated_at', seen.at);
    for (const s of (subs ?? []) as NonNullable<Sub>[]) for (const p of s.payments ?? []) {
      if (!realPay(p) || cryptoPay(p) || Date.parse(p.ts) <= since || Date.parse(p.ts) > Date.parse(nowIso)) continue;   // о звёздах и крипте сообщаем сразу при оплате
      const u = await userById(s.user_id);
      await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML',
        text: `💰 <b>Оплата ${(+p.amount).toLocaleString('ru-RU')} ₽</b>\nPRO · ${p.period === 'y' ? 'год' : 'месяц'}${(p as { auto?: boolean }).auto ? ' · автопродление' : ''}\n${u ? who(u) : s.user_id}` });
    }
    await partnerSales((subs ?? []) as NonNullable<Sub>[], since, Date.parse(nowIso)).catch((e) => console.error('partner sales', e));
  }
  await stSet('seen', { at: nowIso });
  // Старые запросы входа на сайт больше не нужны
  await admin.from('login_requests').delete().lt('created_at', new Date(now - DAY).toISOString()).then(() => {}, () => {});
  await admin.from('feature_usage').delete().lt('day', mskDay(now - 120 * DAY)).then(() => {}, () => {});   // статистику функций храним 4 месяца
  await admin.from('bot_clicks').delete().lt('day', mskDay(now - 400 * DAY)).then(() => {}, () => {});   // кнопки бота — чуть больше года

  const hourMsk = new Date(now + 3 * 3600e3).getUTCHours();
  // 2. Раз в день после 12:00 МСК — напоминания «PRO закончится через 3 дня»
  const daily = await stGet('daily', { day: '' });
  if (daily.day !== mskDay(now) && hourMsk >= 12) { await stSet('daily', { day: mskDay(now) }); await remindExpiring(); }
  await trialEnded().catch((e) => console.error('trial', e));
  // 3. Раз в неделю — совет в канал, если автопосты включены
  const ap = await stGet('autopost', { on: false, idx: 0, last: 0 });
  if (ap.on && hourMsk >= 12 && now - ap.last > 6.5 * DAY) await postTip();
  // 4. Курс: история для графика и уведомления «выше / ниже»
  await rateTick(now).catch((e) => console.error('rate tick', e));
  // 5. Карточка курса в канал по расписанию (рисуется в отдельном запуске)
  const rp = await stGet<RatePost>('ratepost', RP_DEF), today = mskDay(now);
  if (rp.on) {
    const due = rp.times.filter((h) => hourMsk >= h && hourMsk < h + 2 && rp.done[h] !== today);
    if (due.length) { due.forEach((h) => rp.done[h] = today); await stSet('ratepost', rp); await selfCall({ rate_post: 'channel' }); }
  }
  // 6. Отложенные рассылки и посты
  const sched = await stGet<Sched[]>('sched', []), dueS = sched.filter((s) => s.at <= now);
  if (dueS.length) {
    // Сначала убираем из списка (перечитав его — владелец мог только что что-то добавить): следующий запуск не отправит второй раз
    const sent = new Set(dueS.map((s) => s.id));
    await stSet('sched', (await stGet<Sched[]>('sched', [])).filter((s) => !sent.has(s.id)));
    for (const s of dueS) {
      if (s.kind === 'post') {
        const r = await tg('copyMessage', { chat_id: CHANNEL, from_chat_id: s.chat, message_id: s.mid, reply_markup: kb([[{ text: '🚀 Открыть P2Pro', url: BOT_LINK }]]) });
        await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: r?.ok ? `⏰ Отложенный пост опубликован в ${CHANNEL}.` : `⚠️ Отложенный пост не опубликован: ${esc(r?.description ?? 'нет ответа')}` });
      } else background(broadcast(s.chat, s.mid, s.aud ?? 'all'));
    }
  }
  // 7. Утренний отчёт владельцу в 9:00 МСК
  const rep = await stGet('report', { on: true, day: '' });
  if (rep.on && hourMsk >= 9 && rep.day !== today) { await stSet('report', { ...rep, day: today }); await morningReport().catch((e) => console.error('report', e)); }
  // 8. Итоги прошлого месяца — 1-го числа после 11:00 МСК
  const mo = await stGet('monthly', { m: '' }), lastM = monthShift(today.slice(0, 7), -1);
  if (today.endsWith('-01') && hourMsk >= 11 && mo.m !== lastM) { await stSet('monthly', { m: lastM }); background(monthlyFanout(lastM).catch((e) => console.error('monthly', e))); }
  // 9. Сторож: всё ли работает
  await watchdog().catch((e) => console.error('watchdog', e));
  // 11. Оплата не прошла — предлагаем помощь
  await payFails(now).catch((e) => console.error('payfails', e));
  // 10. Возврат ушедших — раз в день после 12:00 МСК
  const wb = await stGet('winback', { day: '' });
  if (hourMsk >= 12 && wb.day !== today) { await stSet('winback', { day: today }); background(wbCandidates().then((c) => c.some((x) => !x.skip) ? wbShow(ADMIN_ID, null, false, c) : undefined).catch((e) => console.error('winback', e))); background(cardsCleanup().catch((e) => console.error('cards cleanup', e))); }
}

// Пробный период закончился и PRO не купили — пишем один раз, с итогами недели
async function trialEnded() {
  const { data } = await admin.from('pro_trials').select('user_id, started_at, ends_at').eq('ended_sent', false).lt('ends_at', new Date().toISOString()).limit(50);
  for (const t of (data ?? []) as { user_id: string; started_at: string; ends_at: string }[]) {
    await admin.from('pro_trials').update({ ended_sent: true }).eq('user_id', t.user_id);
    const s = await subOf(t.user_id);
    if (!s || isPro(s)) continue;   // купил PRO — напоминать не о чем
    const { data: tr } = await admin.from('trades').select('data').eq('user_id', t.user_id).eq('deleted', false).gte('ts', t.started_at).lt('ts', t.ends_at);
    const rub = ((tr ?? []) as { data: { profit?: number; cur?: string } }[]).filter((x) => (x.data?.cur || 'RUB') === 'RUB' && isFinite(+x.data?.profit!));
    const sum = rub.reduce((a, x) => a + (+x.data.profit! || 0), 0);
    const stats = tr?.length ? `\n\nЗа эти 7 дней: ${tr.length} ${plural(tr.length, 'сделка', 'сделки', 'сделок')}${rub.length ? ` · прибыль ${money(sum, 'RUB')}` : ''}.` : '';
    await notify(t.user_id, `🎁 <b>Пробный PRO закончился</b>${stats}\n\nСделки сохранены, но в бесплатной версии история и аналитика видны только за последние 7 дней. Оформите PRO — и всё снова откроется: календарь прибыли, связки, контрагенты, график курса и Excel.`, openBtn('⭐ Оформить PRO'));
  }
}

async function remindExpiring() {
  const now = Date.now();
  const { data } = await admin.from('subscriptions').select('user_id, pro_until, auto_renew, pay_method, reminded_for')
    .gt('pro_until', new Date(now).toISOString()).lte('pro_until', new Date(now + 3 * DAY).toISOString());
  for (const s of (data ?? []) as NonNullable<Sub>[]) {
    if (s.reminded_for && Date.parse(s.reminded_for) === Date.parse(s.pro_until!)) continue;   // уже напоминали про этот срок
    if (s.auto_renew && !FREE_METHODS.includes(s.pay_method ?? '')) continue;                   // продлится сам
    const left = Math.max(1, Math.ceil((Date.parse(s.pro_until!) - now) / DAY));
    if (s.pay_method === 'trial') {   // пробный: напоминаем только накануне
      if (Date.parse(s.pro_until!) - now > 1.5 * DAY) continue;
      const when = mskDay(Date.parse(s.pro_until!)) === mskDay(now) ? 'Сегодня' : 'Завтра';
      await notify(s.user_id, `⏳ <b>${when} закончится пробный PRO</b> — ${date(s.pro_until)}.\n\nПотом история и аналитика будут только за последние 7 дней, а календарь прибыли, связки, контрагенты, график курса и Excel закроются. Оформите PRO, чтобы ничего не потерять.`, openBtn('⭐ Оформить PRO'));
    } else await notify(s.user_id, `⏳ <b>PRO закончится через ${left} ${left === 1 ? 'день' : 'дня'}</b> — ${date(s.pro_until)}.\n\nПродлите, чтобы сохранить историю без ограничений, контрагентов и Excel.`, openBtn('⭐ Продлить PRO'));
    await admin.from('subscriptions').update({ reminded_for: s.pro_until }).eq('user_id', s.user_id);
  }
}

/* ---------- Кнопки под /start: курс, мой день, мой месяц, PRO ---------- */
const appBtn = (text = '🚀 Открыть P2Pro', q = ''): Btn => ({ text, web_app: { url: APP + q } });
// Пробный PRO: показываем, если человек ещё не был в PRO и не брал пробный (проверяет и сервер при включении)
async function trialFree(userId: string | null, tgId: number) {
  const { data: tr } = await admin.from('pro_trials').select('user_id').eq('tg_id', tgId).limit(1);
  if (tr?.length) return false;
  if (!userId) return true;
  const s = await subOf(userId);
  return !s?.pro_until && !(s?.payments ?? []).length;
}
async function userOfTg(tgId: number): Promise<string | null> {
  const { data } = await admin.from('tg_users').select('user_id').eq('tg_id', tgId).maybeSingle();
  return data?.user_id ?? null;
}
// Приветствие на /start и кнопки под ним: владелец меняет их в боте (меню → «Приветствие и кнопки»).
// Хранится в bot_state 'welcome'. Текст — как владелец его прислал (жирный, ссылки, премиум-эмодзи), {имя} — имя человека
type WBtn = { t: string; e?: string };
type WCfg = { text?: string; ents?: Ent[]; btn?: Record<string, WBtn> };
const WB_DEF: Record<string, [string, string]> = { open: ['🚀 Открыть P2Pro', 'Открыть приложение'], rate: ['💱 Курс USDT', 'Курс USDT'], day: ['📊 Мой день', 'Мой день'],
  month: ['📅 Мой месяц', 'Мой месяц'], trial: ['🎁 7 дней PRO', 'Пробный PRO (кто ещё не брал)'], pro: ['⭐ Мой PRO', 'Мой PRO'],
  channel: ['📢 Канал', 'Канал'], support: ['💬 Поддержка', 'Поддержка'] };
const wbtn = (cfg: WCfg, key: string, rest: Omit<Btn, 'text'>): Btn => {
  const b = cfg.btn?.[key];
  return { text: b?.t || WB_DEF[key][0], ...rest, ...(b?.e ? { icon_custom_emoji_id: b.e } : {}) };
};
// Раздел «📚 Полезное»: проекты, которые мы рекомендуем. Настройки — в bot_state 'useful', меняются в веб-админке (вкладка «Полезное»)
type UItem = { name: string; about: string; btn: string; url: string; on: boolean };
type UCfg = { on: boolean; btn: string; title: string; intro: string; items: UItem[] };
const USEFUL_DEF: UCfg = { on: true, btn: '📚 Полезное', title: '📚 Полезное от P2Pro', intro: 'Проекты, которые мы рекомендуем трейдерам:', items: [
  { name: '🛟 Ving Helper', about: 'Решение апелляций, снятие AML, получение мерчанта/мейкера и помощь в остальных вопросах, связанных с P2P и биржами.', btn: '🛟 Написать Ving Helper', url: 'https://t.me/ving_helper', on: true },
] };
const usefulCfg = () => stGet<UCfg | null>('useful', null).then((c) => c ?? USEFUL_DEF).catch(() => USEFUL_DEF);
// Ссылка — только https (Telegram примет и покажет кнопку); пустые и выключенные проекты не показываем
const urlOk = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' && x.hostname.includes('.') && x.pathname.length > 1 && u.length <= 256; } catch (_) { return false; } };
const usefulShown = (c: UCfg) => c.on ? c.items.filter((x) => x.on && x.name.trim() && urlOk(x.url)) : [];
// Проверяем и обрезаем то, что пришло из админки
function usefulClean(raw: unknown): UCfg {
  const r = (raw ?? {}) as Partial<UCfg>, str = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u0009\u000B-\u001F]/g, '').trim().slice(0, n);
  const items = (Array.isArray(r.items) ? r.items : []).slice(0, 10).map((x) => ({ name: str(x?.name, 60), about: str(x?.about, 500), btn: str(x?.btn, 40), url: str(x?.url, 256), on: x?.on !== false }));
  for (const x of items) {
    if (!x.name) throw new Error('У каждого проекта должно быть название');
    if (!urlOk(x.url)) throw new Error(`Ссылка у «${x.name}» должна начинаться с https://, например https://t.me/ник`);
    if (!x.btn) x.btn = 'Перейти в ' + x.name.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');
  }
  return { on: r.on !== false, btn: str(r.btn, 40) || USEFUL_DEF.btn, title: str(r.title, 100) || USEFUL_DEF.title, intro: str(r.intro, 500), items };
}
function usefulMsg(c: UCfg) {
  const list = c.items.filter((x) => x.on && x.name.trim() && urlOk(x.url));
  if (!list.length) return { text: 'Раздел пока пуст.', rows: [] as Btn[][] };
  return { text: `<b>${esc(c.title)}</b>${c.intro ? '\n\n' + esc(c.intro) : ''}\n\n` + list.map((x) => `<b>${esc(x.name)}</b>${x.about ? '\n' + esc(x.about) : ''}`).join('\n\n'),
    rows: list.map((x) => [{ text: x.btn, url: x.url }]) as Btn[][] };
}
async function usefulSend(chat: number | string, c?: UCfg) {
  const m = usefulMsg(c ?? await usefulCfg());
  return tg('sendMessage', { chat_id: chat, parse_mode: 'HTML', disable_web_page_preview: true, text: m.text, reply_markup: kb(m.rows) });
}
async function startKb(tgId: number, cfg?: WCfg) {
  cfg ??= await stGet<WCfg>('welcome', {});
  let pro = wbtn(cfg, 'trial', { web_app: { url: APP + '?trial=1' } });
  const uc = await usefulCfg();
  if (SERVICE) try {
    const uid = await userOfTg(tgId);
    if (!(await trialFree(uid, tgId))) pro = wbtn(cfg, 'pro', { callback_data: 'my:pro' });
  } catch (e) { console.error('start kb', e); }
  return kb([[wbtn(cfg, 'open', { web_app: { url: APP }, style: 'primary' })], [wbtn(cfg, 'rate', { callback_data: 'my:rate' }), wbtn(cfg, 'day', { callback_data: 'my:day' })],
    [wbtn(cfg, 'month', { callback_data: 'my:month' }), pro], [wbtn(cfg, 'channel', { url: 'https://t.me/' + CHANNEL.slice(1) }), wbtn(cfg, 'support', { url: SUPPORT })],
    ...(SERVICE && await rfEnabled().catch(()=>false) ? [[{text:'🎁 Пригласить друзей',callback_data:'my:ref'}]] : []),
    ...(usefulShown(uc).length ? [[{ text: uc.btn, callback_data: 'my:useful' }]] : [])]);
}
// Длина строки в единицах Telegram (UTF-16)
const u16 = (x: string) => x.length;
// Подписка на канал после /start: кто не подписан на CHANNEL — сначала карточка с просьбой подписаться и кнопкой проверки,
// меню /start — после подписки. Выключить: SUB_GATE = false
const SUB_GATE = true;
async function isSubscribed(tgId: number) {
  const r = await tg('getChatMember', { chat_id: CHANNEL, user_id: tgId });
  if (!r?.ok) return true;   // бот не видит участников канала — не мешаем человеку пользоваться ботом
  const st = r.result?.status;
  return ['creator', 'administrator', 'member'].includes(st) || (st === 'restricted' && !!r.result?.is_member);
}
async function subPrompt(chat: number, name: string) {
  const markup = kb([[{ text: '📢 Подписаться на канал', url: 'https://t.me/' + CHANNEL.slice(1) }], [{ text: '✅ Я подписался', callback_data: 'sub:chk' }]]);
  const caption = `👋 ${esc(name.trim().slice(0, 40)) || 'Привет'}, рады видеть вас в <b>P2Pro</b>!\n\n` +
    `Подпишитесь на наш канал ${CHANNEL}: курс USDT, база мошенников, советы и новости P2Pro.\n\nПотом нажмите «✅ Я подписался» — и откроется меню.`;
  // Новый интерфейс: баннер и кнопки внутри rich message; при недоступности старый вариант.
  const rh = richHtml(caption,markup);
  if (rh) {
    const rich = await tg('sendRichMessage',{chat_id:chat,rich_message:{html:`<img src="${APP}img/sub-channel.jpg"/>`+rh}});
    if(rich?.ok) { background(admin.rpc('bot_click',{p_action:'subask',p_tg:chat}).then(()=>{},()=>{})); return; }
  }
  // Картинку загружаем в Telegram один раз и дальше шлём по её file_id
  const fid = await stGet<string>('subcard', '');
  let r = fid ? await tg('sendPhoto', { chat_id: chat, photo: fid, caption, parse_mode: 'HTML', reply_markup: markup }) : null;
  if (!r?.ok) {
    const img = await fetch(APP + 'img/sub-channel.jpg').then((x) => x.ok ? x.arrayBuffer() : null).catch(() => null);
    if (img) {
      const fd = new FormData();
      fd.append('chat_id', String(chat)); fd.append('caption', caption); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(markup));
      fd.append('photo', new Blob([img], { type: 'image/jpeg' }), 'P2Pro.jpg');
      r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
      const ph = r?.result?.photo as { file_id: string; width: number }[] | undefined;
      if (r?.ok && ph?.length) await stSet('subcard', ph.sort((a, b) => b.width - a.width)[0].file_id);
    }
  }
  if (!r?.ok) await tg('sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup: markup });
  background(admin.rpc('bot_click', { p_action: 'subask', p_tg: chat }).then(() => {}, () => {}));
}
// Кнопка «✅ Я подписался»: проверяем подписку; есть — убираем просьбу и показываем меню /start
async function subCheck(cq: { id: string; from: { id: number; first_name?: string }; message?: { chat: { id: number }; message_id: number } }) {
  if (!await isSubscribed(cq.from.id)) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Пока не вижу подписки. Подпишитесь на канал кнопкой выше и нажмите ещё раз', show_alert: true });
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Спасибо за подписку! 🎉' });
  background(admin.rpc('bot_click', { p_action: 'subok', p_tg: cq.from.id }).then(() => {}, () => {}));
  const chat = cq.message?.chat.id ?? cq.from.id;
  if (cq.message) await tg('deleteMessage', { chat_id: chat, message_id: cq.message.message_id });
  await sendWelcome(chat, cq.from.id, cq.from.first_name ?? '');
}
// Отправить приветствие. Если Telegram не принял премиум-эмодзи (в тексте или кнопках) — повторяем без них, а потом стандартное
// Варианты приветствия по убыванию красоты: с премиум-эмодзи → без иконок на кнопках → без премиум-эмодзи → стандартное
async function welcomeTries(tgId: number, rawName: string): Promise<Record<string, unknown>[]> {
  const cfg = await stGet<WCfg>('welcome', {}), markup = await startKb(tgId, cfg);
  const noIcons = { inline_keyboard: markup.inline_keyboard.map((r) => r.map(({ icon_custom_emoji_id: _x, ...b }) => b)) };
  const std = (m: unknown) => ({ text: WELCOME(esc(rawName.slice(0, 40))), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: m });
  if (!cfg.text) return [std(markup), std(noIcons)];
  let text = cfg.text, ents = (cfg.ents ?? []).map((e) => ({ ...e }));
  const name = rawName.trim().slice(0, 40) || 'друг', tag = '{имя}';
  for (let i = text.indexOf(tag); i >= 0; i = text.indexOf(tag, i + name.length)) {
    const d = u16(name) - u16(tag);
    text = text.slice(0, i) + name + text.slice(i + tag.length);
    ents = ents.map((e) => e.offset >= i + tag.length ? { ...e, offset: e.offset + d } : e.offset + e.length > i ? { ...e, length: Math.max(1, e.length + d) } : e);
  }
  const own = (e: Ent[], m: unknown) => ({ text, entities: e, link_preview_options: { is_disabled: true }, reply_markup: m });
  return [own(ents, markup), own(ents, noIcons), own(ents.filter((e) => e.type !== 'custom_emoji'), noIcons), std(noIcons)];
}
// Форматирование своего приветствия сохраняется. Если неизвестный тип
// entity невозможно безопасно перевести, оставляем исходное обычное сообщение.
function welcomeHtml(t: Record<string, unknown>): string | null {
  const text = String(t.text ?? '');
  if (t.parse_mode === 'HTML') return text;
  const es = Array.isArray(t.entities) ? t.entities as Ent[] : [];
  const tags: Record<string,string> = { bold:'b',italic:'i',underline:'u',strikethrough:'s',spoiler:'tg-spoiler',code:'code' };
  const auto = ['url','mention','hashtag','cashtag','bot_command','email','phone_number'];
  const ranges: { st:number; en:number; open:string; close:string }[] = [];
  for (const e of es) {
    const st = e.offset, en = st + e.length; if (st < 0 || en > text.length || en <= st) return null;
    if (auto.includes(e.type)) continue;
    if (tags[e.type]) ranges.push({st,en,open:'<'+tags[e.type]+'>',close:'</'+tags[e.type]+'>'});
    else if (e.type === 'text_link' && e.url) ranges.push({st,en,open:'<a href="'+attrEsc(e.url)+'">',close:'</a>'});
    else if (e.type === 'custom_emoji' && e.custom_emoji_id && /^\d+$/.test(e.custom_emoji_id)) ranges.push({st,en,open:'<tg-emoji emoji-id="'+e.custom_emoji_id+'">',close:'</tg-emoji>'});
    else return null;
  }
  ranges.sort((x,y)=>x.st-y.st || y.en-x.en);
  let out = '', stack: typeof ranges = [], next=0;
  for (let i=0;i<=text.length;i++) {
    while (stack.length && stack.at(-1)!.en===i) out+=stack.pop()!.close;
    while (ranges[next]?.st===i) {
      const r=ranges[next++]; if (stack.length && r.en>stack.at(-1)!.en) return null;
      stack.push(r);out+=r.open;
    }
    if(i<text.length) out+=esc(text[i]);
  }
  return stack.length ? null : out;
}
// Кнопка «‹ Назад»: текстовый экран меняем обратно на приветствие, картинку (итоги дня, курс) удаляем и присылаем приветствие
async function backToMenu(chat: number, mid: number | undefined, isText: boolean, tgId: number, rawName: string, wasRich = false) {
  if(mid && isText) {
    const tries=await welcomeTries(tgId,rawName);
    // Сначала перебираем rich-варианты с сохранением эмодзи и отступов.
    for(const t of tries) {
      const h=welcomeHtml(t);
      if(h!==null) {
        const rr=await richSend(chat,mid,h,t.reply_markup,false,false);
        if(rr?.ok || /not modified/i.test(String(rr?.description))) return;
      }
    }
    // Старое обычное меню — резервный вариант; RichMessage не превращаем
    // в обычное сообщение, если Telegram временно отклонил rich-редактирование.
    if(!wasRich) for(const t of tries) {
      const r=await tg('editMessageText',{chat_id:chat,message_id:mid,...t});
      if(r?.ok || /not modified/i.test(String(r?.description))) return;
    }
    return;
  }
  if(mid) await tg('deleteMessage',{chat_id:chat,message_id:mid});
  await sendWelcome(chat,tgId,rawName);
}
// Экран меню: меняем текущее сообщение на новый текст с кнопкой «‹ Назад». Не вышло (например, это картинка) — новое сообщение
async function menuScreen(chat: number, mid: number | undefined, text: string, rows: Btn[][]) {
  const body = { text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: kb([...rows, [BACK]]) };
  const rr = await richSend(chat, mid ?? null, text, body.reply_markup);
  if (rr?.ok || /not modified/i.test(String(rr?.description))) return rr;
  if (mid) {
    const r = await tg('editMessageText', { chat_id: chat, message_id: mid, ...body });
    if (r?.ok || /not modified/i.test(String(r?.description))) return r;
    await tg('deleteMessage', { chat_id: chat, message_id: mid });
    const rr2 = await richSend(chat, null, text, body.reply_markup);
    if(rr2?.ok) return rr2;
  }
  return tg('sendMessage', { chat_id: chat, ...body });
}
async function sendWelcome(chat: number, tgId: number, rawName: string): Promise<{ ok: boolean; plain?: boolean }> {
  for (const [i, t] of (await welcomeTries(tgId, rawName)).entries()) {
    const h = welcomeHtml(t);
    if (h !== null) { const rr = await richSend(chat, null, h, t.reply_markup, false, false); if (rr?.ok) return { ok: true, plain: i > 0 }; }
    const r = await tg('sendMessage', { chat_id: chat, ...t });
    if (r?.ok) return { ok: true, plain: i > 0 };
    if (/blocked|not found|deactivated/i.test(String(r?.description))) return { ok: false };   // человек закрыл бота — повторять незачем
    console.error('welcome', r?.description);
  }
  return { ok: false };
}
// Редактор для владельца
async function wlPanel(chatId: number, msgId: number | null) {
  const cfg = await stGet<WCfg>('welcome', {}), n = (cfg.ents ?? []).filter((e) => e.type === 'custom_emoji').length;
  const icons = Object.values(cfg.btn ?? {}).filter((b) => b.e).length;
  await show(chatId, msgId, `✏️ <b>Приветствие и кнопки</b>

Текст: <b>${cfg.text ? 'свой' : 'стандартный'}</b>${n ? ` · премиум-эмодзи: ${n}` : ''}\nКнопки: <b>${Object.keys(cfg.btn ?? {}).length ? 'изменены ' + Object.keys(cfg.btn ?? {}).length : 'стандартные'}</b>${icons ? ` · с иконками: ${icons}` : ''}\n\n` +
    `«Показать» — пришлю приветствие так, как его увидят люди.`,
    kb([[{ text: '👁 Показать', callback_data: 'wl:v' }], [{ text: '✏️ Изменить текст', callback_data: 'wl:t' }, { text: '🔘 Кнопки', callback_data: 'wl:b' }],
      [{ text: '↺ Стандартный текст', callback_data: 'wl:rt' }, { text: '↺ Стандартные кнопки', callback_data: 'wl:rb' }], [{ text: '‹ Меню', callback_data: 'm' }]]));
}
async function wlButtons(chatId: number, msgId: number | null) {
  const cfg = await stGet<WCfg>('welcome', {});
  const rows = Object.entries(WB_DEF).map(([k, [def, what]]) => [{ text: `${what}: ${cfg.btn?.[k]?.t || def}${cfg.btn?.[k]?.e ? ' ✨' : ''}`.slice(0, 60), callback_data: 'wl:e:' + k }]);
  await show(chatId, msgId, '🔘 <b>Кнопки под приветствием</b>\n\nНажмите на кнопку, которую хотите изменить. ✨ — у кнопки премиум-эмодзи.', kb([...rows, [{ text: '🔍 Проверить иконки', callback_data: 'wl:chk' }], [{ text: '‹ Назад', callback_data: 'wl' }]]));
}
async function wlCallback(chatId: number, msgId: number | null, a: string, b: string) {
  if (!a) return wlPanel(chatId, msgId);
  if (a === 'v') {
    const r = await sendWelcome(chatId, ADMIN_ID, 'Имя');
    if (r.plain) await tg('sendMessage', { chat_id: chatId, text: '⚠️ Telegram не принял премиум-эмодзи от бота — показаны обычные. Чтобы бот мог отправлять премиум-эмодзи, Telegram допускает иконки при активном Premium у владельца или дополнительном имени бота с Fragment.' });
    return;
  }
  if (a === 't') {
    await stSet('await', { kind: 'wlt', at: Date.now() });
    return show(chatId, msgId, '✏️ Пришлите новый текст приветствия одним сообщением.\n\nМожно: <b>жирный</b>, <i>курсив</i>, ссылки и ваши премиум-эмодзи. Вместо имени человека напишите <code>{имя}</code>.\n\nПример: <code>Привет, {имя}! 👋</code>', kb([[{ text: 'Отмена', callback_data: 'wl' }]]));
  }
  if (a === 'b') return wlButtons(chatId, msgId);
  if (a === 'chk') {   // что Telegram знает о каждом эмодзи на кнопках
    const cfg = await stGet<WCfg>('welcome', {}), list = Object.entries(cfg.btn ?? {}).filter(([, v]) => v.e);
    if (!list.length) return tg('sendMessage', { chat_id: chatId, text: 'На кнопках нет премиум-эмодзи.' });
    const r = await tg('getCustomEmojiStickers', { custom_emoji_ids: list.map(([, v]) => v.e) });
    const info = new Map(((r?.result ?? []) as { custom_emoji_id: string; is_animated: boolean; is_video: boolean; set_name?: string; emoji?: string }[]).map((x) => [x.custom_emoji_id, x]));
    const lines = list.map(([k, v]) => { const x = info.get(v.e!);
      return `${x ? '✅' : '❌'} ${esc(WB_DEF[k]?.[1] ?? k)}: ${x ? `${x.emoji ?? ''} пак «${esc(x.set_name ?? '?')}», ${x.is_animated ? 'анимированный (TGS)' : x.is_video ? 'видео' : 'статичный'}` : 'Telegram не нашёл этот эмодзи'}`; });
    return tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `🔍 <b>Иконки кнопок</b>\n\n${lines.join('\n')}${r?.ok ? '' : '\n\nОшибка Telegram: ' + esc(String(r?.description ?? ''))}` });
  }
  if (a === 'e' && WB_DEF[b]) {
    await stSet('await', { kind: 'wlb', key: b, at: Date.now() });
    return show(chatId, msgId, `🔘 Новый текст кнопки «${WB_DEF[b][1]}» — одним сообщением.\n\nЧтобы поставить премиум-эмодзи иконкой, начните текст с него: например <code>⭐ Мой PRO</code>, где ⭐ — ваше эмодзи.\nНапишите <code>-</code>, чтобы вернуть стандартный текст.`, kb([[{ text: 'Отмена', callback_data: 'wl:b' }]]));
  }
  if (a === 'rt' || a === 'rb') {
    const cfg = await stGet<WCfg>('welcome', {});
    if (a === 'rt') { delete cfg.text; delete cfg.ents; } else delete cfg.btn;
    await stSet('welcome', cfg);
    return wlPanel(chatId, msgId);
  }
}
// Текст от владельца для приветствия или кнопки
async function wlSave(msg: Msg, aw: { kind: string; key?: string }) {
  const chatId = msg.chat.id, text = msg.text ?? '', ents = (msg.entities ?? []).filter((e) => ['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'text_link', 'custom_emoji', 'blockquote'].includes(e.type));
  const cfg = await stGet<WCfg>('welcome', {});
  if (aw.kind === 'wlt') {
    if (!text.trim() || text.length > 3500) return show(chatId, null, 'Нужен текст до 3500 знаков. Пришлите ещё раз или нажмите «Отмена».', kb([[{ text: 'Отмена', callback_data: 'wl' }]]));
    cfg.text = text; cfg.ents = ents.map((e) => ({ type: e.type, offset: e.offset, length: e.length, ...(e.url ? { url: e.url } : {}), ...(e.custom_emoji_id ? { custom_emoji_id: e.custom_emoji_id } : {}) }));
    await stSet('welcome', cfg); await stSet('await', null);
    await tg('sendMessage', { chat_id: chatId, text: '✅ Приветствие сохранено. Вот как его увидят:' });
    const r = await sendWelcome(chatId, ADMIN_ID, msg.from?.first_name ?? 'Имя');
    if (r.plain) await tg('sendMessage', { chat_id: chatId, text: '⚠️ Telegram не разрешил боту премиум-эмодзи — они заменены обычными. Остальное работает.' });
    return wlPanel(chatId, null);
  }
  const key = aw.key ?? '';
  if (!WB_DEF[key]) return;
  cfg.btn ??= {};
  if (text.trim() === '-') delete cfg.btn[key];
  else {
    const ce = ents.find((e) => e.type === 'custom_emoji' && e.offset === 0);
    let t = text.trim();
    if (ce) t = text.slice(ce.offset + ce.length).trim() || WB_DEF[key][0];   // иконку покажет Telegram, само эмодзи из текста убираем
    if (!t || t.length > 40) return show(chatId, null, 'Текст кнопки — до 40 знаков. Пришлите ещё раз.', kb([[{ text: 'Отмена', callback_data: 'wl:b' }]]));
    cfg.btn[key] = { t, ...(ce?.custom_emoji_id ? { e: ce.custom_emoji_id } : {}) };
  }
  await stSet('welcome', cfg); await stSet('await', null);
  await tg('sendMessage', { chat_id: chatId, text: '✅ Кнопка сохранена.' });
  return wlButtons(chatId, null);
}
// Итоги месяца по Москве: прибыль, сделки, средняя за день, лучший день и сравнение с теми же днями прошлого месяца
async function monthText(userId: string) {
  const now = Date.now(), today = mskDay(now), [y, m, d] = today.split('-').map(Number);
  const start = Date.parse(`${today.slice(0, 7)}-01T00:00:00+03:00`);
  const pm = m === 1 ? 12 : m - 1, py = m === 1 ? y - 1 : y, pStart = Date.parse(`${py}-${String(pm).padStart(2, '0')}-01T00:00:00+03:00`);
  const pDays = new Date(Date.UTC(py, pm, 0)).getUTCDate(), pEnd = pStart + Math.min(d, pDays) * DAY;   // те же числа прошлого месяца
  const { data } = await admin.from('trades').select('ts, data').eq('user_id', userId).eq('deleted', false).gte('ts', new Date(pStart).toISOString()).lt('ts', new Date(now + DAY).toISOString());
  const all = ((data ?? []) as DayTrade[]).filter((t) => t.data && isFinite(+t.data.profit!) && (t.data.cur || 'RUB') === 'RUB');
  const cur = all.filter((t) => Date.parse(t.ts) >= start), prev = all.filter((t) => Date.parse(t.ts) < pEnd && Date.parse(t.ts) >= pStart);
  const sum = (l: DayTrade[], k: 'profit' | 'sum') => l.reduce((a, t) => a + (+t.data[k]! || 0), 0);
  const MON = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
  const MON_DAT = ['январю', 'февралю', 'марту', 'апрелю', 'маю', 'июню', 'июлю', 'августу', 'сентябрю', 'октябрю', 'ноябрю', 'декабрю'];
  const title = `📅 <b>${MON[m - 1][0].toUpperCase() + MON[m - 1].slice(1)} ${y}</b> · по ${d} число`;
  if (!cur.length) return `${title}\n\nВ этом месяце сделок в рублях пока нет. Запишите сделку в P2Pro — и здесь появятся итоги.`;
  const byDay = new Map<string, number>();
  for (const t of cur) { const k = mskDay(Date.parse(t.ts)); byDay.set(k, (byDay.get(k) ?? 0) + (+t.data.profit! || 0)); }
  const p = sum(cur, 'profit'), best = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0], pp = sum(prev, 'profit');
  const bestDate = new Date(Date.parse(best[0] + 'T12:00:00+03:00')).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
  const g = prev.length && pp > 0 ? Math.round((p - pp) / pp * 100) : null;
  return `${title}\n\n💰 Прибыль: <b>${money(p, 'RUB')}</b>\n🔁 Сделок: ${cur.length} · оборот ${Math.round(sum(cur, 'sum')).toLocaleString('ru-RU')} ₽\n` +
    `📆 Торговых дней: ${byDay.size} · в среднем ${money(p / byDay.size, 'RUB')} за день\n🏆 Лучший день: ${bestDate} · ${money(best[1], 'RUB')}` +
    (g !== null ? `\n📈 К ${MON_DAT[pm - 1]} за те же дни: <b>${g >= 0 ? '▲ +' : '▼ −'}${Math.abs(g)}%</b>` : '');
}
async function paidBack(chat: number, tgId: number) {
  const uid = await userOfTg(tgId), s = uid ? await subOf(uid) : null;
  if (isPro(s) && s!.payments?.[0] && Date.now() - Date.parse(s!.payments[0].ts) < 30 * 60e3)
    return tg('sendMessage', { chat_id: chat, parse_mode: 'HTML', text: `✅ <b>Оплата прошла!</b>\n\nPRO действует до <b>${date(s!.pro_until)}</b>. Спасибо!`, reply_markup: kb([[appBtn()]]) });
  return tg('sendMessage', { chat_id: chat, parse_mode: 'HTML', text: '⏳ <b>Проверяем оплату</b>\n\nОбычно это занимает до минуты. Как только PRO включится, бот пришлёт сообщение.', reply_markup: kb([[appBtn()]]) });
}
const rateAsked = new Map<number, number>();
// Защита от спама: не больше 20 нажатий и сообщений за 30 секунд от одного человека (оплаты не ограничиваем).
// Счётчик живёт в памяти функции — этого хватает, чтобы закликивание не нагружало бота и Telegram
const hits = new Map<number, number[]>();
function flood(id: number) {
  const now = Date.now(), list = (hits.get(id) ?? []).filter((t) => now - t < 30e3);
  list.push(now); hits.set(id, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v[v.length - 1] > 30e3) hits.delete(k);
  return list.length > 20;
}
// Итоги дня рисуют картинку — по запросу не чаще раза в 15 секунд
const dayAsked = new Map<number, number>();
const dayBusy = (id: number) => { const busy = Date.now() - (dayAsked.get(id) ?? 0) < 15e3; if (!busy) dayAsked.set(id, Date.now()); return busy; };
async function myCallback(cq: { id: string; data?: string; from?: { id: number; first_name?: string }; message?: { chat: { id: number }; message_id?: number; text?: string; rich_message?: unknown } }) {
  const tgId = cq.from?.id ?? 0, chat = cq.message?.chat.id ?? tgId, a = (cq.data ?? '').slice(3), mid = cq.message?.message_id;
  // Кнопки меню /start открывают экран в том же сообщении; «‹ Назад» возвращает приветствие
  const show = (text: string, rows: Btn[][] = []) => menuScreen(chat, mid, text, rows);
  // Карточки курса/дня теперь редактируются в том же RichMessage.
  const editError=async(text:string)=>{if(mid) await richCardEdit(chat,mid,text,kb([[appBtn()],[BACK]]));};
  // Статистика кнопок меню (30-bot-clicks.sql): сколько раз и сколько разных людей нажали
  if (BOT_BTNS.includes(a) && tgId) background(admin.rpc('bot_click', { p_action: a, p_tg: tgId }).then(() => {}, () => {}));
  if (a === 'back') { await tg('answerCallbackQuery', { callback_query_id: cq.id }); return backToMenu(chat, mid, (cq.message?.text !== undefined || cq.message?.rich_message !== undefined), tgId, cq.from?.first_name ?? '', cq.message?.rich_message !== undefined); }
  // Карточку курса рисуем не чаще раза в 20 секунд на человека
  const busy = a === 'rate' && Date.now() - (rateAsked.get(tgId) ?? 0) < 20e3;
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: busy ? 'Карточка уже отправлена — курс обновится через минуту' : a === 'rate' ? 'Рисуем карточку курса…' : undefined });
  if (a === 'rate') {
    if (busy) return;
    rateAsked.set(tgId, Date.now());
    const ok = await ratePost(chat, appBtn(), true, mid);
    if (!ok) return editError('Не получилось получить курс с биржи — попробуйте через минуту.');
    return;
  }
  if ((a==='ref'||/^ref:(link|balance|rules|mute|unmute)$/.test(a)) && chat===tgId) return rfCabinet(tgId,mid,a.split(':')[1]||'home');
  if (a === 'useful') {
    const m = usefulMsg(await usefulCfg()); return show(m.text, m.rows);
  }
  const uid = await userOfTg(tgId);
  if (!uid) return show('Сначала откройте P2Pro через Telegram — кнопка ниже. Это бесплатно.', [[appBtn()]]);
  if (a === 'day') { if (dayBusy(tgId)) return; const ok=await dailySend(uid,mskDay(Date.now()),true,true,mid); if(mid && !ok) await editError('Не получилось получить итоги дня — попробуйте чуть позже.'); return; }
  const s = await subOf(uid);
  if (a === 'month') {
    if (!isPro(s)) {
      const free = await trialFree(uid, tgId);
      return show('📅 <b>Итоги месяца — в PRO</b>\n\nПрибыль за месяц, средняя за день, лучший день и рост к прошлому месяцу. В бесплатной версии — итоги дня по кнопке «📊 Мой день».', [[appBtn(free ? '🎁 7 дней PRO бесплатно' : '⭐ Оформить PRO', free ? '?trial=1' : '?plans=1')]]);
    }
    return show(await monthText(uid), [[appBtn('📊 Открыть аналитику')]]);
  }
  if (a === 'pro') {
    if (!isPro(s)) return show('⭐ <b>Сейчас тариф Free</b>\n\nИстория и аналитика — за последние 7 дней. В PRO: вся история, календарь прибыли, связки, контрагенты, график курса и Excel.', [[appBtn('⭐ Оформить PRO', '?plans=1')]]);
    const left = Math.max(1, Math.ceil((Date.parse(s!.pro_until!) - Date.now()) / DAY));
    const how = s!.pay_method === 'trial' ? 'пробный период' : s!.pay_method === 'gift' ? 'подарок' : s!.pay_method === 'promo' ? 'промокод' : s!.auto_renew ? 'с автопродлением' : 'без автопродления';
    return show(`⭐ <b>PRO активен</b> · ${how}\n\nДействует до <b>${date(s!.pro_until)}</b> — осталось ${left} ${plural(left, 'день', 'дня', 'дней')}.`, [[appBtn(s!.pay_method === 'trial' ? '⭐ Оставить PRO' : '⭐ Продлить PRO', '?plans=1')]]);
  }
}

/* ================= ВЕБ-АДМИНКА (p2pro.app/admin) ================= */
// Страница admin.html шлёт сюда { admin_api: 'действие', access_token, ... }. Пускаем только владельца:
// сессию проверяет Supabase, а Telegram id этого аккаунта должен совпасть с ADMIN_ID. Уведомления в бот приходят как раньше
const ACORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const aj = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...ACORS, 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
type ATrade = { user_id: string; ts: string; updated_at: string; data: { ex?: string; bank?: string; profit?: number; sum?: number; cur?: string; mode?: string } };
// Все сделки, только нужные поля (Supabase отдаёт по 1000 строк)
async function allTrades(cols = 'user_id, ts, updated_at'): Promise<ATrade[]> {
  const out: ATrade[] = [];
  for (let from = 0; from < 500000; from += 1000) {
    const { data, error } = await admin.from('trades').select(cols).eq('deleted', false).range(from, from + 999);
    if (error) throw error;
    out.push(...(data as unknown as ATrade[]));
    if ((data ?? []).length < 1000) break;
  }
  return out;
}
const nameOfU = (u: AUser) => String(u.user_metadata?.name ?? '').slice(0, 40) || (isTg(u.email) ? 'Telegram' : (u.email ?? '').split('@')[0]);
async function nicksMap() {
  const data = await rowsAll<TgRow>('tg_users', 'user_id, tg_id, username', 'tg_id');
  return new Map(data.map((x: { user_id: string; tg_id: number; username: string | null }) => [x.user_id, x]));
}
const payKind = (p: Pay & { refund?: boolean; currency?: string }) => p.method === 'stars' ? 'stars' : FREE_METHODS.includes(p.method ?? '') ? 'free' : 'rub';

async function adminDash() {
  const [users, subs, nicks, trades] = await Promise.all([allUsers(), allSubs(), nicksMap(), allTrades()]);
  const now = Date.now(), days: string[] = [];
  for (let i = 29; i >= 0; i--) days.push(mskDay(now - i * DAY));
  const idx = new Map(days.map((d, i) => [d, i])), z = () => days.map(() => 0);
  const signups = z(), rub = { sbp: z(), card: z(), crypto: z(), other: z() }, stars = z(), active = z();
  for (const u of users) { const i = idx.get(mskDay(Date.parse(u.created_at))); if (i != null) signups[i]++; }
  const tradeDays = new Map<string, Set<string>>();
  for (const t of trades) { const d = mskDay(Date.parse(t.ts)); const i = idx.get(d); if (i == null) continue; if (!tradeDays.has(d)) tradeDays.set(d, new Set()); tradeDays.get(d)!.add(t.user_id); }
  days.forEach((d, i) => active[i] = tradeDays.get(d)?.size ?? 0);
  let total = { rub: 0, stars: 0, n: 0 }, today = { rub: 0, stars: 0, n: 0 }, week = { rub: 0, stars: 0, n: 0 }, month = { rub: 0, stars: 0, n: 0 };
  const recent: unknown[] = [], byUser = new Map(users.map((u) => [u.id, u]));
  for (const s of subs) for (const p of (s.payments ?? []) as (Pay & { refund?: boolean })[]) {
    const k = payKind(p); if (k === 'free') continue;
    const t = Date.parse(p.ts), d = mskDay(t), i = idx.get(d), a = +p.amount || 0;
    const add = (o: typeof total) => { if (k === 'stars') o.stars += a; else o.rub += a; if (a > 0) o.n++; };
    add(total); if (d === mskDay(now)) add(today); if (now - t < 7 * DAY) add(week); if (i != null) add(month);
    if (i != null) { if (k === 'stars') stars[i] += a; else (rub[(p.method as 'sbp' | 'card' | 'crypto')] ?? rub.other)[i] += a; }
    const u = byUser.get(s.user_id), nk = nicks.get(s.user_id);
    recent.push({ ts: p.ts, amount: a, method: p.method, period: p.period, refund: !!p.refund, user: s.user_id, name: u ? nameOfU(u) : '—', nick: nk?.username ?? null });
  }
  (recent as { ts: string }[]).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const pro = subs.filter(isPro), byMethod: Record<string, number> = {};
  for (const s of pro) byMethod[s.pay_method ?? 'other'] = (byMethod[s.pay_method ?? 'other'] ?? 0) + 1;
  const trials = await rowsAll<{ user_id: string; started_at: string }>('pro_trials', 'user_id, started_at', 'started_at');
  const subBy = new Map(subs.map((s) => [s.user_id, s]));
  const converted = (trials ?? []).filter((t: { user_id: string; started_at: string }) => (subBy.get(t.user_id)?.payments ?? [])
    .some((p) => payKind(p) !== 'free' && +p.amount > 0 && Date.parse(p.ts) > Date.parse(t.started_at))).length;
  const since = (n: number) => users.filter((u) => now - Date.parse(u.created_at) < n * DAY).length;
  // Сегодня (МСК): новые люди, запуски бота, кто записывал сделки, пробные
  const td = mskDay(now), t0 = Date.parse(td + 'T00:00:00+03:00');
  const tTrades = trades.filter((t) => mskDay(Date.parse(t.ts)) === td);
  const { count: tStarts, error: tse } = await admin.from('bot_starts').select('tg_id', { count: 'exact', head: true }).gte('at', new Date(t0).toISOString());
  const { data: fu } = await admin.from('feature_usage').select('user_id').eq('day', td).limit(5000);
  const todayBox = { signups: users.filter((u) => Date.parse(u.created_at) >= t0).length, starts: tse ? null : tStarts ?? 0,
    active: new Set([...(fu ?? []).map((x: { user_id: string }) => x.user_id), ...tTrades.map((t) => t.user_id)]).size,
    traders: new Set(tTrades.map((t) => t.user_id)).size, trades: tTrades.length,
    trials: (await rowsAll<{ started_at: string }>('pro_trials', 'started_at', 'started_at', (q) => q.gte('started_at', new Date(t0).toISOString())).catch(() => [])).length };
  return {
    today: todayBox,
    users: { total: users.length, tg: users.filter((u) => isTg(u.email)).length, banned: users.filter(isBanned).length, d1: since(1), d7: since(7), d30: since(30),
      seen7: users.filter((u) => u.last_sign_in_at && now - Date.parse(u.last_sign_in_at) < 7 * DAY).length },
    pro: { now: pro.length, byMethod, trialActive: pro.filter((s) => s.pay_method === 'trial').length },
    trials: { total: (trials ?? []).length, converted },
    trades: { total: trades.length, d7: trades.filter((t) => now - Date.parse(t.ts) < 7 * DAY).length },
    money: { total, today, week, month },
    days, signups, rub, stars, active, recent: recent.slice(0, 12),
  };
}

// Воронка и источники для админки. Когорта — аккаунты, созданные за период (days = 0 — за всё время)
async function adminGrowth(days: number) {
  const now = Date.now(), from = days ? now - days * DAY : 0;
  type St = { tg_id: number; src: string; at: string };
  const [users, subs, trades, trials, tgs, refs, partners, starts] = await Promise.all([allUsers(), allSubs(), allTrades('user_id'),
    rowsAll<{ user_id: string }>('pro_trials', 'user_id', 'user_id'), rowsAll<TgRow>('tg_users', 'tg_id, user_id', 'tg_id'),
    rowsAll<{ tg_id: number; code: string }>('partner_refs', 'tg_id, code', 'tg_id'), rowsAll<{ code: string; name: string }>('partners', 'code, name', 'code'),
    rowsAll<St>('bot_starts', 'tg_id, src, at', 'tg_id').catch((): St[] | null => null)]);
  const tgOf = new Map(tgs.map((t) => [t.user_id, Number(t.tg_id)])), refOf = new Map(refs.map((r) => [Number(r.tg_id), r.code]));
  const pName = new Map(partners.map((p) => [p.code, p.name || p.code])), startOf = new Map((starts ?? []).map((x) => [Number(x.tg_id), x]));
  const withTrade = new Set(trades.map((t) => t.user_id)), trialSet = new Set(trials.map((t) => t.user_id));
  // Кто сколько заплатил сам (подарок засчитываем покупателю)
  const paid = new Map<string, { rub: number; stars: number }>();
  for (const sb of subs) for (const p of (sb.payments ?? []) as (Pay & { gift_from?: string; refund?: boolean })[]) {
    const k = payKind(p); if (k === 'free' || p.refund || !(+p.amount > 0)) continue;
    const who = p.gift_from || sb.user_id, o = paid.get(who) ?? { rub: 0, stars: 0 };
    if (k === 'stars') o.stars += +p.amount; else o.rub += +p.amount; paid.set(who, o);
  }
  // Источник: партнёр (по его ссылке) → метка первого запуска бота → «без метки» (пришли до учёта или с сайта)
  const SRC: Record<string, string> = { direct: 'Напрямую (без метки в ссылке)', channel: 'Канал @P2ProChannel', none: 'Неизвестно (до начала учёта или с сайта)' };
  const srcOf = (tg?: number) => {
    if (tg == null) return 'none';
    const r = refOf.get(tg); if (r) return 'p_' + r;
    return startOf.get(tg)?.src ?? 'none';
  };
  const label = (k: string) => k.startsWith('p_') ? '🤝 ' + (pName.get(k.slice(2)) ?? k.slice(2)) : SRC[k] ?? 'Ссылка с меткой «' + k + '»';
  type Row = { key: string; label: string; starts: number; accounts: number; trade: number; trial: number; paid: number; rub: number; stars: number };
  const S = new Map<string, Row>(), row = (k: string) => S.get(k) ?? S.set(k, { key: k, label: label(k), starts: 0, accounts: 0, trade: 0, trial: 0, paid: 0, rub: 0, stars: 0 }).get(k)!;
  const f = { starts: null as number | null, accounts: 0, trade: 0, trial: 0, paid: 0, rub: 0, stars: 0 };
  if (starts) { f.starts = 0; for (const x of starts) if (Date.parse(x.at) >= from) { f.starts++; row(refOf.get(Number(x.tg_id)) ? 'p_' + refOf.get(Number(x.tg_id)) : x.src).starts++; } }
  for (const u of users) {
    if (Date.parse(u.created_at) < from) continue;
    const r = row(srcOf(tgOf.get(u.id))), pd = paid.get(u.id);
    f.accounts++; r.accounts++;
    if (withTrade.has(u.id)) { f.trade++; r.trade++; }
    if (trialSet.has(u.id)) { f.trial++; r.trial++; }
    if (pd) { f.paid++; r.paid++; f.rub += pd.rub; f.stars += pd.stars; r.rub += pd.rub; r.stars += pd.stars; }
  }
  const first = (starts ?? []).reduce((m, x) => Math.min(m, Date.parse(x.at)), Infinity);
  return { funnel: f, sources: [...S.values()].sort((a, b) => b.accounts - a.accounts || b.starts - a.starts), trackedSince: Number.isFinite(first) ? new Date(first).toISOString() : null, startsOn: !!starts };
}

async function adminUsers() {
  const [users, subs, nicks, trades] = await Promise.all([allUsers(), allSubs(), nicksMap(), allTrades()]);
  const subBy = new Map(subs.map((s) => [s.user_id, s])), tr = new Map<string, { n: number; last: number }>();
  for (const t of trades) { const x = tr.get(t.user_id) ?? { n: 0, last: 0 }; x.n++; x.last = Math.max(x.last, Date.parse(t.updated_at)); tr.set(t.user_id, x); }
  return users.map((u) => {
    const s = subBy.get(u.id) ?? null, nk = nicks.get(u.id), t = tr.get(u.id);
    const paid = (s?.payments ?? []).filter((p) => payKind(p) === 'rub').reduce((a, p) => a + (+p.amount || 0), 0);
    return { id: u.id, name: nameOfU(u), nick: nk?.username ?? null, tg: nk?.tg_id ?? null, email: isTg(u.email) ? null : u.email ?? null,
      created: u.created_at, seen: u.last_sign_in_at ?? null, banned: isBanned(u), pro: isPro(s), until: s?.pro_until ?? null, method: s?.pay_method ?? null,
      trades: t?.n ?? 0, lastTrade: t?.last ? new Date(t.last).toISOString() : null, paid };
  });
}

// Аватарку в профиле человек может подменить на любой адрес (например, чтобы узнать IP владельца) — показываем только из нашего хранилища
const ownAvatar = (v: unknown) => typeof v === 'string' && v.startsWith(`${SB_URL}/storage/v1/object/public/avatars/`) ? v : null;
const nk0 = (nicks: Map<string, { tg_id?: number; username?: string | null }>, id: string) => Number(nicks.get(id)?.tg_id ?? 0) || null;
// Подробности для карточки пользователя в админке: активность по сделкам, откуда пришёл, канал, функции, кнопки бота
async function adminUserMore(id: string, tgId: number | null, list: { ts: string; data: ATrade['data'] }[]) {
  const now = Date.now(), d7 = now - 7 * DAY, d30 = now - 30 * DAY;
  const cnt = (m: Record<string, number>, k?: string) => { if (k) m[k] = (m[k] ?? 0) + 1; };
  const ex: Record<string, number> = {}, bank: Record<string, number> = {}, mode: Record<string, number> = {}, curN: Record<string, number> = {};
  const days = new Set<string>(), days30 = new Set<string>(), turnover: Record<string, number> = {};
  let n7 = 0, n30 = 0;
  for (const t of list) {
    const ts = Date.parse(t.ts), c = t.data?.cur ?? 'RUB', dk = mskDay(ts);
    if (ts >= d7) n7++; if (ts >= d30) { n30++; days30.add(dk); }
    days.add(dk); cnt(ex, t.data?.ex); cnt(bank, t.data?.bank && t.data.bank !== '—' ? t.data.bank : undefined); cnt(mode, t.data?.mode ?? 'deal'); cnt(curN, c);
    turnover[c] = (turnover[c] ?? 0) + (+(t.data?.sum ?? 0) || 0);
  }
  const top = (m: Record<string, number>, k = 3) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, n]) => ({ name, n }));
  const cur = top(curN, 1)[0]?.name ?? 'RUB', main = list.filter((t) => (t.data?.cur ?? 'RUB') === cur);
  const byDay: Record<string, number> = {}; let plus = 0, sumP = 0;
  for (const t of main) { const p = +(t.data?.profit ?? 0) || 0; sumP += p; if (p > 0) plus++; const k = mskDay(Date.parse(t.ts)); byDay[k] = (byDay[k] ?? 0) + p; }
  const best = Object.entries(byDay).sort((a, b) => b[1] - a[1])[0];
  // Откуда пришёл, подписка на канал, кнопки бота, напоминание ушедшим, чем пользуется в приложении
  const [ref, start, chan, clicks, wb, usage] = await Promise.all([
    tgId ? admin.from('partner_refs').select('code, at').eq('tg_id', tgId).maybeSingle().then((r: { data: { code: string; at: string } | null }) => r.data) : null,
    tgId ? admin.from('bot_starts').select('src, at').eq('tg_id', tgId).maybeSingle().then((r: { data: { src: string; at: string } | null }) => r.data, () => null) : null,
    tgId ? tg('getChatMember', { chat_id: CHANNEL, user_id: tgId }).then((r) => r?.ok ? ['creator', 'administrator', 'member'].includes(r.result?.status) || (r.result?.status === 'restricted' && !!r.result?.is_member) : null) : null,
    tgId ? rowsAll<{ action: string; cnt: number }>('bot_clicks', 'action, cnt', 'day', (q) => q.eq('tg_id', tgId)).catch(() => []) : [],
    stGet<{ at?: number } | null>('wb:' + id, null).catch(() => null),
    rowsAll<{ day: string; feature: string; cnt: number }>('feature_usage', 'day, feature, cnt', 'day', (q) => q.eq('user_id', id).gte('day', mskDay(d30))).catch(() => []),
  ]);
  let pName: string | null = null;
  if (ref?.code) pName = (await admin.from('partners').select('name').eq('code', ref.code).maybeSingle()).data?.name || ref.code;
  const clickBy: Record<string, number> = {}; for (const c of clicks) clickBy[c.action] = (clickBy[c.action] ?? 0) + c.cnt;
  const featBy: Record<string, number> = {}; let lastUse = ''; for (const f of usage) { featBy[f.feature] = (featBy[f.feature] ?? 0) + f.cnt; if (f.day > lastUse) lastUse = f.day; }
  return {
    n7, n30, days: days.size, days30: days30.size, first: list.length ? list[list.length - 1].ts : null, last: list[0]?.ts ?? null,
    cur, turnover, avg: main.length ? sumP / main.length : 0, plusPct: main.length ? Math.round(plus / main.length * 100) : 0,
    best: best && best[1] > 0 ? { day: best[0], sum: best[1] } : null, ex: top(ex), bank: top(bank), mode,
    source: ref?.code ? { kind: 'partner', name: pName, at: ref.at } : start ? { kind: 'link', name: start.src, at: start.at } : null,
    channel: chan, clicks: clickBy, winback: wb?.at ?? null, feats: top(featBy, 6), lastUse: lastUse || null,
  };
}
async function adminUser(id: string) {
  const u = await userById(id); if (!u) return null;
  const [s, price, nicks] = await Promise.all([subOf(id), priceOf(id), nicksMap()]);
  // Все сделки постранично (база отдаёт не больше 1000 строк за раз), новые — первыми
  const list = (await rowsAll<{ ts: string; data: ATrade['data'] }>('trades', 'ts, data', 'ts', (q) => q.eq('user_id', id).eq('deleted', false))).reverse();
  const profit: Record<string, number> = {};
  for (const t of list) { const c = t.data?.cur ?? 'RUB'; profit[c] = (profit[c] ?? 0) + (+(t.data?.profit ?? 0) || 0); }
  const more = await adminUserMore(id, nk0(nicks, id), list).catch((e) => { console.error('user more', e); return null; });
  const { data: promos } = await admin.from('promo_uses').select('code, used_at').eq('user_id', id);
  const { data: trial } = await admin.from('pro_trials').select('started_at, ends_at').eq('user_id', id).maybeSingle();
  const nk = nicks.get(id);
  return { id, name: nameOfU(u), nick: nk?.username ?? null, tg: nk?.tg_id ?? null, email: isTg(u.email) ? null : u.email ?? null,
    created: u.created_at, seen: u.last_sign_in_at ?? null, banned: isBanned(u), avatar: ownAvatar(u.user_metadata?.avatar),
    sub: s ? { pro: isPro(s), since: s.pro_since, until: s.pro_until, method: s.pay_method, period: s.period, payments: s.payments ?? [] } : null,
    price, trial: trial ?? null, promos: promos ?? [], tradeCount: list.length, profit,
    more, trades: list.slice(0, 15).map((t) => ({ ts: t.ts, ex: t.data.ex ?? '', bank: t.data.bank ?? '', mode: t.data.mode ?? 'deal', sum: +(t.data.sum ?? 0), profit: +(t.data.profit ?? 0), cur: t.data.cur ?? 'RUB' })) };
}

// Рассылка текстом со страницы: тот же список получателей, что и в боте, итог придёт владельцу в бот
async function broadcastText(text: string, aud: Aud) {
  const ids = await recipients(aud), markup = aud === 'exp' || aud === 'free' ? openBtn('⭐ Продлить PRO') : openBtn();
  let ok = 0;
  const one = async (id: number) => {
    let r = await tg('sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup });
    if (r?.error_code === 429) { await sleep((r.parameters?.retry_after ?? 3) * 1000); r = await tg('sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup }); }
    if (r?.ok) ok++;
  };
  for (let i = 0; i < ids.length; i += 25) { await Promise.all(ids.slice(i, i + 25).map(one)); if (i + 25 < ids.length) await sleep(1000); }
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `📣 <b>Рассылка ${AUD[aud]} (с сайта) завершена</b>\nДоставлено: ${ok} из ${ids.length}` });
}
// Текст рассылки и личного сообщения: экранируем всё, кроме **жирного** — его превращаем в <b>
const fmtText = (t: string) => esc(t.slice(0, 3500)).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');

/* ---------- Партнёрские ссылки ---------- */
// Ссылка партнёра: https://t.me/P2ProAppBot?start=p_КОД. Доля партнёра — процент со всех оплат людей, пришедших по ней.
// Сами деньги никуда не уходят: админка только считает, сколько должны партнёру, выплаты владелец отмечает вручную
const PCODE = /^[a-z0-9_]{2,24}$/;
const partnerLink = (code: string) => `https://t.me/P2ProAppBot?start=p_${code}`;
// Запоминаем только новых: у кого ещё нет аккаунта P2Pro и кто не пришёл раньше по другой ссылке
async function partnerJoin(from: { id: number; first_name?: string; username?: string }, raw: string) {
  const code = raw.toLowerCase();
  if (!PCODE.test(code)) return;
  const { data: p } = await admin.from('partners').select('*').eq('code', code).maybeSingle();   // '*' — работает и без колонки tg_id
  if (!p?.active || Number(p.tg_id) === from.id) return;   // партнёр по своей же ссылке — не реферал
  const { data: had } = await admin.from('tg_users').select('tg_id').eq('tg_id', from.id).maybeSingle();
  if (had) return;
  const name = (from.username ? '@' + from.username : from.first_name ?? '').slice(0, 64);
  const { data: ins, error } = await admin.from('partner_refs').upsert({ tg_id: from.id, code, name }, { onConflict: 'tg_id', ignoreDuplicates: true }).select('tg_id');
  if (error || !ins?.length) return;
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `🤝 По ссылке партнёра <b>${esc(p.name || code)}</b> пришёл новый человек: ${esc(name) || 'без имени'}` });
  if (p.tg_id && !await pcMuted(code)) await tg('sendMessage', { chat_id: p.tg_id, text: '👥 По вашей ссылке пришёл новый человек! Статистика — /partner' });
}
// Партнёр может выключить уведомления о переходах и оплатах (кнопка в кабинете). Хранится в bot_state — без изменений в базе
const pcMuted = (code: string) => stGet<boolean>('pmute:' + code, false).catch(() => false);
// Покупка от человека, пришедшего по ссылке партнёра: пишем владельцу и самому партнёру (без имени покупателя)
async function partnerSales(subs: NonNullable<Sub>[], since: number, until: number) {
  for (const sb of subs) for (const p of (sb.payments ?? []) as (Pay & { gift_from?: string; refund?: boolean })[]) {
    const t = Date.parse(p.ts), k = payKind(p);
    if (!(+p.amount > 0) || p.refund || k === 'free' || t <= since || t > until) continue;
    const payer = p.gift_from || sb.user_id;
    const { data: tu } = await admin.from('tg_users').select('tg_id').eq('user_id', payer).maybeSingle();
    if (!tu) continue;
    const { data: ref } = await admin.from('partner_refs').select('code, at').eq('tg_id', tu.tg_id).maybeSingle();
    if (!ref || Date.parse(ref.at) > t) continue;   // пришёл по ссылке позже этой оплаты — не его
    const { data: pr } = await admin.from('partners').select('*').eq('code', ref.code).maybeSingle();
    if (!pr) continue;
    const amt = k === 'stars' ? `${(+p.amount).toLocaleString('ru-RU')} ⭐` : `${(+p.amount).toLocaleString('ru-RU')} ₽`;
    const share = k === 'stars' ? `${Math.floor(+p.amount * +pr.pct / 100).toLocaleString('ru-RU')} ⭐` : `${r2(+p.amount * +pr.pct / 100).toLocaleString('ru-RU')} ₽`;
    const per = p.period === 'y' ? 'год' : 'месяц', u = await userById(sb.user_id);
    await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML',
      text: `🤝💰 <b>Покупка по ссылке партнёра ${esc(pr.name || pr.code)}</b>\nPRO · ${per} · ${amt}${p.gift_from ? ' · 🎁 подарок' : ''}\n${u ? who(u) : ''}\nДоля партнёра (${+pr.pct}%): <b>${share}</b>` });
    if (pr.tg_id && !await pcMuted(pr.code)) await tg('sendMessage', { chat_id: pr.tg_id, parse_mode: 'HTML',
      text: `💰 <b>Новая оплата от вашего человека!</b>\nPRO на ${per} · ${amt}\nВаша доля: <b>+${share}</b>\n\nВся статистика — /partner` });
  }
}
// Таблица целиком (Supabase отдаёт по 1000 строк)
// Сортировка по ключу обязательна: без неё страницы могут повторять или терять строки
// deno-lint-ignore no-explicit-any
async function rowsAll<T>(table: string, cols: string, key: string, where?: (q: any) => any): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 1e6; from += 1000) {
    const base = admin.from(table).select(cols);
    const { data, error } = await (where ? where(base) : base).order(key).range(from, from + 999);
    if (error) throw error;
    out.push(...(data as unknown as T[]));
    if ((data ?? []).length < 1000) break;
  }
  return out;
}
type TgRow = { user_id: string; tg_id: number; username: string | null };
type PRow = { code: string; name: string; pct: number; note: string; active: boolean; created_at: string; tg_id?: number | null; tg_name?: string };
type PRef = { tg_id: number; code: string; name: string; at: string };
type PPay = { id: number; code: string; amount: number; cur: string; note: string; at: string };
const r2 = (v: number) => Math.round(v * 100) / 100;
// Всё по партнёрам сразу: кто пришёл, сколько заплатил после перехода, доля партнёра, выплачено и долг
async function partnerData() {
  const [ps, refs, pays, tgs, subs] = await Promise.all([
    rowsAll<PRow>('partners', '*', 'code'), rowsAll<PRef>('partner_refs', 'tg_id, code, name, at', 'tg_id'), rowsAll<PPay>('partner_payouts', '*', 'id'),
    rowsAll<TgRow>('tg_users', 'user_id, tg_id, username', 'tg_id'), allSubs()]);
  const tgBy = new Map(tgs.map((t) => [Number(t.tg_id), t])), subBy = new Map(subs.map((s) => [s.user_id, s]));
  // Кто платил: подарок PRO лежит в подписке получателя, но деньги — того, кто дарил (gift_from).
  // Возврат по счёту относим тому же, кто этот счёт оплатил
  type PayX = Pay & { gift_from?: string; invoice?: string; refund?: boolean };
  const invPayer = new Map<string, string>(), paidBy = new Map<string, PayX[]>();
  for (const sb of subs) for (const p of (sb.payments ?? []) as PayX[]) if (p.invoice && !p.refund && +p.amount > 0) invPayer.set(p.invoice, p.gift_from || sb.user_id);
  for (const sb of subs) for (const p of (sb.payments ?? []) as PayX[]) {
    const who = (p.refund && p.invoice ? invPayer.get(p.invoice) : p.gift_from) || sb.user_id;
    if (!paidBy.has(who)) paidBy.set(who, []);
    paidBy.get(who)!.push(p);
  }
  const people = refs.map((r) => {
    const t = tgBy.get(Number(r.tg_id)), s = t ? subBy.get(t.user_id) : undefined;
    let rub = 0, stars = 0, n = 0;
    // Считаем только оплаты после перехода по ссылке. Возвраты записаны отрицательной суммой — они уменьшают долю
    for (const p of (t ? paidBy.get(t.user_id) ?? [] : []) as Pay[]) {
      if (Date.parse(p.ts) < Date.parse(r.at)) continue;
      const k = payKind(p); if (k === 'free') continue;
      if (k === 'stars') stars += +p.amount || 0; else rub += +p.amount || 0;
      if (+p.amount > 0) n++;
    }
    return { tg: Number(r.tg_id), code: r.code, at: r.at, label: r.name, user: t?.user_id ?? null, nick: t?.username ?? null, registered: !!t, pro: isPro(s ?? null), rub, stars, n };
  });
  const list = ps.map((p) => {
    const mine = people.filter((x) => x.code === p.code), pp = pays.filter((x) => x.code === p.code), k = +p.pct / 100;
    const rub = mine.reduce((a, x) => a + x.rub, 0), stars = mine.reduce((a, x) => a + x.stars, 0);
    const paidRub = pp.filter((x) => x.cur === 'rub').reduce((a, x) => a + +x.amount, 0), paidStars = pp.filter((x) => x.cur === 'stars').reduce((a, x) => a + +x.amount, 0);
    const shareRub = r2(Math.max(0, rub) * k), shareStars = Math.floor(Math.max(0, stars) * k);
    return { ...p, pct: +p.pct, link: partnerLink(p.code), joined: mine.length, registered: mine.filter((x) => x.registered).length, payers: mine.filter((x) => x.n > 0).length,
      pro: mine.filter((x) => x.pro).length, rub: r2(rub), stars, shareRub, shareStars, paidRub: r2(paidRub), paidStars, owedRub: r2(shareRub - paidRub), owedStars: shareStars - paidStars };
  });
  return { list, people, pays };
}
async function partnerSave(b: Record<string, unknown>) {
  const code = String(b.code ?? '').trim().toLowerCase(), pct = Number(b.pct);
  if (!PCODE.test(code)) throw new Error('Код — от 2 до 24 знаков: латиница, цифры, _');
  if (!Number.isFinite(pct) || pct < 0 || pct > 90) throw new Error('Процент — от 0 до 90');
  const row = { name: String(b.name ?? '').trim().slice(0, 60), pct: r2(pct), note: String(b.note ?? '').trim().slice(0, 300), active: b.active !== false };
  if (b.create) {
    const { error } = await admin.from('partners').insert({ code, ...row });
    if (error) throw new Error(error.code === '23505' ? 'Такой код уже занят' : error.message);
  } else {
    const { data, error } = await admin.from('partners').update(row).eq('code', code).select('code');
    if (error) throw error; if (!data?.length) throw new Error('Партнёр не найден');
  }
}

// Выгрузка пользователей в таблицу (CSV, открывается в Excel): файл приходит владельцу в бот — так он доступен и с телефона
const CSV_HEAD = ['Имя', 'Ник', 'Telegram id', 'Почта', 'Регистрация', 'Последний вход', 'Статус', 'PRO до', 'Способ', 'Сделок', 'Последняя сделка', 'Заплатил, ₽', 'Партнёр'];
const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;   // чтобы Excel не принял имя за формулу
  return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const mskTime = (v: string | null) => v ? new Date(Date.parse(v) + 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '';
const METHOD_RU: Record<string, string> = { sbp: 'СБП', card: 'Карта', crypto: 'Крипта', stars: 'Звёзды', gift: 'Подарок', promo: 'Промокод', trial: 'Пробный' };
async function usersExport() {
  const [users, refs] = await Promise.all([adminUsers(), rowsAll<PRef>('partner_refs', 'tg_id, code', 'tg_id')]);
  const refBy = new Map(refs.map((r) => [Number(r.tg_id), r.code]));
  const rows = users.map((u) => [u.name, u.nick ? '@' + u.nick : '', u.tg ?? '', u.email ?? '', mskTime(u.created), mskTime(u.seen),
    u.banned ? 'Заблокирован' : u.pro ? (u.method === 'trial' ? 'Пробный' : 'PRO') : 'Free', u.pro ? mskTime(u.until) : '', u.method ? METHOD_RU[u.method] ?? u.method : '',
    u.trades, mskTime(u.lastTrade), u.paid || '', u.tg ? refBy.get(Number(u.tg)) ?? '' : '']);
  const csv = '﻿' + [CSV_HEAD, ...rows].map((r) => r.map(csvCell).join(';')).join('\r\n');
  const name = `P2Pro-users-${mskDay(Date.now())}.csv`, fd = new FormData();
  fd.append('chat_id', String(ADMIN_ID)); fd.append('caption', `👥 Пользователи P2Pro: ${users.length}. Файл открывается в Excel и Google Таблицах`);
  fd.append('document', new Blob([csv], { type: 'text/csv' }), name);
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
  return { ok: true, n: users.length, sent: !!r?.ok, csv, name };
}

/* ---------- Общий чёрный список мошенников (22-blacklist.sql) ---------- */
// Пользователь PRO жалуется на ник со скрином → владельцу приходит жалоба с кнопками (и она же в админке) →
// одобренные жалобы и есть общая база. Кто пожаловался, другим не показываем. Скрины — в закрытом хранилище bl-proofs
const BL_KINDS: Record<string, string> = { nopay: 'Не оплатил', cancel: 'Отменил после оплаты', fake: 'Фейковый чек', third: 'Третьи лица', rude: 'Грубость, угрозы', other: 'Другое' };
const BL_REASONS = ['Нет доказательств на скрине', 'Спор по сделке, не мошенничество', 'Повторная жалоба', 'Ложная жалоба'];
const BL_FALSE = 'Ложная жалоба';   // такой отказ — это ещё и предупреждение автору
const BL_WARN_MAX = 3;              // после стольких предупреждений жаловаться больше нельзя (владелец может сбросить в админке)
// Предупреждения за ложные жалобы и жалобы, которые потом обжаловали — счётчик на человека
const blWarns = async (uid: string | null) => uid ? (await stGet<{ n: number }>('blw:' + uid, { n: 0 })).n : 0;
async function blWarn(uid: string, text: string) {
  const n = await blWarns(uid) + 1;
  await stSet('blw:' + uid, { n, at: Date.now() });
  const tail = n >= BL_WARN_MAX ? `

🚫 Это ${n}-е предупреждение — возможность подавать жалобы отключена.` : `

Предупреждение ${n} из ${BL_WARN_MAX}: после ${BL_WARN_MAX}-го подавать жалобы будет нельзя.`;
  await notify(uid, text + tail + `

Не согласны? Напишите в поддержку ${SUPPORT.replace('https://t.me/', '@')} и приложите доказательства.`, kb([[{ text: '💬 Поддержка', url: SUPPORT }]]));
  return n;
}
const BL_REWARDS: Record<string, string> = { d3: '+3 дня PRO', d7: '+7 дней PRO', d30: '+30 дней PRO', p20: 'скидка 20%', p50: 'скидка 50%', no: 'без награды' };
type BlRow = { id: number; nick: string; shown: string; kind: string; kind_text: string; note: string; proofs: string[]; reporter: string | null;
  status: string; reason: string; reward: string; created_at: string; decided_at: string | null; exchange: string; uid: string; mask: string; req: string; fdx: string };
type BlSum = { nick: string; shown: string; n: number; first: string; last: string; added: string; kinds: Record<string, number> };
// Ник для поиска: без @, без лишних пробелов, в нижнем регистре. Так же ник ищется у контрагентов в приложении
const blNick = (v: unknown) => String(v ?? '').trim().replace(/^@+/, '').replace(/\s+/g, ' ').slice(0, 40).toLowerCase();
const blOkNick = (n: string) => n.length >= 2 && !/[\u0000-\u001f<>]/.test(n);
const blKind = (r: { kind: string; kind_text: string }) => (r.kind === 'other' && r.kind_text) ? r.kind_text : BL_KINDS[r.kind] ?? 'Другое';
const blAt = (n: string) => '@' + n;

/* ---------- Fraudex: база мошенников партнёра. Проверка контрагента и отправка наших одобренных жалоб ---------- */
// Ключ — в Supabase → Edge Functions → Secrets (FRAUDEX_API_KEY). Без ключа всё работает как раньше, просто без Fraudex
const FDX_KEY = Deno.env.get('FRAUDEX_API_KEY') ?? '';
const FDX_URL = 'https://fraudex-api.fraudex-service.top';
// Биржи Fraudex (API v2): для проверки и жалобы достаточно type, exchange и nick. uid и mask Fraudex игнорирует — не отправляем.
// Ник Fraudex сверяет точно, с учётом регистра, поэтому регистр не меняем. Значение — максимальная длина ника
const FDX_EX: Record<string, { nick: number }> = {
  bybit: { nick: 100 }, htx: { nick: 100 }, gate: { nick: 100 }, mexc: { nick: 100 }, bitget: { nick: 100 }, rapira: { nick: 100 },
  cryptobot: { nick: 255 }, binance: { nick: 255 }, xrocket: { nick: 255 }, abcex: { nick: 255 }, kucoin: { nick: 255 } };
const BL_EXCH = [...Object.keys(FDX_EX), 'okx', 'other'];   // биржи, которые можно выбрать в жалобе (okx и other во Fraudex не уходят)
const FDX_BIG = (d: string) => /^[1-9][0-9]{0,18}$/.test(d) && (d.length < 19 || d <= '9223372036854775807');   // число до 2^63−1, как просит Fraudex
const fdxCtl = (v: string) => /[\u0000-\u001f\u007f]/.test(v);
type FdxIds = { exchange?: unknown; nick?: unknown };
// Контрагент на бирже: биржа из списка Fraudex + ник (регистр сохраняем), иначе null
function fdxAgent(o: FdxIds) {
  const ex = String(o.exchange ?? '').toLowerCase().trim(), r = FDX_EX[ex]; if (!r) return null;
  const nick = String(o.nick ?? '').trim().replace(/^@+/, '');
  if (!nick || nick.length > r.nick || fdxCtl(nick)) return null;
  return { type: 'agent', exchange: ex, nick };
}
// Реквизит: карта — 16 или 19 цифр; телефон — мобильный РФ/КЗ (+7…) или Узбекистана (+998…), приводим к виду +79991234567
function fdxReq(v: unknown) {
  const raw = String(v ?? '').trim(), d = raw.replace(/[\s()+-]/g, '');
  if (!raw || raw.length > 24 || !/^\d+$/.test(d)) return null;
  if ((d.length === 16 || d.length === 19) && FDX_BIG(d)) return { type: 'requisite', kind: 'card', value: d };
  if (d.length === 10) return { type: 'requisite', kind: 'phone', value: '+7' + d };
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) return { type: 'requisite', kind: 'phone', value: '+7' + d.slice(1) };
  if (d.length === 12 && d.startsWith('998')) return { type: 'requisite', kind: 'phone', value: '+' + d };
  return null;
}
function fdxTg(v: unknown) {
  const raw = String(v ?? '').trim().replace(/^@+/, '');
  if (/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(raw)) return { type: 'telegram', username: '@' + raw };
  if (FDX_BIG(raw)) return { type: 'telegram', telegram_id: raw };
  return null;
}
// Дополнительная цель жалобы (поле req): карта или телефон, либо Telegram — «@username» или «tg:123456789».
// Числовой ID пишем только с префиксом tg:, иначе его не отличить от телефона
function fdxExtra(v: unknown) {
  const raw = String(v ?? '').trim();
  if (/^tg:/i.test(raw)) { const id = raw.slice(3).trim(); return FDX_BIG(id) ? { type: 'telegram', telegram_id: id } : null; }
  if (raw.startsWith('@')) return fdxTg(raw);
  return fdxReq(raw);
}
async function fdx(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  try {
    const r = await fetch(FDX_URL + path, { method: 'POST', headers: { 'X-API-KEY': FDX_KEY, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, data: { detail: String((e as Error)?.message ?? e) } }; }
}
// Одобренную жалобу — во Fraudex: ник с данными биржи и/или карта, телефон. ID отзыва у них — p2pro-<номер жалобы>
async function fdxPush(r: BlRow) {
  if (!FDX_KEY || !BL_NEW || r.fdx === 'sent') return r.fdx ?? '';
  const targets = [fdxAgent({ exchange: r.exchange, nick: r.shown || r.nick }), fdxExtra(r.req)].filter(Boolean);
  if (!targets.length) return '';
  const text = (blKind(r) + (r.note ? '. ' + r.note : '')).replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 5000);
  const res = await fdx('/v1/blacklist/reviews/add', { id: 'p2pro-' + r.id, text, targets });
  const mark = res.status === 200 || res.status === 201 ? 'sent' : ('err:' + res.status + ' ' + JSON.stringify(res.data?.detail ?? '')).slice(0, 290);
  await admin.from('bl_reports').update({ fdx: mark }).eq('id', r.id);
  if (mark !== 'sent') console.error('fdx add', r.id, mark);
  return mark;
}
// Снятые жалобы — удаляем и из Fraudex (404 — значит, там её уже нет)
async function fdxDrop(rows: BlRow[]) {
  for (const r of rows) {
    if (!FDX_KEY || !BL_NEW || r.fdx !== 'sent') continue;
    const res = await fdx('/v1/blacklist/reviews/delete', { id: 'p2pro-' + r.id });
    if (res.status === 200 || res.status === 404) await admin.from('bl_reports').update({ fdx: 'deleted' }).eq('id', r.id);
    else console.error('fdx delete', r.id, res.status, res.data);
  }
}
// Не больше 20 проверок во Fraudex в минуту на человека
const fdxHits = new Map<string, number[]>();
function fdxFlood(uid: string) {
  const now = Date.now(), list = (fdxHits.get(uid) ?? []).filter((t) => now - t < 60e3);
  list.push(now); fdxHits.set(uid, list);
  if (fdxHits.size > 5000) for (const [k, v] of fdxHits) if (now - v[v.length - 1] > 60e3) fdxHits.delete(k);
  return list.length > 20;
}

// Сводка по одобренным жалобам: сколько, когда первая и последняя, какие нарушения
function blSummary(rows: BlRow[]) {
  const m = new Map<string, BlSum>();
  for (const r of rows) {
    const s = m.get(r.nick) ?? { nick: r.nick, shown: r.shown || r.nick, n: 0, first: r.created_at, last: r.created_at, added: r.decided_at ?? r.created_at, kinds: {} };
    s.n++; if (r.created_at < s.first) s.first = r.created_at; if (r.created_at > s.last) s.last = r.created_at;
    const d = r.decided_at ?? r.created_at; if (d < s.added) s.added = d;
    const k = blKind(r); s.kinds[k] = (s.kinds[k] ?? 0) + 1;
    m.set(r.nick, s);
  }
  return m;
}
const BL_COLS_OLD = 'id, nick, shown, kind, kind_text, note, proofs, reporter, status, reason, reward, created_at, decided_at';
let BL_COLS = BL_COLS_OLD + ', exchange, uid, mask, req, fdx';
// Новые колонки (SQL-шаг 32) могли ещё не добавить — тогда работаем по-старому, без данных биржи и Fraudex
let BL_NEW: boolean | null = null, blColsAt = 0;
async function blCols() {
  if (BL_NEW || (BL_NEW === false && Date.now() - blColsAt < 5 * 60e3)) return BL_NEW;   // нет колонок — перепроверяем раз в 5 минут
  blColsAt = Date.now();
  const { error } = await admin.from('bl_reports').select('fdx').limit(1);
  BL_NEW = !error; BL_COLS = BL_NEW ? BL_COLS_OLD + ', exchange, uid, mask, req, fdx' : BL_COLS_OLD;
  if (!BL_NEW) console.error('bl_reports: нет колонок шага 32', error?.message);
  return BL_NEW;
}
async function blApproved(nicks?: string[]): Promise<BlRow[]> {
  if (nicks && !nicks.length) return [];
  if (nicks) {   // частями по 100: длинный список ников не влезет в один адрес запроса
    const out: BlRow[] = [];
    for (let i = 0; i < Math.min(nicks.length, 500); i += 100) {
      const { data, error } = await admin.from('bl_reports').select(BL_COLS).eq('status', 'approved').in('nick', nicks.slice(i, i + 100));
      if (error) throw error; out.push(...(data as BlRow[]));
    }
    return out;
  }
  return rowsAll<BlRow>('bl_reports', BL_COLS, 'id', (q) => q.eq('status', 'approved'));
}
async function blGet(id: number): Promise<BlRow | null> {
  const { data } = await admin.from('bl_reports').select(BL_COLS).eq('id', id).maybeSingle();
  return data as BlRow | null;
}
// Картинка из base64: только JPEG / PNG / WebP и не больше 2 МБ (проверяем по первым байтам, а не по названию)
function blImage(b64: unknown): { bytes: Uint8Array; type: string; ext: string } | null {
  if (typeof b64 !== 'string' || b64.length > 2.8e6) return null;
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(b64.replace(/^data:[^,]*,/, '')), (c) => c.charCodeAt(0)); } catch (_) { return null; }
  if (bytes.length < 100 || bytes.length > 2097152) return null;
  const h = (i: number) => bytes[i];
  if (h(0) === 0xFF && h(1) === 0xD8 && h(2) === 0xFF) return { bytes, type: 'image/jpeg', ext: 'jpg' };
  if (h(0) === 0x89 && h(1) === 0x50 && h(2) === 0x4E && h(3) === 0x47) return { bytes, type: 'image/png', ext: 'png' };
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return { bytes, type: 'image/webp', ext: 'webp' };
  return null;
}
async function blUpload(dir: string, id: number, imgs: { bytes: Uint8Array; type: string; ext: string }[]) {
  const paths: string[] = [];
  for (const [i, im] of imgs.entries()) {
    const path = `${dir}/${id}-${i + 1}.${im.ext}`;
    const { error } = await admin.storage.from('bl-proofs').upload(path, im.bytes, { contentType: im.type, upsert: true });
    if (error) throw new Error('Не удалось сохранить скрин: ' + error.message);
    paths.push(path);
  }
  if (paths.length) await admin.from('bl_reports').update({ proofs: paths }).eq('id', id);
  return paths;
}
async function blSigned(paths: string[]) {
  if (!paths.length) return [];
  const { data } = await admin.storage.from('bl-proofs').createSignedUrls(paths, 3600);
  return (data ?? []).map((x: { signedUrl: string | null }) => x.signedUrl ?? null);   // порядок как у paths: пропуск — null
}
async function blDownload(path: string) {
  const { data } = await admin.storage.from('bl-proofs').download(path);
  return data ? new Uint8Array(await data.arrayBuffer()) : null;
}

// Жалоба владельцу в бот: скрины + текст + кнопки решения
const blKb = (id: number) => kb([[{ text: '✅ Одобрить', callback_data: `bl:a:${id}` }, { text: '❌ Отклонить', callback_data: `bl:x:${id}` }],
  [{ text: '✏️ Изменить тип нарушения', callback_data: `bl:t:${id}` }], [adminBtn('📋 Подробности','pa:blcard:'+id)]]);
// html = false — обычный текст (админка экранирует сама), true — для сообщений бота с разметкой
async function blWho(uid: string | null, html = true) {
  if (!uid) return 'владелец (вручную)';
  const [u, nick, s] = await Promise.all([userById(uid), tgNick(uid), subOf(uid)]), e = html ? esc : (x: string) => x;
  return `${nick ? '@' + e(nick) : e(u ? nameOf(u) : 'без имени')}${isPro(s) ? ' (PRO)' : ''}`;
}
async function blOwnerCard(r: BlRow) {
  const inBase = (await blApproved([r.nick])).length;
  return `🚩 <b>Новая жалоба</b> · №${r.id}\n\n<b>На кого:</b> ${esc(blAt(r.shown || r.nick))}\n<b>Что случилось:</b> ${esc(blKind(r))}` +
    (r.note ? `\n«${esc(r.note.slice(0, 500))}»` : '') + `\n\n<b>От:</b> ${await blWho(r.reporter)}${(await blWarns(r.reporter)) ? ` · ⚠️ предупреждений: ${await blWarns(r.reporter)}` : ''}\n` +
    (inBase ? `В базе уже: ${inBase} ${plural(inBase, 'жалоба', 'жалобы', 'жалоб')} на этот ник` : 'Этого ника в базе ещё нет');
}
async function blNotifyOwner(r: BlRow, imgs: { bytes: Uint8Array; type: string; ext: string }[]) {
  const text = await blOwnerCard(r);
  if (imgs.length > 1) {   // несколько скринов — альбомом, кнопки отдельным сообщением
    const fd = new FormData();
    fd.append('chat_id', String(ADMIN_ID));
    fd.append('media', JSON.stringify(imgs.map((_, i) => ({ type: 'photo', media: `attach://p${i}` }))));
    imgs.forEach((im, i) => fd.append(`p${i}`, new Blob([im.bytes], { type: im.type }), `proof-${i + 1}.${im.ext}`));
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMediaGroup`, { method: 'POST', body: fd }).catch(() => null);
  } else if (imgs.length === 1 && text.length <= 1000) {
    const fd = new FormData();
    fd.append('chat_id', String(ADMIN_ID)); fd.append('caption', text); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(blKb(r.id)));
    fd.append('photo', new Blob([imgs[0].bytes], { type: imgs[0].type }), `proof.${imgs[0].ext}`);
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (res?.ok) return;
  }
  await tg('sendMessage', { chat_id: ADMIN_ID, text, parse_mode: 'HTML', reply_markup: blKb(r.id) });
}

// Предупреждение всем PRO, у кого этот ник в контрагентах (кроме автора жалобы). Шлём один раз — когда ник впервые попал в базу
async function blWarnContacts(nick: string, sum: BlSum, skip: string | null) {
  const rows = await rowsAll<{ user_id: string }>('counterparties', 'user_id, name_key', 'user_id', (q) => q.in('name_key', [nick, '@' + nick]).eq('deleted', false));
  const users = [...new Set(rows.map((x) => x.user_id))].filter((u) => u !== skip);
  if (!users.length) return 0;
  const subs = new Map((await allSubs()).map((s) => [s.user_id, s]));
  const kinds = Object.keys(sum.kinds).map((k) => k.toLowerCase()).join(', ');
  let n = 0;
  for (const uid of users) {
    if (!isPro(subs.get(uid) ?? null)) continue;
    const ok = await notify(uid, `⚠️ <b>Ваш контрагент ${esc(blAt(sum.shown))} отмечен как мошенник</b>\n` +
      `По нему ${sum.n} ${plural(sum.n, 'подтверждённая жалоба', 'подтверждённые жалобы', 'подтверждённых жалоб')}: ${esc(kinds)}.\n` +
      `Будьте осторожны и проверяйте поступление денег в банке, а не по чеку.`, kb([[{ text: '🛡 Подробнее в P2Pro', web_app: { url: APP } }]]));
    if (ok) n++;
    await sleep(40);
  }
  return n;
}

// Одобрить или отклонить. Меняем только жалобу «на проверке» — двойное нажатие не сработает дважды
async function blDecide(id: number, act: 'approve' | 'reject', o: { reason?: string; kind?: string; kindText?: string } = {}) {
  const patch: Record<string, unknown> = { status: act === 'approve' ? 'approved' : 'rejected', decided_at: new Date().toISOString() };
  if (act === 'reject') patch.reason = (o.reason ?? '').trim().slice(0, 300) || BL_REASONS[0];
  if (o.kind && o.kind in BL_KINDS) { patch.kind = o.kind; patch.kind_text = o.kind === 'other' ? (o.kindText ?? '').trim().slice(0, 60) : ''; }
  const { data, error } = await admin.from('bl_reports').update(patch).eq('id', id).eq('status', 'pending').select(BL_COLS);
  if (error) throw error;
  const r = (data as BlRow[])?.[0];
  if (!r) throw new Error('Жалоба уже рассмотрена или не найдена');
  if (act === 'reject' && r.reason === BL_FALSE && r.reporter) {
    await blWarn(r.reporter, `⚠️ <b>Предупреждение от P2Pro</b>\nВаша жалоба на ${esc(blAt(r.shown))} признана ложной и отклонена.\nПожалуйста, подавайте жалобы только при реальном мошенничестве и с понятными доказательствами.`);
    return { r, sent: true, warned: 0, n: 0 };
  }
  if (act === 'reject') {
    const sent = r.reporter ? await notify(r.reporter, `❌ <b>Жалоба на ${esc(blAt(r.shown))} отклонена</b>\nПричина: ${esc(r.reason)}\n\nЕсли это ошибка — отправьте жалобу заново с более понятным скрином.`, openBtn()) : false;
    return { r, sent, warned: 0, n: 0 };
  }
  const sum = blSummary(await blApproved([r.nick])).get(r.nick)!;
  const sent = r.reporter ? await notify(r.reporter, `✅ <b>Ваша жалоба одобрена</b>\n${esc(blAt(r.shown))} добавлен в общую базу мошенников P2Pro. Спасибо, что помогаете другим!`, openBtn()) : false;
  const warned = sum.n === 1 ? await blWarnContacts(r.nick, sum, r.reporter) : 0;
  const fx = await fdxPush(r).catch((e) => { console.error('fdx', e); return 'err'; });
  return { r, sent, warned, n: sum.n, fx };
}
// Награда автору одобренной жалобы — один раз
async function blReward(id: number, reward: string) {
  if (!(reward in BL_REWARDS)) throw new Error('Неизвестная награда');
  const { data, error } = await admin.from('bl_reports').update({ reward }).eq('id', id).eq('status', 'approved').eq('reward', '').select(BL_COLS);
  if (error) throw error;
  const r = (data as BlRow[])?.[0];
  if (!r) throw new Error('Награда уже выбрана или жалоба не одобрена');
  if (!r.reporter || reward === 'no') return { r, sent: false };
  const u = await userById(r.reporter); if (!u) return { r, sent: false };
  if (reward.startsWith('d')) {
    const days = Number(reward.slice(1));
    const { data: g, error: ge } = await admin.rpc('admin_gift_pro', { p_user: u.id, p_days: days });
    if (ge) throw ge;
    const sent = await notify(u.id, `🎁 <b>Спасибо за жалобу на ${esc(blAt(r.shown))}!</b>\nВ благодарность — <b>+${days} ${plural(days, 'день', 'дня', 'дней')} PRO</b>. PRO действует до ${date((g as { pro_until: string }).pro_until)}.`, openBtn());
    return { r, sent };
  }
  await notify(u.id, `🎁 <b>Спасибо за жалобу на ${esc(blAt(r.shown))}!</b>\nВ благодарность — персональная скидка на PRO, подробности ниже.`, openBtn());
  const d = await setDiscount(u, Number(reward.slice(1)));
  return { r, sent: d.notified };
}
async function blSetKind(id: number, kind: string, text = '') {
  if (!(kind in BL_KINDS)) throw new Error('Неизвестный тип');
  const { error } = await admin.from('bl_reports').update({ kind, kind_text: kind === 'other' ? text.trim().slice(0, 60) : '' }).eq('id', id);
  if (error) throw error;
}
// Снять человека из базы: его одобренные жалобы становятся «сняты», предупреждение у всех пропадёт.
// appeal — человек обжаловал и доказал, что не обманывал: авторам жалоб приходит предупреждение
async function blRemove(nick: string, appeal = false) {
  const { data, error } = await admin.from('bl_reports').update({ status: 'removed', reason: appeal ? 'Обжаловано: человек доказал, что не обманывал' : 'Снято владельцем' })
    .eq('nick', blNick(nick)).eq('status', 'approved').select(BL_COLS);
  if (error) throw error;
  const rows = (data ?? []) as BlRow[];
  await fdxDrop(rows).catch((e) => console.error('fdx drop', e));
  let warned = 0;
  if (appeal) for (const uid of new Set(rows.map((r) => r.reporter).filter(Boolean) as string[])) {
    await blWarn(uid, `ℹ️ <b>Жалоба на ${esc(blAt(rows[0].shown || rows[0].nick))} снята</b>\nЧеловек обжаловал её и предоставил доказательства, что не обманывал, поэтому он убран из общей базы.\n\n⚠️ Пожалуйста, подавайте жалобы только при реальном мошенничестве и с понятными доказательствами.`);
    warned++;
  }
  return { n: rows.length, warned };
}
async function blCounts() {
  const n = async (s: string) => (await admin.from('bl_reports').select('id', { count: 'exact', head: true }).eq('status', s)).count ?? 0;
  const [pending, approved, rejected, base] = await Promise.all([n('pending'), n('approved'), n('rejected'), blApproved().then((r) => blSummary(r).size)]);
  return { pending, approved, rejected, base };
}

// Пост-счётчик для канала: карточка «В базе уже N мошенников» — без ников, только цифры
function blCardSvg(n: number, week: number) {
  const W = 1080, H = 1080;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="18%" cy="10%" r="70%"><stop offset="0" stop-color="#FF6B6B" stop-opacity=".30"/><stop offset="1" stop-color="#FF6B6B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="90%" cy="90%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".14"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <linearGradient id="sh" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FF8A8A"/><stop offset="1" stop-color="#C23B3B"/></linearGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>
  <rect x="100" y="100" width="112" height="112" rx="32" fill="url(#sh)"/>
  <path d="M156 121 l30 11 v22 c0 19 -13 32 -30 38 c-17 -6 -30 -19 -30 -38 v-22 z" fill="none" stroke="#fff" stroke-width="7" stroke-linejoin="round"/>
  <path d="M143 156 l9 9 l17 -19" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="240" y="150" font-family="Onest" font-weight="600" font-size="30" fill="#FF9A9A" letter-spacing="5">ОБЩАЯ БАЗА P2PRO</text>
  <text x="240" y="192" font-family="Onest" font-size="28" fill="#8691A2">проверенные мошенники P2P</text>
  <text x="96" y="600" font-family="Unbounded" font-weight="800" font-size="${n >= 1000 ? 260 : 330}" fill="#FF6B6B" letter-spacing="-12">${n.toLocaleString('ru-RU')}</text>
  <text x="100" y="700" font-family="Unbounded" font-weight="800" font-size="62" fill="#E8ECF2">${plural(n, 'мошенник', 'мошенника', 'мошенников')} в базе</text>
  ${week ? `<rect x="100" y="760" width="${250 + String(week).length * 20}" height="72" rx="36" fill="#3CD38A" fill-opacity=".14"/><text x="132" y="808" font-family="Onest" font-weight="600" font-size="32" fill="#3CD38A">+${week} за неделю</text>` : ''}
  <text x="100" y="960" font-family="Onest" font-size="30" fill="#8691A2">Каждая жалоба проверена по скрину · раздел «Контрагенты»</text>
  <text x="${W - 100}" y="1010" text-anchor="end" font-family="Onest" font-weight="600" font-size="30" fill="#F2B54B">@P2ProAppBot</text></svg>`;
}
async function blPost(chat: number | string, preview = false) {
  const sum = blSummary(await blApproved()), n = sum.size;
  const week = [...sum.values()].filter((s) => Date.now() - Date.parse(s.added) < 7 * DAY).length;
  const caption = `🛡 <b>В общей базе P2Pro уже ${n} ${plural(n, 'мошенник', 'мошенника', 'мошенников')}</b>\n` +
    (week ? `За неделю добавили ${week}. ` : '') + `Проверяйте контрагентов перед сделкой — раздел «Контрагенты» в @P2ProAppBot.`;
  const markup = preview ? kb([[{ text: `📤 Отправить в ${CHANNEL}`, callback_data: 'bl:pg' }]]) : kb([[{ text: '🚀 Открыть P2Pro', url: BOT_LINK }]]);
  try {
    const r = await renderer();
    const png = new r.Resvg(blCardSvg(n, week), { font: { fontBuffers: r.fonts, defaultFontFamily: 'Onest', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1080 } }).render().asPng();
    const fd = new FormData();
    fd.append('chat_id', String(chat)); fd.append('caption', caption); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(markup));
    fd.append('photo', new Blob([png], { type: 'image/png' }), 'P2Pro-base.png');
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (res?.ok) return true;
    console.error('bl post', res);
  } catch (e) { console.error('bl card', e); }
  const t = await tg('sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup: markup });
  return !!t?.ok;
}
// Меню в боте владельца
async function blMenu() {
  const c = await blCounts();
  return { text: `<b>🛡 Общий чёрный список</b>\n\nВ базе: <b>${c.base}</b> ${plural(c.base, 'ник', 'ника', 'ников')}\nЖдут проверки: <b>${c.pending}</b>\nОдобрено: ${c.approved} · отклонено: ${c.rejected}\n\n` +
    `Новые жалобы приходят сюда сами. Поиск, ручное добавление, снятие из базы, доказательства и Fraudex доступны прямо здесь.`,
    markup: kb([[adminBtn('📋 Жалобы на проверке','pa:blist:pending:0','primary')],[adminBtn('📚 Все жалобы','pa:blist:all:0'),adminBtn('🔎 Поиск','pa:blsearch')],[adminBtn('➕ Добавить вручную','pa:bladd')],[{ text: '📣 Пост-счётчик в канал', callback_data: 'bl:pp' }],[{ text: '‹ Меню', callback_data: 'm' }]]) };
}
// Кнопки под жалобой в боте владельца
async function blCallback(chatId: number, msgId: number | null, act: string, idRaw: string, extra: string): Promise<string> {
  const id = Number(idRaw);
  const clear = () => msgId ? tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }) : null;
  const say = (text: string, markup?: unknown) => tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) });
  if (act === 'm') { const v = await blMenu(); await show(chatId, msgId, v.text, v.markup); return ''; }
  if (act === 'pp') { await blPost(chatId, true); return 'Превью ниже'; }
  if (act === 'pg') { const ok = await blPost(CHANNEL); await clear(); await say(ok ? `✅ Пост-счётчик опубликован в ${CHANNEL}.` : '⚠️ Не получилось опубликовать: проверьте права бота в канале.'); return ''; }
  if (!(id > 0)) return 'Жалоба не найдена';
  if (act === 'a') {
    const d = await blDecide(id, 'approve'); await clear();
    await say(`✅ <b>Жалоба №${id} одобрена</b>\n${esc(blAt(d.r.shown))} теперь в общей базе (${d.n} ${plural(d.n, 'жалоба', 'жалобы', 'жалоб')}).` +
      (d.warned ? `\nПредупредили ${d.warned} ${plural(d.warned, 'пользователя', 'пользователей', 'пользователей')} PRO, у кого он в контрагентах.` : '') +
      (d.r.reporter ? `\n\n🎁 <b>Наградить автора ${await blWho(d.r.reporter)}?</b>` : ''),
      d.r.reporter ? kb([[{ text: '+3 дня PRO', callback_data: `bl:r:${id}:d3` }, { text: '+7 дней', callback_data: `bl:r:${id}:d7` }, { text: '+30 дней', callback_data: `bl:r:${id}:d30` }],
        [{ text: 'Скидка 20%', callback_data: `bl:r:${id}:p20` }, { text: 'Скидка 50%', callback_data: `bl:r:${id}:p50` }], [{ text: 'Без награды', callback_data: `bl:r:${id}:no` }]]) : undefined);
    return 'Одобрено';
  }
  if (act === 'x') {
    await say(`❌ <b>Отклонить жалобу №${id}?</b>\nВыберите причину — её увидит автор:`, kb([...BL_REASONS.map((t, i) => [{ text: t, callback_data: `bl:j:${id}:${i}` }]),
      [{ text: '✏️ Написать свою', callback_data: `bl:jc:${id}` }]]));
    return '';
  }
  if (act === 'j') { await blDecide(id, 'reject', { reason: BL_REASONS[Number(extra)] }); await clear(); await say(`❌ Жалоба №${id} отклонена: ${esc(BL_REASONS[Number(extra)] ?? '')}. ${BL_REASONS[Number(extra)] === BL_FALSE ? 'Автору отправлено предупреждение.' : 'Автор получил уведомление.'}`); return 'Отклонено'; }
  if (act === 'jc') { await stSet('await', { kind: 'blr', id, at: Date.now() }); await say(`✏️ Пришлите причину отказа по жалобе №${id} одним сообщением — её увидит автор.`); return ''; }
  if (act === 't') {
    await say(`✏️ <b>Тип нарушения для жалобы №${id}</b>`, kb([...Object.entries(BL_KINDS).filter(([k]) => k !== 'other').map(([k, t]) => [{ text: t, callback_data: `bl:k:${id}:${k}` }]),
      [{ text: '✏️ Свой вариант', callback_data: `bl:kc:${id}` }]]));
    return '';
  }
  if (act === 'k') { await blSetKind(id, extra); await clear(); await say(`✏️ Жалоба №${id}: тип — «${esc(BL_KINDS[extra] ?? '')}». Теперь одобрите или отклоните её:`, blKb(id)); return 'Тип изменён'; }
  if (act === 'kc') { await stSet('await', { kind: 'blk', id, at: Date.now() }); await say(`✏️ Пришлите свой тип нарушения для жалобы №${id} (коротко, до 60 знаков).`); return ''; }
  if (act === 'r') {
    const d = await blReward(id, extra); await clear();
    await say(extra === 'no' ? `Жалоба №${id}: без награды.` : `🎁 Автору жалобы №${id} — ${BL_REWARDS[extra]}.${d.sent ? ' Уведомление отправлено.' : ' ⚠️ Уведомление не дошло.'}`);
    return 'Готово';
  }
  return '';
}

// Запросы приложения (только PRO): проверка ников, подробности, свои жалобы, новая жалоба
async function blApi(body: Record<string, unknown>) {
  if (!SERVICE || !TOKEN) return aj({ error: 'server' }, 500);
  const { data: ud, error: ue } = await admin.auth.getUser(typeof body.access_token === 'string' ? body.access_token : '');
  if (ue || !ud?.user) return aj({ error: 'auth' }, 401);
  const u = ud.user as AUser;
  if (isBanned(u)) return aj({ error: 'blocked' }, 403);
  if (!isPro(await subOf(u.id))) return aj({ error: 'pro' }, 403);
  const act = String(body.bl_api);
  if (!(await allowRate('blacklist', u.id))) return aj({ error: 'Слишком много запросов — подождите минуту' }, 429);
  await blCols();
  try {
    if (act === 'lookup') {
      const nicks = [...new Set((Array.isArray(body.nicks) ? body.nicks : []).slice(0, 500).map(blNick).filter(blOkNick))];
      const [sum, all] = await Promise.all([blApproved(nicks).then(blSummary), blApproved().then((r) => blSummary(r).size)]);
      return aj({ total: all, base: Object.fromEntries([...sum.values()].map((s) => [s.nick, { n: s.n, last: s.last, kinds: s.kinds }])) });
    }
    if (act === 'detail') {
      const nick = blNick(body.nick); if (!blOkNick(nick)) throw new Error('Впишите ник');
      const rows = (await blApproved([nick])).sort((a, b) => b.created_at.localeCompare(a.created_at));
      const s = blSummary(rows).get(nick);
      return aj({ nick, found: !!s, n: s?.n ?? 0, first: s?.first ?? null, last: s?.last ?? null, kinds: s?.kinds ?? {},
        items: rows.slice(0, 30).map((r) => ({ at: r.created_at, kind: blKind(r), note: r.note })) });
    }
    if (act === 'fdx') {   // проверка во Fraudex: биржа (биржа + ник), карта, телефон или Telegram
      if (!FDX_KEY) throw new Error('Проверка Fraudex пока не подключена');
      const k = String(body.kind ?? '');
      const t = k === 'agent' ? fdxAgent(body) : k === 'req' ? fdxReq(body.value) : k === 'tg' ? fdxTg(body.value) : null;
      if (!t) {
        if (k === 'agent') { const r = FDX_EX[String(body.exchange ?? '').toLowerCase()]; throw new Error(r ? 'Впишите ник (точно, с учётом регистра)' : 'Выберите биржу'); }
        throw new Error(k === 'tg' ? 'Впишите @username (от 5 символов) или числовой Telegram ID' : 'Карта — 16 или 19 цифр, телефон — с кодом страны');
      }
      if (fdxFlood(u.id) || !(await allowRate('fraudex', u.id))) throw new Error('Слишком много проверок — подождите минуту');
      const res = await fdx('/v1/blacklist/check', { target: t });
      if (res.status !== 200) {
        console.error('fdx check', res.status, res.data);   // 401/403 — проблема с ключом: видно только в логах, пользователю — общий ответ
        throw new Error(res.status === 422 ? 'Fraudex не принял данные — проверьте, что всё вписано верно' : 'Fraudex сейчас не отвечает — попробуйте позже');
      }
      const url = typeof res.data.bot_url === 'string' && /^https:\/\/t\.me\//.test(res.data.bot_url) ? res.data.bot_url : null;
      return aj({ found: res.data.is_blacklisted === true, n: Number(res.data.comments_count ?? 0) || 0, last: typeof res.data.last_comment_at === 'string' ? res.data.last_comment_at : null, url });
    }
    if (act === 'mine') {
      const { data, error } = await admin.from('bl_reports').select(BL_COLS).eq('reporter', u.id).order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      return aj({ list: (data as BlRow[]).map((r) => ({ id: r.id, nick: r.shown || r.nick, kind: blKind(r), status: r.status,
        reason: r.reason, reward: r.reward && r.reward !== 'no' ? BL_REWARDS[r.reward] : '', at: r.created_at })) });
    }
    if (act === 'report') {
      if (!(await allowRate('report', u.id))) return aj({ error: 'Слишком много попыток отправить жалобу — попробуйте завтра' }, 429);
      const shown = String(body.nick ?? '').trim().replace(/^@+/, '').replace(/\s+/g, ' ').slice(0, 40), nick = blNick(shown);
      if (!blOkNick(nick)) throw new Error('Впишите ник мошенника');
      const kind = String(body.kind ?? ''); if (!(kind in BL_KINDS)) throw new Error('Выберите, что случилось');
      const kindText = kind === 'other' ? String(body.kind_text ?? '').trim().slice(0, 60) : '';
      if (kind === 'other' && !kindText) throw new Error('Напишите, что случилось');
      const note = String(body.note ?? '').trim().slice(0, 1000);
      // Биржа — по желанию: с биржей и ником жалоба после проверки уйдёт и во Fraudex (UID и маска не нужны)
      const exchange = String(body.exchange ?? '').toLowerCase().trim();
      if (exchange && !BL_EXCH.includes(exchange)) throw new Error('Неизвестная биржа');
      let uid = String(body.uid ?? '').replace(/\s/g, ''), mask = String(body.mask ?? '').trim(); const req = String(body.req ?? '').trim();
      // UID и маску Fraudex больше не требует и игнорирует: если приложение их ещё присылает — сохраняем только аккуратные значения, ошибки не показываем
      if (uid && !FDX_BIG(uid)) uid = '';
      if (mask && (mask.length > 128 || fdxCtl(mask) || /\s/.test(mask))) mask = '';
      if (req && !fdxExtra(req)) throw new Error('Карта — 16 или 19 цифр, телефон — с кодом страны (+7… или +998…), Telegram — @username или tg:ID');
      const imgs = (Array.isArray(body.images) ? body.images : []).slice(0, 3).map(blImage);
      if (!imgs.length) throw new Error('Приложите хотя бы один скрин');
      if (imgs.some((x) => !x)) throw new Error('Скрин должен быть картинкой JPG или PNG до 2 МБ');
      if (await blWarns(u.id) >= BL_WARN_MAX) throw new Error('Возможность жаловаться отключена из-за ложных жалоб. Если это ошибка — напишите в поддержку @MVSR_P2P');
      // Без спама: не больше 10 жалоб за сутки и одна жалоба на проверке на один ник
      const { count } = await admin.from('bl_reports').select('id', { count: 'exact', head: true }).eq('reporter', u.id).gte('created_at', new Date(Date.now() - DAY).toISOString());
      if ((count ?? 0) >= 10) throw new Error('Не больше 10 жалоб в сутки — попробуйте завтра');
      const { data: dup } = await admin.from('bl_reports').select('id').eq('reporter', u.id).eq('nick', nick).eq('status', 'pending').limit(1);
      if (dup?.length) throw new Error('Ваша жалоба на этот ник уже на проверке');
      const { data: ins, error } = await admin.from('bl_reports').insert({ nick, shown, kind, kind_text: kindText, note, reporter: u.id, ...(BL_NEW ? { exchange, uid, mask, req } : {}) }).select(BL_COLS).single();
      if (error) throw error;
      const r = ins as BlRow, ok = imgs as { bytes: Uint8Array; type: string; ext: string }[];
      try { r.proofs = await blUpload(u.id, r.id, ok); }
      catch (e) { await admin.from('bl_reports').delete().eq('id', r.id); throw e; }
      await blNotifyOwner(r, ok).catch((e) => console.error('bl notify', e));
      return aj({ ok: true, id: r.id });
    }
    return aj({ error: 'Неизвестное действие' }, 400);
  } catch (e) { return aj({ error: String((e as Error)?.message ?? e).slice(0, 300) }, 400); }
}

// Админка: очередь, карточка жалобы со скринами, решение, поиск, ручное добавление, снятие, пост
async function blAdmin(act: string, body: Record<string, unknown>) {
  await blCols();
  const withNicks = async (rows: BlRow[]) => {
    const nicks = await nicksMap(), counts = blSummary(await blApproved([...new Set(rows.map((r) => r.nick))]));
    const thumbs = await blSigned(rows.map((r) => r.proofs[0]).filter(Boolean));
    let ti = 0;
    return rows.map((r) => ({ ...r, kindLabel: blKind(r), from: r.reporter ? (nicks.get(r.reporter)?.username ?? null) : null, manual: !r.reporter,
      inBase: counts.get(r.nick)?.n ?? 0, thumb: r.proofs[0] ? thumbs[ti++] ?? null : null }));
  };
  if (act === 'bl_counts') return blCounts();
  if (act === 'bl_list') {
    const st = String(body.status ?? 'pending');
    let q = admin.from('bl_reports').select(BL_COLS).order('created_at', { ascending: false }).limit(300);
    if (['pending', 'approved', 'rejected', 'removed'].includes(st)) q = q.eq('status', st);
    if (typeof body.nick === 'string' && body.nick) q = q.eq('nick', blNick(body.nick));
    const { data, error } = await q; if (error) throw error;
    return { list: await withNicks(data as BlRow[]) };
  }
  if (act === 'bl_get') {
    const r = await blGet(Number(body.id)); if (!r) throw new Error('Жалоба не найдена');
    const [x] = await withNicks([r]);
    return { report: { ...x, images: (await blSigned(r.proofs)).filter(Boolean), who: await blWho(r.reporter, false), warns: await blWarns(r.reporter) }, kinds: BL_KINDS, reasons: BL_REASONS, rewards: BL_REWARDS };
  }
  if (act === 'bl_decide') {
    const id = Number(body.id), a = body.act === 'reject' ? 'reject' : 'approve';
    const d = await blDecide(id, a, { reason: String(body.reason ?? ''), kind: body.kind ? String(body.kind) : undefined, kindText: String(body.kind_text ?? '') });
    let rewarded = false;
    if (a === 'approve' && d.r.reporter && typeof body.reward === 'string' && body.reward in BL_REWARDS) rewarded = !!(await blReward(id, body.reward)).sent;
    return { ok: true, sent: d.sent, warned: d.warned, n: d.n, rewarded, fx: d.fx ?? '' };
  }
  if (act === 'bl_fdx') {   // повторить отправку одобренной жалобы во Fraudex
    const r = await blGet(Number(body.id)); if (!r || r.status !== 'approved') throw new Error('Жалоба не одобрена');
    return { ok: true, fx: await fdxPush({ ...r, fdx: '' }) };
  }
  if (act === 'bl_kind') { await blSetKind(Number(body.id), String(body.kind ?? ''), String(body.kind_text ?? '')); return { ok: true }; }
  if (act === 'bl_search') {
    const q = blNick(body.q);
    const sum = blSummary(await blApproved());
    const list = [...sum.values()].filter((s) => !q || s.nick.includes(q)).sort((a, b) => b.last.localeCompare(a.last)).slice(0, 100);
    const { data: rep } = list.length ? await admin.from('bl_reports').select('nick, reporter').eq('status', 'approved').in('nick', list.map((s) => s.nick)) : { data: [] };
    const nicks = await nicksMap();
    return { list: list.map((s) => ({ ...s, from: [...new Set(((rep ?? []) as { nick: string; reporter: string | null }[]).filter((x) => x.nick === s.nick)
      .map((x) => x.reporter ? (nicks.get(x.reporter)?.username ? '@' + nicks.get(x.reporter)!.username : 'без ника') : 'вручную'))] })) };
  }
  if (act === 'bl_add') {
    const shown = String(body.nick ?? '').trim().replace(/^@+/, '').replace(/\s+/g, ' ').slice(0, 40), nick = blNick(shown);
    if (!blOkNick(nick)) throw new Error('Впишите ник');
    const kind = String(body.kind ?? 'other'); if (!(kind in BL_KINDS)) throw new Error('Выберите тип нарушения');
    const imgs = (Array.isArray(body.images) ? body.images : []).slice(0, 3).map(blImage);
    if (imgs.some((x) => !x)) throw new Error('Скрин должен быть картинкой JPG или PNG до 2 МБ');
    const { data: ins, error } = await admin.from('bl_reports').insert({ nick, shown, kind, kind_text: kind === 'other' ? String(body.kind_text ?? '').trim().slice(0, 60) : '',
      note: String(body.note ?? '').trim().slice(0, 1000), status: 'approved', decided_at: new Date().toISOString(), reward: 'no' }).select(BL_COLS).single();
    if (error) throw error;
    const r = ins as BlRow;
    if (imgs.length) await blUpload('admin', r.id, imgs as { bytes: Uint8Array; type: string; ext: string }[]);
    const sum = blSummary(await blApproved([nick])).get(nick)!;
    const warned = sum.n === 1 ? await blWarnContacts(nick, sum, null) : 0;
    return { ok: true, n: sum.n, warned };
  }
  if (act === 'bl_remove') return { ok: true, ...await blRemove(String(body.nick ?? ''), body.appeal === true) };
  if (act === 'bl_warns_reset') { await stSet('blw:' + String(body.uid ?? ''), { n: 0, at: Date.now() }); return { ok: true }; }
  if (act === 'bl_post') return { ok: await blPost(body.mode === 'channel' ? CHANNEL : ADMIN_ID, body.mode !== 'channel') };
  return null;
}

/* ---------- Курс в любом чате: @P2ProAppBot (инлайн-режим включается в @BotFather → /setinline) ---------- */
// Пусто или «курс» — карточка курса USDT. «50000 92.1 93.4» — карточка расчёта: сумма, курс покупки, курс продажи.
// У PRO банк после курсов («50000 92.1 93.4 Сбер») — обычная сделка, без банка — треугольник.
// В чат уходит картинка: рисуем PNG → JPEG и загружаем в Telegram (см. cardFileId). Старые записи удаляются раз в день
const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const money2 = (v: number) => v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function svgJpeg(svg: string) {
  const r = await renderer();
  const img = new r.Resvg(svg, { font: { fontBuffers: r.fonts, defaultFontFamily: 'Onest', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1080 } }).render();
  const jpeg = (await import('npm:jpeg-js@0.4.4')).default;
  return new Uint8Array(jpeg.encode({ data: img.pixels, width: img.width, height: img.height }, 88).data);
}
// Карточку загружаем прямо в Telegram (тихо отправляем владельцу и сразу удаляем) и берём её file_id.
// По ссылке Telegram иногда скачивал картинку не до конца — она приходила обрезанной снизу. Готовый file_id
// запоминаем: одну и ту же карточку рисуем и загружаем один раз
async function cardFileId(key: string, make: () => Promise<Uint8Array>) {
  const k = 'ip:' + mskDay(Date.now()) + ':' + key, have = await stGet<{ id: string } | null>(k, null);
  if (have?.id) return have.id;
  const fd = new FormData();
  fd.append('chat_id', String(ADMIN_ID)); fd.append('disable_notification', 'true');
  fd.append('photo', new Blob([await make()], { type: 'image/jpeg' }), 'P2Pro.jpg');
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
  const sizes = r?.result?.photo as { file_id: string; width: number }[] | undefined;
  if (!r?.ok || !sizes?.length) throw new Error('upload: ' + (r?.description ?? 'no response'));
  await tg('deleteMessage', { chat_id: ADMIN_ID, message_id: r.result.message_id });
  const id = sizes.sort((a, b) => b.width - a.width)[0].file_id;
  await stSet(k, { id });
  return id;
}
async function cardsCleanup() {
  // Кнопки «Сохранить» из чатов живут 7 дней
  await admin.from('bot_state').delete().like('key', 'sv:%').lt('updated_at', new Date(Date.now() - 7 * DAY).toISOString()).then(() => {}, () => {});
  // Запомненные карточки для чатов — только за сегодня и вчера
  const keep2 = [mskDay(Date.now()), mskDay(Date.now() - DAY)];
  await admin.from('bot_state').delete().like('key', 'ip:%').not('key', 'like', `ip:${keep2[0]}:%`).not('key', 'like', `ip:${keep2[1]}:%`).then(() => {}, () => {});
  const keep = new Set([mskDay(Date.now()), mskDay(Date.now() - DAY)]);
  const { data } = await admin.storage.from('avatars').list('cards', { limit: 100 });
  for (const d of (data ?? []) as { name: string }[]) {
    if (keep.has(d.name)) continue;
    const { data: files } = await admin.storage.from('avatars').list(`cards/${d.name}`, { limit: 1000 });
    const paths = ((files ?? []) as { name: string }[]).map((f) => `cards/${d.name}/${f.name}`);
    if (paths.length) await admin.storage.from('avatars').remove(paths);
  }
}
function dealCardSvg(d: { sum: number; buy: number; sell: number; usdt: number; out: number; profit: number; pct: number }) {
  const W = 1080, H = 1080, pos = d.profit >= 0, col = pos ? '#3CD38A' : '#FF6B6B', sg = pos ? '+' : '−';
  const big = `${sg}${money2(Math.abs(d.profit))} ₽`, fs = big.length > 14 ? 92 : big.length > 11 ? 110 : 128;
  const cell = (i: number, name: string, v: string) => { const cx = 100 + (i % 2) * 450, cy = 560 + Math.floor(i / 2) * 130;
    return `<rect x="${cx}" y="${cy}" width="430" height="112" rx="24" fill="#fff" fill-opacity=".045" stroke="#fff" stroke-opacity=".08"/>
      <text x="${cx + 28}" y="${cy + 44}" font-family="Onest" font-size="26" fill="#8691A2">${name}</text>
      <text x="${cx + 28}" y="${cy + 88}" font-family="Onest" font-weight="600" font-size="36" fill="#E8ECF2">${v}</text>`; };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="20%" cy="12%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".2"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="85%" cy="40%" r="55%"><stop offset="0" stop-color="${col}" stop-opacity=".16"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>
  <rect x="100" y="90" width="100" height="100" rx="28" fill="#F2B54B"/>
  <text x="150" y="150" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="38" fill="#1B1405">P2</text>
  <text x="150" y="174" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="13" letter-spacing="4" fill="#1B1405">PRO</text>
  <text x="226" y="138" font-family="Unbounded" font-weight="800" font-size="40" fill="#E8ECF2">Расчёт сделки</text>
  <text x="226" y="178" font-family="Onest" font-size="26" fill="#8691A2">USDT · рубли</text>
  <text x="100" y="300" font-family="Onest" font-weight="600" font-size="28" letter-spacing="8" fill="${col}">${pos ? 'ПРИБЫЛЬ' : 'УБЫТОК'}</text>
  <text x="94" y="420" font-family="Unbounded" font-weight="800" font-size="${fs}" fill="${col}">${big}</text>
  <text x="100" y="484" font-family="Onest" font-size="32" fill="#8691A2">${sg}${money2(Math.abs(d.pct))}% к сумме сделки</text>
  ${cell(0, 'Сумма', `${money2(d.sum)} ₽`)}${cell(1, 'USDT', money2(d.usdt))}
  ${cell(2, 'Курс покупки', `${money2(d.buy)} ₽`)}${cell(3, 'Курс продажи', `${money2(d.sell)} ₽`)}
  ${cell(4, 'Получено', `${money2(d.out)} ₽`)}${cell(5, 'Спред', `${money2((d.sell - d.buy) / d.buy * 100)}%`)}
  <text x="100" y="${H - 50}" font-family="Onest" font-size="26" fill="#8691A2">Без комиссий бирж · точный расчёт в P2Pro</text>
  <text x="${W - 100}" y="${H - 50}" text-anchor="end" font-family="Onest" font-weight="600" font-size="26" fill="#F2B54B">@P2ProAppBot</text></svg>`;
}
/* ---------- PRO: карточка сделки в чате с комиссиями и кнопкой «Сохранить в историю» ---------- */
// «50000 92.1 93.4 Сбер» — обычная сделка через этот банк, «50000 92.1 93.4» без банка — треугольник.
// Биржа — как в последней сделке человека (или первая из его списка), комиссии — из его настроек в приложении.
// Расчёт тот же, что в приложении: у сделки комиссия биржи от суммы продажи (вывод — только в режиме «между биржами»),
// у треугольника мейкер платит комиссию с обоих ордеров, прибыль — оставшийся USDT
type ChatDeal = { mode: 'deal' | 'tri'; ex: string; bank: string; cur: string; sum: number; buy: number; sell: number; feeEx: number; feeExType: string; feeWd: number; feeWdType: string;
  qty: number; soldQty: number; gross: number; cost: number; commEx: number; commWd: number; comm: number; net: number; profit: number; profitU: number | null; profitPct: number; spreadPct: number };
const BANK_ALIAS: Record<string, string> = { 'тинькофф': 'т-банк', 'тинек': 'т-банк', 'тиньк': 'т-банк', 'тбанк': 'т-банк', 'т банк': 'т-банк', 'сбербанк': 'сбер', 'альфа': 'альфа-банк', 'альфабанк': 'альфа-банк', 'озон': 'ozon банк', 'ozon': 'ozon банк' };
// Банк из запроса: если он есть в списке банков человека — пишем как у него, иначе как написал
function chatBank(typed: string, mine: string[]): string {
  const t = typed.replace(/[^\p{L}\p{N} .\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!t) return '';
  const k = (v: string) => v.toLowerCase().replace(/ё/g, 'е').replace(/[\s.\-]/g, '');
  const want = k(BANK_ALIAS[t.toLowerCase()] ?? t);
  const hit = mine.find((b) => k(b) === want) ?? mine.find((b) => want.length >= 3 && (k(b).startsWith(want) || want.startsWith(k(b))));
  return hit ?? t[0].toUpperCase() + t.slice(1);
}
async function chatDeal(userId: string, sum: number, buy: number, sell: number, typedBank: string): Promise<ChatDeal> {
  const [{ data: prof }, { data: last }] = await Promise.all([
    admin.from('profiles').select('settings').eq('id', userId).maybeSingle(),
    admin.from('trades').select('data').eq('user_id', userId).eq('deleted', false).order('ts', { ascending: false }).limit(1)]);
  const st = (prof?.settings ?? {}) as { cur?: string; exchanges?: string[]; banks?: string[]; feePresets?: Record<string, { ex?: number; wd?: number }>; work?: string };
  const lt = (last?.[0]?.data ?? {}) as { ex?: string };
  const ex = String(lt.ex || st.exchanges?.[0] || 'Bybit').slice(0, 30), cur = Object.hasOwn(CUR, String(st.cur)) ? String(st.cur) : 'RUB';
  const preset = st.feePresets?.[ex] ?? (ex === 'Bybit' ? { ex: 0.3, wd: 1 } : { ex: 0, wd: 1 });
  const feeEx = Math.max(0, Math.min(99, +(preset.ex ?? 0) || 0)), f = feeEx / 100;
  const bank = chatBank(typedBank, Array.isArray(st.banks) ? st.banks.map(String) : []);
  if (!bank) {
    // Треугольник: покупаем USDT у продавца по buy, продаём покупателю по sell на ту же сумму
    // Комиссия мейкера — один раз, с ордера на продажу (с отданного покупателю объёма USDT)
    const qGet = sum / buy, qGive = sum / sell, feeU = qGive * f, profitU = qGet - qGive - feeU;
    return { mode: 'tri', ex, bank: '—', cur, sum, buy, sell, feeEx, feeExType: 'pct', feeWd: 0, feeWdType: 'fixed', qty: qGet, soldQty: qGive, gross: sum, cost: sum,
      commEx: feeU * sell, commWd: 0, comm: feeU * sell, net: sum, profit: profitU * buy, profitU, profitPct: profitU / qGive * 100, spreadPct: (sell - buy) / buy * 100 };
  }
  const feeWd = st.work === 'inter' ? Math.max(0, +(preset.wd ?? 0) || 0) : 0;
  const qty = sum / buy, gross = qty * sell, cost = sum;
  const commEx = gross * f, commWd = feeWd * buy, comm = commEx + commWd, net = gross - comm, profit = net - cost;
  return { mode: 'deal', ex, bank, cur, sum, buy, sell, feeEx, feeExType: 'pct', feeWd, feeWdType: 'fixed', qty, soldQty: qty, gross, cost, commEx, commWd, comm, net, profit,
    profitU: null, profitPct: profit / cost * 100, spreadPct: (sell - buy) / buy * 100 };
}
function proDealCardSvg(d: ChatDeal) {
  const W = 1080, H = 1080, tri = d.mode === 'tri', pos = d.profit >= 0, col = pos ? '#3CD38A' : '#FF6B6B', sg = pos ? '+' : '−', cs = CUR[d.cur] ?? d.cur;
  const x = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const big = `${sg}${money2(Math.abs(d.profit))} ${cs}`, fs = big.length > 14 ? 92 : big.length > 11 ? 110 : 120;
  const cell = (i: number, name: string, v: string, c = '#E8ECF2') => { const cx = 100 + (i % 2) * 450, cy = 600 + Math.floor(i / 2) * 120;
    return `<rect x="${cx}" y="${cy}" width="430" height="104" rx="24" fill="#fff" fill-opacity=".045" stroke="#fff" stroke-opacity=".08"/>
      <text x="${cx + 28}" y="${cy + 42}" font-family="Onest" font-size="25" fill="#8691A2">${x(name)}</text>
      <text x="${cx + 28}" y="${cy + 84}" font-family="Onest" font-weight="600" font-size="34" fill="${c}">${x(v)}</text>`; };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="20%" cy="12%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".2"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="85%" cy="40%" r="55%"><stop offset="0" stop-color="${col}" stop-opacity=".16"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>
  <rect x="100" y="90" width="100" height="100" rx="28" fill="#F2B54B"/>
  <text x="150" y="150" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="38" fill="#1B1405">P2</text>
  <text x="150" y="174" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="13" letter-spacing="4" fill="#1B1405">PRO</text>
  <text x="226" y="138" font-family="Unbounded" font-weight="800" font-size="${tri ? 34 : 40}" fill="#E8ECF2">${x(`${tri ? 'Треугольник' : 'Сделка'} · ${d.ex}`.slice(0, 26))}</text>
  <text x="226" y="178" font-family="Onest" font-size="26" fill="#8691A2">${x(`${tri ? 'без карты' : d.bank} · с вашими комиссиями`.slice(0, 40))}</text>
  <rect x="${W - 250}" y="112" width="150" height="56" rx="28" fill="#F2B54B" fill-opacity=".16" stroke="#F2B54B" stroke-opacity=".5"/>
  <text x="${W - 175}" y="149" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="24" fill="#F2B54B">PRO</text>
  <text x="100" y="300" font-family="Onest" font-weight="600" font-size="28" letter-spacing="8" fill="${col}">${pos ? 'ЧИСТАЯ ПРИБЫЛЬ' : 'УБЫТОК'}</text>
  <text x="94" y="420" font-family="Unbounded" font-weight="800" font-size="${fs}" fill="${col}">${x(big)}</text>
  <text x="100" y="484" font-family="Onest" font-size="32" fill="#8691A2">${x(tri ? `${sg}${money2(Math.abs(d.profitU ?? 0))} USDT остаток · комиссии ${money2(d.comm)} ${cs}` : `${sg}${money2(Math.abs(d.profitPct))}% к сумме · комиссии ${money2(d.comm)} ${cs}`)}</text>
  ${cell(0, 'Сумма', `${money2(d.sum)} ${cs}`)}${tri ? cell(1, 'Получил от продавца', `${money2(d.qty)} USDT`) : cell(1, 'USDT', money2(d.qty))}
  ${cell(2, tri ? 'Купил у продавца' : 'Курс покупки', `${money2(d.buy)} ${cs}`)}${cell(3, tri ? 'Продал покупателю' : 'Курс продажи', `${money2(d.sell)} ${cs}`)}
  ${cell(4, `${tri ? 'Мейкер' : 'Комиссия'} ${d.ex} · ${String(d.feeEx).replace('.', ',')}%${d.commWd ? ' + вывод' : ''}`.slice(0, 30), `−${money2(d.comm)} ${cs}`, '#FF9F5A')}${tri ? cell(5, 'Отдал покупателю', `${money2(d.soldQty)} USDT`) : cell(5, 'Получено', `${money2(d.net)} ${cs}`)}
  <text x="100" y="${H - 50}" font-family="Onest" font-size="26" fill="#8691A2">Посчитано в P2Pro PRO</text>
  <text x="${W - 100}" y="${H - 50}" text-anchor="end" font-family="Onest" font-weight="600" font-size="26" fill="#F2B54B">@P2ProAppBot</text></svg>`;
}
// Кнопка «Сохранить в историю»: сохранить может только тот, кто отправил карточку, и только один раз
async function saveChatDeal(cq: { id: string; data?: string; from: { id: number }; inline_message_id?: string }) {
  const token = String(cq.data ?? '').slice(3);
  const ans = (text: string, alert = false) => tg('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert });
  const v = /^[A-Z2-9]{12}$/.test(token) ? await stGet<{ uid: string; tg: number; d: ChatDeal; saved?: boolean } | null>('sv:' + token, null) : null;
  if (!v) return ans('Кнопка устарела — посчитайте сделку заново', true);
  if (cq.from.id !== v.tg) return ans('Это не ваша сделка — сохранить её может только тот, кто её отправил', true);
  if (v.saved) return ans('Эта сделка уже в истории ✓');
  // Telegram за это время могли привязать к другому аккаунту P2Pro — тогда в старый не пишем
  const { data: tu } = await admin.from('tg_users').select('user_id').eq('tg_id', cq.from.id).maybeSingle();
  if (tu?.user_id !== v.uid) return ans('Этот Telegram теперь привязан к другому аккаунту P2Pro — посчитайте сделку заново', true);
  if (!isPro(await subOf(v.uid))) return ans('Сохранение из чата доступно в PRO', true);
  const d = v.d, id = 'c' + token.toLowerCase(), now = new Date().toISOString();
  const t = { id, ts: now, cur: d.cur, mode: d.mode ?? 'deal', ex: d.ex, bank: d.bank, note: 'Из чата', profitU: d.profitU ?? null, buy: d.buy, sum: d.sum, sell: d.sell,
    cp: '', cp2: '', sellers: null, cpNote: '', cp2Note: '', sales: null, feeEx: d.feeEx, feeExType: d.feeExType, feeWd: d.feeWd, feeWdType: d.feeWdType,
    qty: d.qty, soldQty: d.soldQty ?? d.qty, gross: d.gross, cost: d.cost, commEx: d.commEx, commWd: d.commWd, comm: d.comm, profit: d.profit, profitPct: d.profitPct,
    spreadPct: d.spreadPct, fav: false, src: 'chat' };
  const { error } = await admin.from('trades').upsert({ user_id: v.uid, id, ts: now, data: t, deleted: false }, { onConflict: 'user_id,id', ignoreDuplicates: true });
  if (error) { console.error('save chat deal', error); return ans('Не получилось сохранить — попробуйте ещё раз', true); }
  await stSet('sv:' + token, { ...v, saved: true });
  await ans('✅ Сделка сохранена в историю P2Pro');
  if (cq.inline_message_id) await tg('editMessageReplyMarkup', { inline_message_id: cq.inline_message_id, reply_markup: kb([[{ text: '✅ Сохранено в историю', callback_data: 'sv:' + token }],
    [{ text: '🚀 Открыть P2Pro', url: 'https://t.me/P2ProAppBot?start=inline' }]]) });
}

// Картинку расчёта рисуем не чаще 15 раз за 10 минут на человека — иначе перебором чисел можно нагрузить сервер. Сверх — текстом
const inlineDraws = new Map<number, number[]>();
function inlineCanDraw(uid: number) {
  const now = Date.now(), l = (inlineDraws.get(uid) ?? []).filter((t) => now - t < 10 * 60e3);
  if (l.length >= 15) return false;
  l.push(now); inlineDraws.set(uid, l);
  if (inlineDraws.size > 5000) inlineDraws.clear();
  return true;
}
// Кнопки «Сохранить» тоже ограничены: Telegram шлёт запрос на каждую букву, а каждая кнопка — строка в bot_state
const inlineSaves = new Map<number, number[]>();
function inlineCanSave(uid: number) {
  const now = Date.now(), l = (inlineSaves.get(uid) ?? []).filter((t) => now - t < 10 * 60e3);
  if (l.length >= 40) return false;
  l.push(now); inlineSaves.set(uid, l);
  if (inlineSaves.size > 5000) inlineSaves.clear();
  return true;
}
// Расчёт в чатах — только для тех, кто входил в P2Pro и сейчас подписан на канал (как при входе в приложение).
// Подписку проверяем через Telegram и запоминаем на пару минут, чтобы не спрашивать на каждую букву.
// Если Telegram не ответил — пускаем: из-за сбоя у Telegram подписчики не должны терять функцию
const inlineSubs = new Map<number, { ok: boolean; at: number }>();
async function inlineAllowed(tgId: number) {
  const c = inlineSubs.get(tgId);
  if (c && Date.now() - c.at < (c.ok ? 5 * 60e3 : 15e3)) return c.ok;
  const { data: tu } = await admin.from('tg_users').select('user_id').eq('tg_id', tgId).maybeSingle();
  let ok = !!tu;
  if (ok && tgId !== ADMIN_ID) {
    const r = await tg('getChatMember', { chat_id: CHANNEL, user_id: tgId }).catch(() => null);
    const st = r?.ok ? r.result?.status : null;
    if (st) ok = ['creator', 'administrator', 'member'].includes(st) || (st === 'restricted' && !!r.result?.is_member);
  }
  inlineSubs.set(tgId, { ok, at: Date.now() });
  if (inlineSubs.size > 5000) inlineSubs.clear();
  return ok;
}
async function inlineAnswer(q: { id: string; query?: string; from?: { id: number } }) {
  if (!q.from || !await inlineAllowed(q.from.id)) {
    await tg('answerInlineQuery', { inline_query_id: q.id, results: [], cache_time: 5, is_personal: true,
      button: { text: '📢 Подпишитесь на канал и откройте P2Pro', start_parameter: 'inline' } });
    return;
  }
  const results: unknown[] = [], open = kb([[{ text: '🚀 Открыть P2Pro', url: 'https://t.me/P2ProAppBot?start=inline' }]]);
  const photo = (id: string, fileId: string, title: string, description: string, caption: string) =>
    ({ type: 'photo', id, photo_file_id: fileId, title, description, caption, parse_mode: 'HTML', reply_markup: open });
  const m = (q.query ?? '').trim().replace(/(\d),(\d)/g, '$1.$2').match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s+(\S.{0,39}))?$/);
  if (m) {
    const sum = +m[1], buy = +m[2], sell = +m[3];
    if (sum > 0 && buy > 0 && sell > 0 && sum < 1e10 && buy < 1e6 && sell < 1e6) {
      // PRO: с комиссиями из настроек человека и кнопкой «Сохранить в историю»
      const { data: tu } = q.from ? await admin.from('tg_users').select('user_id').eq('tg_id', q.from.id).maybeSingle() : { data: null };
      const pro = !!tu && isPro(await subOf(tu.user_id));
      if (pro && tu) {
        const d = await chatDeal(tu.user_id, sum, buy, sell, m[4] ?? ''), cs = CUR[d.cur] ?? d.cur, sg = d.profit >= 0 ? '+' : '−';
        const token = inlineCanSave(q.from!.id) ? [...crypto.getRandomValues(new Uint8Array(12))].map((x) => CODE_ABC[x % 32]).join('') : '';
        if (token) await stSet('sv:' + token, { uid: tu.user_id, tg: q.from!.id, d });
        const title = `${d.profit >= 0 ? 'Чистая прибыль' : 'Убыток'} ${sg}${money2(Math.abs(d.profit))} ${cs} · с комиссиями`;
        const tri = d.mode === 'tri';
        const desc = `${tri ? 'Треугольник' : 'Сделка'} · ${d.ex} · ${tri ? 'без карты' : d.bank} · ${money2(sum)} ${cs} · ${money2(buy)} → ${money2(sell)}`;
        const fee = `${String(d.feeEx).replace('.', ',')}%`;
        const text = [`🧮 <b>${tri ? 'Треугольник' : 'Сделка'} · ${esc(d.ex)}</b>`, `<i>${tri ? 'без карты' : esc(d.bank)} · с моими комиссиями</i>`, '',
          `💰 Сумма: <b>${money2(sum)} ${cs}</b>`,
          `📥 ${tri ? 'Купил у продавца' : 'Курс покупки'}: <b>${money2(buy)} ${cs}</b>`,
          `📤 ${tri ? 'Продал покупателю' : 'Курс продажи'}: <b>${money2(sell)} ${cs}</b>`,
          `💸 ${tri ? `Комиссия мейкера (${fee}, с продажи)` : `Комиссия ${esc(d.ex)} (${fee}${d.commWd ? ' + вывод' : ''})`}: <b>−${money2(d.comm)} ${cs}</b>`, '',
          `${d.profit >= 0 ? '✅ <b>Чистая прибыль' : '🔻 <b>Убыток'}: ${sg}${money2(Math.abs(d.profit))} ${cs}</b>`,
          tri ? `Остаток: ${sg}${money2(Math.abs(d.profitU ?? 0))} USDT` : `Доходность: ${sg}${money2(Math.abs(d.profitPct))}%`].join('\n');
        const markup = token ? kb([[{ text: '💾 Сохранить в историю', callback_data: 'sv:' + token }], [{ text: '🚀 Открыть P2Pro', url: 'https://t.me/P2ProAppBot?start=inline' }]]) : open;
        try {
          if (!inlineCanDraw(q.from?.id ?? 0)) throw new Error('inline limit');
          const fid = await cardFileId(`pro-${tu.user_id.slice(0, 8)}-${d.mode}-${d.ex}-${d.bank}-${d.feeEx}-${d.feeWd}-${d.cur}-${sum}-${buy}-${sell}`, () => svgJpeg(proDealCardSvg(d)));
          results.push({ ...photo('deal', fid, title, desc, text), reply_markup: markup });
        } catch (e) {
          if (String(e).indexOf('inline limit') < 0) console.error('inline pro card', e);
          results.push({ type: 'article', id: 'deal', title, description: desc, thumbnail_url: `${APP}icons/icon-192.png`, input_message_content: { parse_mode: 'HTML', message_text: text }, reply_markup: markup });
        }
      } else {
        const usdt = sum / buy, out = usdt * sell, profit = out - sum, pct = profit / sum * 100, sg = profit >= 0 ? '+' : '−';
        const title = `Прибыль ${sg}${money2(Math.abs(profit))} ₽ (${sg}${money2(Math.abs(pct))}%)`, desc = `${money2(sum)} ₽ · купил по ${money2(buy)} · продал по ${money2(sell)}`;
        const text = `🧮 <b>Расчёт сделки</b>\n\nСумма: <b>${money2(sum)} ₽</b>\nКупил по ${money2(buy)} ₽ → <b>${money2(usdt)} USDT</b>\n` +
          `Продал по ${money2(sell)} ₽ → <b>${money2(out)} ₽</b>\n\nПрибыль: <b>${sg}${money2(Math.abs(profit))} ₽</b> (${sg}${money2(Math.abs(pct))}%)\n` +
          `<i>Без комиссий бирж.</i> С комиссиями вашей биржи и сохранением в историю — в <b>P2Pro PRO</b> @P2ProAppBot`;
        try {
          if (!inlineCanDraw(q.from?.id ?? 0)) throw new Error('inline limit');
          const fid = await cardFileId(`deal-${sum}-${buy}-${sell}`, () => svgJpeg(dealCardSvg({ sum, buy, sell, usdt, out, profit, pct })));
          results.push(photo('deal', fid, title, desc, text));
        } catch (e) {
          if (String(e).indexOf('inline limit') < 0) console.error('inline deal card', e);
          results.push({ type: 'article', id: 'deal', title, description: desc, thumbnail_url: `${APP}icons/icon-192.png`, input_message_content: { parse_mode: 'HTML', message_text: text }, reply_markup: open });
        }
      }
    }
  }
  const main = await usdtRate();
  if (main) {
    const vals = await Promise.all(RP_FIATS.map(([c]) => fiatRate(c)));
    const now = new Date(), when = now.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' }) + ', ' + now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
    const ch = `${main.ch >= 0 ? '+' : '−'}${rub2(Math.abs(main.ch))}%`;
    const fiats = RP_FIATS.map(([, name, sym], i) => ({ name, v: vals[i] ? `${vals[i] >= 1000 ? Math.round(vals[i]).toLocaleString('ru-RU') : rub2(vals[i])} ${sym}` : '—' }));
    const title = `Курс USDT: ${rub2(main.rate)} ₽`, desc = `${ch} за сутки · ${RS()}`;
    const text = `💱 <b>Курс USDT · ${esc(when)}</b>\n\n🇷🇺 <b>${rub2(main.rate)} ₽</b> (${ch} за сутки)\n${fiats.filter((f) => f.v !== '—').map((f) => `${f.name}: ${f.v}`).join(' · ')}\n\n${rateSrc === 'xRocket' ? 'Биржа xRocket' : 'Источник: CoinGecko'} · курс через @P2ProAppBot`;
    try {
      // Карточка курса обновляется раз в 10 минут: все, кто шлёт курс в эти 10 минут, получают одну и ту же картинку
      const url = await cardFileId(`rate-${Math.floor(Date.now() / 600e3)}`, async () => {
        const { data: hist } = await admin.from('rate_history').select('usdt').gte('ts', new Date(Date.now() - DAY).toISOString()).order('ts');
        return svgJpeg(rateCardSvg({ when, rate: `${rub2(main.rate)} ₽`, ch: main.ch, hist: ((hist ?? []) as { usdt: number }[]).map((h) => +h.usdt), fiats }));
      });
      results.push(photo('rate', url, title, desc, text));
    } catch (e) {
      console.error('inline rate card', e);
      results.push({ type: 'article', id: 'rate', title, description: desc, thumbnail_url: `${APP}icons/icon-192.png`, input_message_content: { parse_mode: 'HTML', message_text: text }, reply_markup: open });
    }
  }
  await tg('answerInlineQuery', { inline_query_id: q.id, results, cache_time: m ? 10 : 60, is_personal: !!m, button: { text: '🚀 Открыть P2Pro', start_parameter: 'inline' } });
}

/* ---------- Возврат ушедших ---------- */
// Кто 10–45 дней не записывал сделки — одно сообщение с курсом и его лучшим месяцем. Один раз за перерыв.
// Кто выключил итоги дня кнопкой в боте, тому не пишем. Сами не отправляем: в 12:00 владелец получает список
// с кнопками «Напомнить» / «Отмена» и может убрать человека из списка (он не получит напоминаний, пока его не вернут)
type WbCand = { user_id: string; tg_id: number; label: string; name: string; username: string | null; days: number; last: number; skip: boolean };
async function wbCandidates(): Promise<WbCand[]> {
  const [tgs, users, trades, skip] = await Promise.all([rowsAll<{ user_id: string; tg_id: number; daily_off: boolean | null; username: string | null }>('tg_users', 'user_id, tg_id, daily_off, username', 'tg_id'),
    allUsers(), allTrades('user_id, ts'), stGet<string[]>('wb_skip', [])]);
  const byId = new Map(users.map((u) => [u.id, u])), last = new Map<string, number>(), now = Date.now(), skipSet = new Set(skip);
  for (const t of trades) last.set(t.user_id, Math.max(last.get(t.user_id) ?? 0, Date.parse(t.ts)));
  const done = new Map((await rowsAll<{ key: string; value: { last: number } }>('bot_state', 'key, value', 'key', (q) => q.like('key', 'wb:%'))).map((x) => [x.key, x.value?.last]));
  return tgs.filter((t) => { const l = last.get(t.user_id), u = byId.get(t.user_id);
    return !!l && !!u && !t.daily_off && !isBanned(u) && Number(t.tg_id) !== ADMIN_ID && now - l >= 10 * DAY && now - l < 45 * DAY && done.get('wb:' + t.user_id) !== l; })
    .map((t) => { const l = last.get(t.user_id)!, u = byId.get(t.user_id)!;
      return { user_id: t.user_id, tg_id: Number(t.tg_id), label: t.username ? '@' + t.username : nameOf(u), name: nameOf(u), username: t.username, days: Math.floor((now - l) / DAY), last: l, skip: skipSet.has(t.user_id) }; })
    .sort((a, b) => a.days - b.days).slice(0, 300);
}
// Список владельцу в бот. edit — правка «кого убрать»: кнопка на каждого
async function wbShow(chat: number, msgId: number | null, edit = false, fresh?: WbCand[]) {
  const c = fresh ?? await wbCandidates();
  await stSet('wb_pending', { ids: c.map((x) => x.user_id), at: Date.now() });
  const on = c.filter((x) => !x.skip);
  if (!c.length) return show(chat, msgId, '👋 <b>Напоминание ушедшим</b>\n\nСейчас некому напоминать.\n\nВ список попадают те, кто 10–45 дней не записывал сделки и ещё не получал напоминание за этот перерыв. Список сам приходит каждый день в 12:00, если есть кому написать.', kb([[{ text: '‹ Меню', callback_data: 'm' }]]));
  const line = (x: WbCand, i: number) => `${i + 1}. ${x.skip ? '<s>' : ''}${esc(x.label)} — ${x.days} ${plural(x.days, 'день', 'дня', 'дней')}${x.skip ? '</s> · убран' : ''}`;
  const off = c.length - on.length;
  const text = `👋 <b>Напоминание ушедшим</b>\n\nНе записывали сделки 10+ дней: <b>${c.length} ${plural(c.length, 'человек', 'человека', 'человек')}</b>` +
    (off ? ` (убрано из списка: ${off})` : '') + `\n\n` + c.slice(0, 40).map(line).join('\n') + (c.length > 40 ? `\n…и ещё ${c.length - 40}` : '') +
    (edit ? '\n\n<i>Нажмите на человека, чтобы убрать его из списка или вернуть. Убранные не получают напоминаний, пока их не вернут.</i>' : '');
  const rows: Btn[][] = [];
  if (edit) {
    const b = c.slice(0, 40).map((x, i) => ({ text: `${x.skip ? '➕' : '✖'} ${x.label}`.slice(0, 30), callback_data: 'wb:t:' + i }));
    for (let i = 0; i < b.length; i += 2) rows.push(b.slice(i, i + 2));
    rows.push([{ text: '‹ Готово', callback_data: 'wb:bk' }]);
  } else {
    if (on.length) rows.push([{ text: `✅ Напомнить (${on.length})`, callback_data: 'wb:go' }], [{ text: '👀 Пример себе', callback_data: 'wb:me' }]);
    rows.push([{ text: '✏️ Убрать / вернуть', callback_data: 'wb:ed' }, { text: '✖ Отмена', callback_data: 'wb:no' }], [{ text: '‹ Меню', callback_data: 'm' }]);
  }
  await show(chat, msgId, text, kb(rows));
}
// Цифры человека для напоминания: всего сделок, прибыль и лучший месяц — в его основной валюте (где больше всего сделок).
// Все сделки постранично: база отдаёт не больше 1000 строк за раз
async function wbStats(userId: string) {
  const rows = await rowsAll<{ ts: string; data: ATrade['data'] }>('trades', 'ts, data', 'ts', (q) => q.eq('user_id', userId).eq('deleted', false));
  const n: Record<string, number> = {};
  for (const x of rows) { const c = x.data?.cur || 'RUB'; n[c] = (n[c] ?? 0) + 1; }
  const cur = Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'RUB';
  const by: Record<string, number> = {}; let total = 0;
  for (const x of rows) {
    if ((x.data?.cur || 'RUB') !== cur) continue;
    const p = +(x.data?.profit ?? 0); if (!isFinite(p)) continue;
    const k = mskDay(Date.parse(x.ts)).slice(0, 7); by[k] = (by[k] ?? 0) + p; total += p;
  }
  const best = Object.entries(by).sort((a, b) => b[1] - a[1])[0], thisYear = mskDay(Date.now()).slice(0, 4);
  const label = (k: string) => MONTHS_RU[+k.slice(5) - 1].replace(/^./, (ch) => ch.toUpperCase()) + (k.slice(0, 4) === thisYear ? '' : ' ' + k.slice(0, 4));
  return { count: rows.length, cur, sym: CUR[cur] ?? cur, total, best: best && best[1] > 0 ? { month: label(best[0]), sum: best[1] } : null };
}
type WbStats = Awaited<ReturnType<typeof wbStats>>;
// Текст под картинкой (или вместо неё, если картинка не нарисовалась)
function wbText(st: WbStats, rate: { rate: number } | null) {
  return `👋 <b>Давно не виделись!</b>\n` + (rate ? `Курс USDT сейчас: <b>${rub2(rate.rate)} ${st.sym}</b> (${rateSrc}).\n` : '') +
    (st.best ? `Ваш лучший месяц — ${st.best.month}: <b>+${Math.round(st.best.sum).toLocaleString('ru-RU')} ${st.sym}</b>. ` : '') +
    `Записывайте сделки, чтобы статистика оставалась полной.`;
}
// Карточка напоминания: имя и @ник человека, сколько его не было и его цифры. Стиль — как у «Итогов дня»
function wbCardSvg(c: WbCand, st: WbStats, rate: { rate: number } | null) {
  const W = 1080, H = 1350, x = (v: string) => v.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]!));
  // В шрифтах нет эмодзи и экзотических букв — оставляем латиницу, кириллицу, цифры и знаки
  const clean = (v: string) => v.replace(/[^\p{Script=Latin}\p{Script=Cyrillic}\p{N} ._'-]/gu, '').replace(/\s+/g, ' ').trim();
  const full = clean(c.name), name = (full.length > 16 ? full.split(' ')[0] : full).slice(0, 16) || 'Трейдер', nick = c.username ? '@' + clean(c.username).slice(0, 26) : '';
  const nameSize = Math.min(104, Math.floor(880 / (name.length * 0.72 + 1)));
  const money = (v: number) => (v >= 0 ? '+' : '−') + Math.round(Math.abs(v)).toLocaleString('ru-RU') + ' ' + st.sym;
  const box = (bx: number, by: number, w: number, label: string, value: string, col = '#E8ECF2') => `<rect x="${bx}" y="${by}" width="${w}" height="150" rx="26" fill="#ffffff" fill-opacity=".045" stroke="#ffffff" stroke-opacity=".08"/>
    <text x="${bx + 34}" y="${by + 54}" font-family="Onest" font-size="28" fill="#8691A2">${x(label)}</text>
    <text x="${bx + 34}" y="${by + 112}" font-family="JetBrains Mono" font-weight="600" font-size="40" fill="${col}">${x(value)}</text>`;
  let grid = '';
  for (let i = 1; i < 12; i++) grid += `<line x1="${i * 90}" y1="0" x2="${i * 90}" y2="${H}" stroke="#fff" stroke-opacity=".025"/>`;
  for (let i = 1; i < 15; i++) grid += `<line x1="0" y1="${i * 90}" x2="${W}" y2="${i * 90}" stroke="#fff" stroke-opacity=".025"/>`;
  const bw = (W - 220) / 2, days = `${c.days} ${plural(c.days, 'день', 'дня', 'дней')}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><radialGradient id="g1" cx="22%" cy="16%" r="60%"><stop offset="0" stop-color="#F2B54B" stop-opacity=".24"/><stop offset="1" stop-color="#F2B54B" stop-opacity="0"/></radialGradient>
    <radialGradient id="g2" cx="90%" cy="85%" r="55%"><stop offset="0" stop-color="#3CD38A" stop-opacity=".12"/><stop offset="1" stop-color="#3CD38A" stop-opacity="0"/></radialGradient></defs>
  <rect width="${W}" height="${H}" fill="#0C0F14"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>${grid}
  <rect x="100" y="100" width="120" height="120" rx="32" fill="#F2B54B"/>
  <text x="160" y="172" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="46" fill="#1B1405">P2</text>
  <text x="160" y="200" text-anchor="middle" font-family="Unbounded" font-weight="800" font-size="15" letter-spacing="5" fill="#1B1405">PRO</text>
  <text x="250" y="160" font-family="Unbounded" font-weight="800" font-size="48" fill="#E8ECF2">P2Pro</text>
  <text x="250" y="202" font-family="Onest" font-size="28" fill="#8691A2">Учёт P2P-сделок</text>
  <text x="100" y="350" font-family="Onest" font-weight="600" font-size="30" letter-spacing="9" fill="#F2B54B">ДАВНО НЕ ВИДЕЛИСЬ</text>
  <text x="96" y="${350 + 30 + nameSize}" font-family="Unbounded" font-weight="800" font-size="${nameSize}" fill="#E8ECF2">${x(name)},</text>
  ${nick ? `<text x="100" y="${350 + 90 + nameSize}" font-family="JetBrains Mono" font-weight="600" font-size="34" fill="#F2B54B">${x(nick)}</text>` : ''}
  <text x="100" y="${350 + (nick ? 150 : 100) + nameSize}" font-family="Onest" font-size="36" fill="#B9BEC8">${x(`Вас не было ${days}. Сделки ждут!`)}</text>
  ${box(100, 700, W - 200, 'Ваш лучший месяц', st.best ? `${st.best.month} · ${money(st.best.sum)}` : '—', st.best ? '#3CD38A' : '#E8ECF2')}
  ${box(100, 870, bw, 'Всего сделок', st.count.toLocaleString('ru-RU'))}${box(120 + bw, 870, bw, 'Прибыль', st.total ? money(st.total) : '—', st.total >= 0 ? '#3CD38A' : '#FF6B6B')}
  ${rate ? box(100, 1040, W - 200, 'Курс USDT сейчас · ' + rateSrc, rub2(rate.rate) + ' ' + st.sym) : ''}
  <line x1="100" y1="${H - 110}" x2="${W - 100}" y2="${H - 110}" stroke="#fff" stroke-opacity=".1"/>
  <text x="100" y="${H - 56}" font-family="Onest" font-size="30" fill="#8691A2">Запишите сделки — статистика ждёт</text>
  <text x="${W - 100}" y="${H - 56}" text-anchor="end" font-family="Onest" font-weight="600" font-size="30" fill="#F2B54B">@P2ProAppBot</text></svg>`;
}
// Отправить напоминание: картинка + текст с кнопкой. Картинка не нарисовалась — только текст
async function wbDeliver(chat: number, c: WbCand, rate: { rate: number } | null, prefix = '') {
  const st = await wbStats(c.user_id);
  // Курс — в валюте человека: торгует в тенге — показываем USDT в тенге (нет курса — без строки курса)
  if (st.cur !== 'RUB') { const v = FX_HIST.includes(st.cur) ? await fiatRate(st.cur) : 0; rate = v > 0 ? { rate: v } : null; }
  const caption = prefix + wbText(st, rate);
  try {
    const jpg = await svgJpeg(wbCardSvg(c, st, rate)), fd = new FormData();
    fd.append('chat_id', String(chat)); fd.append('caption', caption); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(openBtn()));
    fd.append('photo', new Blob([jpg], { type: 'image/jpeg' }), 'P2Pro.jpg');
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((y) => y.json()).catch(() => null);
    if (r?.ok || r?.error_code === 403 || r?.error_code === 429) return r;   // доставлено или писать нельзя — текстом не повторяем
    console.error('wb card', r?.description);
  } catch (e) { console.error('wb card', e); }
  return tg('sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup: openBtn() });
}
// Почему Telegram не доставил: понятными словами для владельца
const wbWhy = (d?: string) => /blocked/i.test(d ?? '') ? 'заблокировал бота' : /initiate|chat not found|PEER_ID/i.test(d ?? '') ? 'не нажимал /start в боте — Telegram не даёт написать первым'
  : /deactivated/i.test(d ?? '') ? 'аккаунт удалён' : 'ошибка Telegram: ' + String(d ?? 'нет ответа').slice(0, 80);
async function wbSend(ids: string[]) {
  const c = (await wbCandidates()).filter((x) => !x.skip && ids.includes(x.user_id)), rate = await usdtRate(), now = Date.now();
  const ok: string[] = [], bad: string[] = [];
  for (const t of c) {
    let r = await wbDeliver(t.tg_id, t, rate);
    if (r?.error_code === 429) { await sleep((r.parameters?.retry_after ?? 3) * 1000); r = await wbDeliver(t.tg_id, t, rate); }
    // «Уже напомнили» — только если дошло или писать человеку бессмысленно (403). При сбое сети он останется в списке
    if (r?.ok || r?.error_code === 403) await stSet('wb:' + t.user_id, { last: t.last, at: now });
    if (r?.ok) ok.push(t.label); else bad.push(`${t.label} — ${wbWhy(r?.description)}`);
    await sleep(50);
  }
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `👋 <b>Напоминание ушедшим</b>: доставлено ${ok.length} из ${c.length}.` +
    (c.length ? '' : '\nНекому отправлять: список устарел — откройте его заново.') +
    (ok.length ? `\n\n✅ ${ok.slice(0, 30).map(esc).join(', ')}${ok.length > 30 ? ` и ещё ${ok.length - 30}` : ''}` : '') +
    (bad.length ? `\n\n❌ Не доставлено:\n${bad.slice(0, 20).map((x) => '• ' + esc(x)).join('\n')}${bad.length > 20 ? `\n…и ещё ${bad.length - 20}` : ''}` : '') });
  return ok.length;
}
// Кнопки под списком в боте (только владелец)
async function wbCallback(cq: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } }) {
  const d = cq.data ?? '', chat = cq.message?.chat.id ?? ADMIN_ID, mid = cq.message?.message_id ?? null;
  const pend = await stGet<{ ids: string[] } | null>('wb_pending', null);
  if (d === 'wb:no') { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Отменено' }); await stSet('wb_pending', { ids: [] });
    return show(chat, mid, '👋 Напоминание ушедшим — <b>отменено</b>. Список придёт снова завтра в 12:00 или по кнопке в админке.', kb([[{ text: '‹ Меню', callback_data: 'm' }]])); }
  if (d === 'wb:go') {
    if (!pend?.ids?.length) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Список устарел — откройте заново', show_alert: true });
    await stSet('wb_pending', { ids: [] });
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Отправляю…' });
    await show(chat, mid, '👋 Напоминание ушедшим — <b>отправляю</b>… Итог придёт отдельным сообщением.', null);
    background(wbSend(pend.ids).catch(async (e) => { console.error('wb send', e);
      await tg('sendMessage', { chat_id: ADMIN_ID, text: '⚠️ Напоминание ушедшим не отправилось из-за ошибки: ' + String((e as Error)?.message ?? e).slice(0, 200) + '\nПопробуйте ещё раз.' }); }));
    return;
  }
  if (d === 'wb:me') {   // пример себе: то же сообщение, что получит первый человек из списка
    const busy = await stGet<number>('wb_me_busy', 0);
    if (Date.now() - busy < 60e3) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Уже готовлю пример — подождите несколько секунд' });
    await stSet('wb_me_busy', Date.now());
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Готовлю пример…' });
    const c = (await wbCandidates()).find((x) => !x.skip);
    await stSet('wb_me_busy', 0);
    if (!c) await tg('sendMessage', { chat_id: ADMIN_ID, text: 'В списке ушедших сейчас никого нет — пример показать не на ком.' });
    if (c) await wbDeliver(ADMIN_ID, c, await usdtRate(), `<i>Пример — так увидит ${esc(c.label)}:</i>\n\n`);
    return;
  }
  if (d.startsWith('wb:t:')) {
    const id = pend?.ids?.[+d.slice(5)];
    if (!id) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Список устарел — откройте заново', show_alert: true });
    const skip = await stGet<string[]>('wb_skip', []), on = skip.includes(id);
    await stSet('wb_skip', on ? skip.filter((x) => x !== id) : [...skip, id].slice(-2000));
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: on ? 'Возвращён в список' : 'Убран из списка' });
    return wbShow(chat, mid, true);
  }
  await tg('answerCallbackQuery', { callback_query_id: cq.id });
  return wbShow(chat, mid, d === 'wb:ed');
}

/* ---------- Итоги месяца: 1-го числа после 11:00 МСК каждому, у кого были сделки (карточка рисуется в отдельном запуске) ---------- */
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_PREP = ['январю', 'февралю', 'марту', 'апрелю', 'маю', 'июню', 'июлю', 'августу', 'сентябрю', 'октябрю', 'ноябрю', 'декабрю'];
const MONTHS_CAP = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const monthStart = (m: string) => Date.parse(`${m}-01T00:00:00+03:00`);
const monthShift = (m: string, k: number) => { const [y, mo] = m.split('-').map(Number), t = y * 12 + (mo - 1) + k; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, '0')}`; };
async function monthTrades(userId: string, from: number, to: number) {
  const { data } = await admin.from('trades').select('ts, data').eq('user_id', userId).eq('deleted', false)
    .gte('ts', new Date(from).toISOString()).lt('ts', new Date(to).toISOString()).limit(20000);
  return ((data ?? []) as DayTrade[]).filter((t) => t.data && isFinite(+t.data.profit!));
}
async function monthSummary(userId: string, m: string) {
  const list = await monthTrades(userId, monthStart(m), monthStart(monthShift(m, 1)));
  if (!list.length) return null;
  const byCur = new Map<string, DayTrade[]>();
  for (const t of list) { const c = t.data.cur || 'RUB'; byCur.set(c, [...(byCur.get(c) ?? []), t]); }
  const [cur, main] = [...byCur.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const profit = main.reduce((a, t) => a + (+t.data.profit! || 0), 0), turnover = main.reduce((a, t) => a + (+t.data.sum! || 0), 0);
  const days = new Map<string, number>();
  for (const t of main) { const d = mskDay(Date.parse(t.ts)); days.set(d, (days.get(d) ?? 0) + (+t.data.profit! || 0)); }
  const [bestDay, bestProfit] = [...days.entries()].sort((a, b) => b[1] - a[1])[0];
  const count = new Map<string, number>();
  for (const t of list) { const k = [t.data.ex, t.data.bank].filter(Boolean).join(' · '); if (k) count.set(k, (count.get(k) ?? 0) + 1); }
  const pair = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  const prevList = (await monthTrades(userId, monthStart(monthShift(m, -1)), monthStart(m))).filter((t) => (t.data.cur || 'RUB') === cur);
  const prev = prevList.length ? prevList.reduce((a, t) => a + (+t.data.profit! || 0), 0) : null;
  const others = [...byCur.entries()].filter(([c]) => c !== cur).map(([c, l]) => money(l.reduce((a, t) => a + (+t.data.profit! || 0), 0), c));
  return { n: list.length, cur, profit, turnover, days: [...new Set(list.map((t) => mskDay(Date.parse(t.ts))))].length, bestDay, bestProfit, pair, prev, others };
}
async function monthSend(userId: string, m: string, manual = false) {
  const { data: t } = await admin.from('tg_users').select('tg_id, daily_off').eq('user_id', userId).maybeSingle();
  if (!t?.tg_id || (t.daily_off && !manual)) return;
  const mi = +m.slice(5) - 1, y = m.slice(0, 4), pmi = +monthShift(m, -1).slice(5) - 1;
  const d = await monthSummary(userId, m);
  if (!d) { if (manual) await tg('sendMessage', { chat_id: t.tg_id, text: `🗓 В ${MONTHS_PREP[mi].replace(/ю$/, 'е').replace(/у$/, 'е')} сделок не было.` }); return; }
  const pro = isPro(await subOf(userId)), cs = CUR[d.cur] ?? d.cur;
  const vs = d.prev ? (d.profit - d.prev) / Math.abs(d.prev) * 100 : null, pct = d.turnover ? d.profit / d.turnover * 100 : 0;
  const pctTxt = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(v >= 100 || v <= -100 ? 0 : 1).replace('.', ',')}%`;
  const bestDate = new Date(Date.parse(d.bestDay + 'T12:00:00+03:00')).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
  const text = `🗓 <b>Итоги ${MONTHS_GEN[mi]} ${y}</b>\n\n` +
    `💰 Прибыль: <b>${money(d.profit, d.cur)}</b>${d.others.length ? ` (и ${d.others.join(', ')})` : ''}\n` +
    (vs !== null ? `📈 К ${MONTHS_PREP[pmi]}: <b>${pctTxt(vs)}</b>\n` : '') +
    `🔁 Сделок: ${d.n} · торговых дней: ${d.days} · оборот ${Math.round(d.turnover).toLocaleString('ru-RU')} ${cs}\n` +
    `🏆 Лучший день: ${bestDate}, ${money(d.bestProfit, d.cur)}\n` +
    (d.pair ? `🔥 Чаще всего: ${esc(d.pair[0])} (${d.pair[1]})\n` : '') +
    (pro ? '' : `\n<i>Карточка без водяного знака — в PRO.</i>`);
  let png: Uint8Array | null = null;
  try {
    const r = await renderer();
    const svg = dayCardSvg({ pro, kicker: 'ИТОГИ МЕСЯЦА', date: `${MONTHS_CAP[mi]} ${y}`, rate: '', title: `${d.n} ${plural(d.n, 'сделка', 'сделки', 'сделок')} · ${d.days} ${plural(d.days, 'день', 'дня', 'дней')}`,
      big: money(d.profit, d.cur), pos: d.profit >= 0, sub: vs !== null ? `${pctTxt(vs)} к ${MONTHS_PREP[pmi]}` : `${pctTxt(pct)} к обороту`,
      count: String(d.n), turnover: `${Math.round(d.turnover).toLocaleString('ru-RU')} ${cs}`, bestLabel: `Лучший день · ${bestDate}`, best: money(d.bestProfit, d.cur, 0),
      goalLabel: 'Торговых дней', goal: String(d.days), pair: d.pair ? `${d.pair[0]} · ${d.pair[1]} ${plural(d.pair[1], 'раз', 'раза', 'раз')}`.slice(0, 40) : '—' });
    png = new r.Resvg(svg, { font: { fontBuffers: r.fonts, defaultFontFamily: 'Onest', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1080 } }).render().asPng();
  } catch (e) { console.error('month card', e); }
  if (png) {
    const fd = new FormData();
    fd.append('chat_id', String(t.tg_id)); fd.append('caption', text); fd.append('parse_mode', 'HTML'); fd.append('reply_markup', JSON.stringify(dayButtons(!!t.daily_off)));
    fd.append('photo', new Blob([png], { type: 'image/png' }), `P2Pro-${m}.png`);
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (r?.ok) return;
  }
  await tg('sendMessage', { chat_id: t.tg_id, text, parse_mode: 'HTML', reply_markup: dayButtons(!!t.daily_off) });
}
async function monthlyFanout(m: string) {
  const rows = await rowsAll<{ user_id: string }>('trades', 'user_id', 'ts', (q) => q.eq('deleted', false).gte('ts', new Date(monthStart(m)).toISOString()).lt('ts', new Date(monthStart(monthShift(m, 1))).toISOString()));
  const withTrades = new Set(rows.map((r) => r.user_id));
  const tgs = await rowsAll<{ user_id: string; daily_off: boolean | null }>('tg_users', 'user_id, daily_off', 'tg_id');
  const banned = new Set((await allUsers()).filter(isBanned).map((u) => u.id));
  const ids = tgs.filter((t) => withTrades.has(t.user_id) && !t.daily_off && !banned.has(t.user_id)).map((t) => t.user_id);
  for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map((uid) => selfCall({ monthly_user: uid, month: m })));
  await tg('sendMessage', { chat_id: ADMIN_ID, text: `🗓 Итоги ${MONTHS_GEN[+m.slice(5) - 1]} разосланы: ${ids.length} ${plural(ids.length, 'человеку', 'людям', 'людям')}.` });
}

/* ---------- Кабинет партнёра в боте (23-partner-cabinet.sql) ---------- */
// Владелец в админке жмёт «Выдать доступ» → получает одноразовую ссылку t.me/P2ProAppBot?start=pc_КОД (7 дней) и отправляет партнёру.
// Партнёр нажимает «Старт» — его Telegram привязывается к партнёрке, и у него в боте появляется /partner со своей статистикой
const PC_TTL = 7 * DAY;
async function partnerInvite(code: string) {
  const { data: p } = await admin.from('partners').select('code').eq('code', code).maybeSingle();
  if (!p) throw new Error('Партнёр не найден');
  const token = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => CODE_ABC[x % 32]).join('');
  await stSet('pinv:' + token, { code, exp: Date.now() + PC_TTL });
  return `https://t.me/P2ProAppBot?start=pc_${token}`;
}
// У партнёра в меню бота появляется /partner; при отключении меню возвращается к обычному
const pcCommands = (chat: number, on: boolean) => (on
  ? tg('setMyCommands', { scope: { type: 'chat', chat_id: chat }, commands: [{ command: 'start', description: 'Открыть P2Pro' }, { command: 'partner', description: 'Кабинет партнёра' }, { command: 'itogi', description: 'Итоги дня прямо сейчас' }] })
  : tg('deleteMyCommands', { scope: { type: 'chat', chat_id: chat } })).catch(() => null);
async function partnerUnlink(code: string) {
  const { error } = await admin.from('partners').update({ tg_id: null, tg_name: '' }).eq('code', code);
  if (error) throw error;
}
async function partnerClaim(from: { id: number; first_name?: string; username?: string }, token: string) {
  const v = /^[A-Z2-9]{16}$/.test(token) ? await stTake<{ code: string; exp: number }>('pinv:' + token) : null;
  if (!v || Date.now() > v.exp) return send(from.id, 'Ссылка для кабинета партнёра устарела или уже использована. Попросите новую.', false);
  const name = (from.username ? '@' + from.username : from.first_name ?? '').slice(0, 64);
  await admin.from('partners').update({ tg_id: null, tg_name: '' }).eq('tg_id', from.id);   // один Telegram — одна партнёрка
  const { data, error } = await admin.from('partners').update({ tg_id: from.id, tg_name: name }).eq('code', v.code).select('name, code');
  if (error || !data?.length) return send(from.id, 'Не получилось подключить кабинет — напишите владельцу P2Pro.', false);
  // Если партнёр до этого сам переходил по своей ссылке — это не реферал, свои оплаты ему не засчитываем
  await admin.from('partner_refs').delete().eq('tg_id', from.id).eq('code', v.code).then(() => {}, () => {});
  await pcCommands(from.id, true);
  await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `🤝 Партнёр <b>${esc(data[0].name || v.code)}</b> подключил кабинет в боте: ${esc(name) || 'без имени'}` });
  await partnerCabinet(from.id, null, true);
}
async function partnerCabinet(tgId: number, msgId: number | null, hello = false) {
  const { data: me } = await admin.from('partners').select('code').eq('tg_id', tgId).maybeSingle();
  if (!me) return false;
  const d = await partnerData(), p = d.list.find((x) => x.code === me.code);
  if (!p) return false;
  const mine = d.people.filter((x) => x.code === p.code), week = mine.filter((x) => Date.now() - Date.parse(x.at) < 7 * DAY).length;
  const r = (v: number) => Math.round(v).toLocaleString('ru-RU') + ' ₽', st = (v: number) => v ? ` + ${v.toLocaleString('ru-RU')} ⭐` : '';
  const text = (hello ? `✅ <b>Кабинет партнёра подключён!</b>\nОткрыть его снова — команда /partner.\n\n` : '') +
    `🤝 <b>Кабинет партнёра P2Pro</b>${p.name ? ' · ' + esc(p.name) : ''}\n\n` +
    `🔗 Ваша ссылка:\n<code>${p.link}</code>\n💼 Ваш процент: <b>${p.pct.toLocaleString('ru-RU')}%</b> со всех оплат приведённых людей` + (p.active ? '' : '\n⏸ Ссылка сейчас выключена — новые люди не засчитываются') + `\n\n` +
    `👥 Пришли по ссылке: <b>${p.joined}</b>${week ? ` (+${week} за неделю)` : ''}\n📱 Открыли приложение: ${p.registered}\n` +
    `💳 Оплатили: <b>${p.payers}</b> · сейчас с PRO: ${p.pro}\n💰 Выручка с ваших людей: ${r(p.rub)}${st(p.stars)}\n\n` +
    `📈 Ваша доля: <b>${r(p.shareRub)}</b>${st(p.shareStars)}\n✅ Выплачено: ${r(p.paidRub)}${st(p.paidStars)}\n` +
    `⏳ <b>К выплате: ${r(Math.max(0, p.owedRub))}${st(Math.max(0, p.owedStars))}</b>\n\n<i>Обновлено ${whenText(Date.now())}. Выплаты — по договорённости с владельцем P2Pro.</i>`;
  const muted = await pcMuted(p.code);
  const markup = kb([[{ text: '🔄 Обновить', callback_data: 'pc:r' }],
    [{ text: muted ? '🔔 Включить уведомления' : '🔕 Отключить уведомления', callback_data: 'pc:n' }],
    [{ text: '📤 Поделиться ссылкой', url: `https://t.me/share/url?url=${encodeURIComponent(p.link)}&text=${encodeURIComponent('P2Pro — калькулятор и журнал P2P-сделок прямо в Telegram')}` }]]);
  await show(tgId, msgId, text, markup);
  return true;
}

/* ---------- Сторож: каждые 10 минут проверяем, что всё работает. Сломалось дважды подряд — пишем владельцу, починилось — тоже ---------- */
type WatchState = Record<string, { n: number; since: number; alerted: boolean; detail: string }>;
const WATCH_NAMES: Record<string, string> = { bot: 'Бот не получает сообщения', auth: 'Вход и оплата (функция telegram-auth)', rate: 'Курс USDT (xRocket или запасной CoinGecko)', xr: 'Биржа xRocket (только курс USDT)', platega: 'Платёжка Platega (СБП и карта)', db: 'База данных' };
async function watchChecks(): Promise<Record<string, string>> {
  const bad: Record<string, string> = {};
  const t = (ms: number) => AbortSignal.timeout(ms);
  await Promise.all([
    (async () => { const w = await tg('getWebhookInfo', {});
      const r = w?.result; if (!w?.ok) bad.bot = 'Telegram не ответил';
      else if (!r?.url) bad.bot = 'Вебхук бота не настроен';
      else if (r.last_error_date && Date.now() / 1000 - r.last_error_date < 15 * 60 && (r.pending_update_count ?? 0) > 3) bad.bot = `${r.pending_update_count} сообщений ждут · ${String(r.last_error_message ?? '').slice(0, 120)}`; })(),
    (async () => { const r = await fetch(`${SB_URL}/functions/v1/telegram-auth`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '' }, body: '{}', signal: t(15000) }).catch((e) => e);
      if (!(r instanceof Response)) bad.auth = 'не отвечает: ' + String((r as Error)?.message ?? r).slice(0, 100);
      else if (r.status >= 500 || r.status === 404) bad.auth = `ошибка ${r.status}`; })(),
    (async () => { if (!await usdtRate()) bad.rate = 'курс не получить ни с xRocket, ни с CoinGecko — итоги дня и карточки без курса'; })(),
    (async () => { if (!await xrRate('RUB')) bad.xr = 'xRocket не отвечает — курс берём с запасного CoinGecko, на оплату это не влияет'; })(),
    (async () => { if (!Deno.env.get('PLATEGA_MERCHANT_ID')) return;
      const r = await fetch('https://app.platega.io', { method: 'HEAD', signal: t(15000) }).catch((e) => e);
      if (!(r instanceof Response)) bad.platega = 'сайт Platega не отвечает'; else if (r.status >= 500) bad.platega = `Platega отвечает ошибкой ${r.status}`; })(),
    (async () => { const { error } = await admin.from('subscriptions').select('user_id', { head: true, count: 'exact' }).limit(1); if (error) bad.db = String(error.message).slice(0, 120); })(),
  ].map((p) => p.catch((e) => console.error('watch', e))));
  return bad;
}
async function watchdog() {
  const bad = await watchChecks(), st = await stGet<WatchState>('watch', {}), now = Date.now();
  for (const k of Object.keys(WATCH_NAMES)) {
    const s = st[k] ?? { n: 0, since: now, alerted: false, detail: '' };
    if (bad[k]) {
      if (!s.n) s.since = now;
      s.n++; s.detail = bad[k];
      if (s.n >= 2 && !s.alerted) { s.alerted = true; await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `🚨 <b>Сторож P2Pro: проблема</b>\n\n${WATCH_NAMES[k]}\n<i>${esc(bad[k])}</i>\n\nПроверю снова через 10 минут. Сейчас всё — /health` }); }
    } else {
      if (s.alerted) await tg('sendMessage', { chat_id: ADMIN_ID, parse_mode: 'HTML', text: `✅ <b>Сторож P2Pro: снова работает</b>\n${WATCH_NAMES[k]} · не работало ~${Math.max(10, Math.round((now - s.since) / 60e3))} мин` });
      s.n = 0; s.alerted = false; s.detail = '';
    }
    st[k] = s;
  }
  await stSet('watch', st);
}
async function healthText() {
  const bad = await watchChecks();
  return `🩺 <b>Сторож P2Pro</b> · ${whenText(Date.now())}\n\n` + Object.entries(WATCH_NAMES).map(([k, n]) => `${bad[k] ? '🔴' : '🟢'} ${n}${bad[k] ? `\n    <i>${esc(bad[k])}</i>` : ''}`).join('\n') +
    `\n\nПроверяю сам каждые 10 минут. Если что-то сломается — сразу напишу.`;
}

// Вход по одноразовой ссылке из бота: код забираем одним запросом (второй раз не сработает) и выдаём сессию аккаунта владельца
// Код из 12 знаков без похожих (0/O, 1/I): ~60 бит — за 5 минут его не подобрать
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const adminCode = () => [...crypto.getRandomValues(new Uint8Array(12))].map((x) => CODE_ABC[x % 32]).join('');
async function adminRedeem(raw: string) {
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z2-9]{12}$/.test(code)) return aj({ error: 'bad' }, 400);
  const v = await stTake<{ exp: number }>('wa:' + code);
  if (!v || Date.now() > v.exp) return aj({ error: 'expired' }, 403);
  const { data: t } = await admin.from('tg_users').select('user_id').eq('tg_id', ADMIN_ID).maybeSingle();
  const u = t ? await userById(t.user_id) : null;
  if (!u?.email) return aj({ error: 'no owner' }, 500);
  const { data: link, error: le } = await admin.auth.admin.generateLink({ type: 'magiclink', email: u.email });
  if (le) throw le;
  const pub = createClient(SB_URL, Deno.env.get('SUPABASE_ANON_KEY') || SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await pub.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: 'magiclink' });
  if (error || !data.session) throw error ?? new Error('no session');
  await tg('sendMessage', { chat_id: ADMIN_ID, text: '🖥 Выполнен вход в веб-админку.' });
  return aj({ access_token: data.session.access_token, refresh_token: data.session.refresh_token });
}

async function adminApi(body: Record<string, unknown>) {
  if (!SERVICE || !TOKEN) return aj({ error: 'server' }, 500);
  if (body.admin_api === 'redeem') return adminRedeem(String(body.code ?? ''));
  const { data: ud, error: ue } = await admin.auth.getUser(typeof body.access_token === 'string' ? body.access_token : '');
  if (ue || !ud?.user) return aj({ error: 'auth' }, 401);
  if (await tgIdOf(ud.user.id) !== ADMIN_ID) return aj({ error: 'forbidden' }, 403);
  const act = String(body.admin_api), id = typeof body.id === 'string' ? body.id : '';
  const needUser = async () => { const u = id ? await userById(id) : null; if (!u) throw new Error('Пользователь не найден'); return u; };
  try {
    if (act === 'me') return aj({ ok: true, name: nameOfU(ud.user as AUser) });
    if (act === 'dash') return aj(await adminDash());
    if (act === 'usage') {
      // Статистика функций (25-usage.sql): сколько людей и сколько раз пользовались каждой функцией за 7 и 30 дней
      type UR = { day: string; feature: string; user_id: string; cnt: number };
      const since = mskDay(Date.now() - 29 * DAY), d7 = mskDay(Date.now() - 6 * DAY);
      let rows: UR[];
      try { rows = await rowsAll<UR>('feature_usage', 'day, feature, user_id, cnt', 'day', (q) => q.gte('day', since).order('feature').order('user_id')); }
      catch (_) { return aj({ missing: true }); }
      const F = new Map<string, { u7: Set<string>; u30: Set<string>; c7: number; c30: number }>(), D = new Map<string, Set<string>>(), a7 = new Set<string>(), a30 = new Set<string>();
      for (const r of rows) {
        const f = F.get(r.feature) ?? { u7: new Set(), u30: new Set(), c7: 0, c30: 0 }; F.set(r.feature, f);
        f.u30.add(r.user_id); f.c30 += r.cnt; a30.add(r.user_id);
        if (r.day >= d7) { f.u7.add(r.user_id); f.c7 += r.cnt; a7.add(r.user_id); }
        (D.get(r.day) ?? D.set(r.day, new Set()).get(r.day)!).add(r.user_id);
      }
      const days = Array.from({ length: 30 }, (_, i) => mskDay(Date.now() - (29 - i) * DAY)).map((d) => ({ d, n: D.get(d)?.size ?? 0 }));
      const bot = await botClicks().catch(() => null);   // кнопки бота (30-bot-clicks.sql)
      return aj({ bot, a7: a7.size, a30: a30.size, days, feats: [...F].map(([k, v]) => ({ k, u7: v.u7.size, u30: v.u30.size, c7: v.c7, c30: v.c30 })).sort((x, y) => y.u30 - x.u30 || y.c30 - x.c30) });
    }
    if (act === 'growth') { const d = Number(body.days); return aj(await adminGrowth([7, 30, 90].includes(d) ? d : 0)); }
    if (act === 'users') return aj({ users: await adminUsers() });
    if (act === 'payments') {
      const [users, subs, nicks] = await Promise.all([allUsers(), allSubs(), nicksMap()]), byUser = new Map(users.map((u) => [u.id, u])), out = [];
      for (const s of subs) for (const p of (s.payments ?? []) as (Pay & { refund?: boolean; code?: string; paid?: string })[]) {
        const u = byUser.get(s.user_id);
        out.push({ ts: p.ts, amount: +p.amount || 0, method: p.method ?? null, kind: payKind(p), period: p.period ?? null, days: p.days ?? null, refund: !!p.refund, code: p.code ?? null, paid: p.paid ?? null,
          user: s.user_id, name: u ? nameOfU(u) : '—', nick: nicks.get(s.user_id)?.username ?? null });
      }
      out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
      return aj({ payments: out.slice(0, 3000) });
    }
    if (act === 'user') { const r = await adminUser(id); return r ? aj(r) : aj({ error: 'Пользователь не найден' }, 404); }
    if (act === 'give') { const d = Number(body.days); if (!Number.isInteger(d) || d < 1 || d > 3650) throw new Error('Дни — от 1 до 3650'); const r = await giveDays(await needUser(), d); return aj({ ok: true, ...r, user: await adminUser(id) }); }
    if (act === 'revoke') { const r = await revokePro(await needUser()); return aj({ ok: true, ...r, user: await adminUser(id) }); }
    if (act === 'ban') { const notified = await setBan(await needUser(), !!body.on); return aj({ ok: true, notified, user: await adminUser(id) }); }
    if (act === 'price') { const cur = body.cur === 'rub' ? 'rub' : 'stars'; const r = await setPrice(await needUser(), Number(body.m), body.y ? Number(body.y) : undefined, cur); return aj({ ok: true, ...r, user: await adminUser(id) }); }
    if (act === 'discount') { const d = Number(body.pct); if (!Number.isInteger(d) || d < 1 || d > 90) throw new Error('Скидка — от 1 до 90%'); const r = await setDiscount(await needUser(), d); return aj({ ok: true, ...r, user: await adminUser(id) }); }
    // Убрать оплату из истории (тестовые покупки): исчезнет из выручки, графиков, воронки и доли партнёра. PRO не трогаем
    if (act === 'pay_delete') {
      await needUser();
      const ts = String(body.ts ?? ''), amt = Number(body.amount);
      const { data: sb, error: se } = await admin.from('subscriptions').select('payments').eq('user_id', id).maybeSingle();
      if (se || !sb) throw new Error('Подписка не найдена');
      const list = (sb.payments ?? []) as { ts: string; amount: number }[], i = list.findIndex((p) => p.ts === ts && +p.amount === amt);
      if (i < 0) throw new Error('Оплата не найдена — обновите страницу');
      const { error } = await admin.from('subscriptions').update({ payments: list.filter((_, j) => j !== i) }).eq('user_id', id);
      if (error) throw error;
      return aj({ ok: true, user: await adminUser(id) });
    }
    if (act === 'price_reset') { await needUser(); const { error } = await admin.from('custom_prices').delete().eq('user_id', id); if (error) throw error; return aj({ ok: true, user: await adminUser(id) }); }
    if (act === 'msg') { const t = String(body.text ?? '').trim(); if (!t) throw new Error('Пустое сообщение'); const u = await needUser(); return aj({ ok: true, notified: await notify(u.id, fmtText(t), kb([[{ text: '💬 Поддержка', url: SUPPORT }]])) }); }
    if (act === 'campaign') return aj({ campaign: await campaignRead() });
    if (act === 'campaign_save' || act === 'campaign_toggle') return aj({ ok: true, campaign: await campaignChange(act, body) });
    if (act === 'promos') {
      const { data: list } = await admin.from('promo_codes').select('*').order('created_at', { ascending: false });
      const { data: uses } = await admin.from('promo_uses').select('code, user_id, used_at').order('used_at', { ascending: false }).limit(500);
      const nicks = await nicksMap();
      return aj({ promos: list ?? [], uses: (uses ?? []).map((x: { code: string; user_id: string; used_at: string }) => ({ ...x, nick: nicks.get(x.user_id)?.username ?? null })) });
    }
    if (act === 'promo_create') {
      const dd = [Number(body.days) > 0 ? String(Number(body.days)) : '', Number(body.pct) > 0 ? Number(body.pct) + '%' : ''].filter(Boolean).join('+');
      const args = [String(body.code ?? ''), dd, body.max ? String(body.max) : '', body.ttl ? String(body.ttl) : '', ...(body.partner ? ['p:' + String(body.partner).trim()] : [])];
      const r = await promoCreate(args); if (!r.startsWith('✅')) throw new Error(r.replace(/<[^>]+>/g, ''));
      return aj({ ok: true });
    }
    if (act === 'promo_toggle') { const { data: p } = await admin.from('promo_codes').select('active').eq('code', String(body.code)).maybeSingle(); if (!p) throw new Error('Нет такого кода'); await admin.from('promo_codes').update({ active: !p.active }).eq('code', String(body.code)); return aj({ ok: true }); }
    if (act === 'promo_delete') { await admin.from('promo_codes').delete().eq('code', String(body.code)); return aj({ ok: true }); }
    if (act === 'users_export') return aj(await usersExport());
    if (act === 'partners') { const d = await partnerData(); return aj({ partners: d.list }); }
    if (act === 'partner') {
      const code = String(body.code ?? ''), d = await partnerData(), p = d.list.find((x) => x.code === code);
      if (!p) throw new Error('Партнёр не найден');
      const users = new Map((await allUsers()).map((u) => [u.id, u]));
      const people = d.people.filter((x) => x.code === code).map((x) => { const u = x.user ? users.get(x.user) : undefined; return { ...x, name: u ? nameOfU(u) : '' }; })
        .sort((a, b) => b.rub - a.rub || Date.parse(b.at) - Date.parse(a.at));
      return aj({ partner: p, people, payouts: d.pays.filter((x) => x.code === code).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) });
    }
    if (act === 'partner_save') { await partnerSave(body); return aj({ ok: true }); }
    if (act === 'partner_invite') return aj({ ok: true, link: await partnerInvite(String(body.code ?? '')) });
    if (act === 'partner_unlink') {
      const { data: p } = await admin.from('partners').select('tg_id').eq('code', String(body.code ?? '')).maybeSingle();
      await partnerUnlink(String(body.code ?? ''));
      if (p?.tg_id) { await pcCommands(Number(p.tg_id), false); await tg('sendMessage', { chat_id: p.tg_id, text: 'Кабинет партнёра P2Pro отключён владельцем.' }); }
      return aj({ ok: true });
    }
    if (act === 'partner_delete') { const { error } = await admin.from('partners').delete().eq('code', String(body.code ?? '')); if (error) throw error; return aj({ ok: true }); }
    if (act === 'partner_payout') {
      const amount = r2(Number(body.amount)), cur = body.cur === 'stars' ? 'stars' : 'rub';
      if (!(amount > 0) || amount > 1e7) throw new Error('Сумма должна быть больше нуля');
      const { error } = await admin.from('partner_payouts').insert({ code: String(body.code ?? ''), amount, cur, note: String(body.note ?? '').trim().slice(0, 200) });
      if (error) throw new Error(error.code === '23503' ? 'Партнёр не найден' : error.message);
      return aj({ ok: true });
    }
    if (act === 'partner_payout_del') { const { error } = await admin.from('partner_payouts').delete().eq('id', Number(body.id)); if (error) throw error; return aj({ ok: true }); }
    // Автоматика (то же, что в меню бота): сторож, канал, курс в канал, утренний отчёт, запланированное
    if (act === 'auto') {
      const [ap, rp, rep, sched, watch] = await Promise.all([stGet('autopost', { on: false, idx: 0, last: 0 }), stGet<RatePost>('ratepost', RP_DEF), stGet('report', { on: true, day: '' }),
        stGet<Sched[]>('sched', []), stGet<Record<string, { n: number; since: number; alerted: boolean; detail: string }>>('watch', {})]);
      return aj({ autopost: { on: !!ap.on, last: ap.last || 0 }, ratepost: { on: !!rp.on, times: rp.times }, hours: RP_HOURS, report: { on: rep.on !== false },
        sched: sched.map((x) => ({ id: x.id, kind: x.kind, aud: x.aud ?? null, at: x.at })).sort((x, y) => x.at - y.at),
        watch: Object.entries(WATCH_NAMES).map(([k, n]) => ({ k, n, bad: (watch[k]?.n ?? 0) >= 2, detail: watch[k]?.detail ?? '', since: watch[k]?.since ?? 0 })) });
    }
    // Раздел «📚 Полезное»: настройки, сохранение, превью себе в бот
    if (act === 'useful') {
      const cfg = await usefulCfg(), st = await botClicks('useful').then((x) => x.find((y) => y.k === 'useful')).catch(() => null);
      return aj({ cfg, stats: st, shown: usefulShown(cfg).length });
    }
    if (act === 'useful_save') { const cfg = usefulClean(body.cfg); await stSet('useful', cfg); return aj({ ok: true, cfg, shown: usefulShown(cfg).length }); }
    if (act === 'useful_preview') { const r = await usefulSend(ADMIN_ID, body.cfg ? usefulClean(body.cfg) : undefined); if (!r?.ok) throw new Error('Telegram не принял сообщение — проверьте ссылки'); return aj({ ok: true }); }
    if (act === 'health_now') { const bad = await watchChecks(); return aj({ checks: Object.entries(WATCH_NAMES).map(([k, n]) => ({ k, n, bad: !!bad[k], detail: bad[k] ?? '' })) }); }
    if (act === 'ap_toggle') { const ap = await stGet('autopost', { on: false, idx: 0, last: 0 }); await stSet('autopost', { ...ap, on: !ap.on }); return aj({ ok: true, on: !ap.on }); }
    if (act === 'tip_now') return aj({ ok: await postTip(true) });
    if (act === 'ch_post') {
      const t = String(body.text ?? '').trim(); if (!t) throw new Error('Пустой текст');
      const r = await tg('sendMessage', { chat_id: body.test ? ADMIN_ID : CHANNEL, text: fmtText(t), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb([[{ text: '🚀 Открыть P2Pro', url: BOT_LINK }]]) });
      if (!r?.ok) throw new Error(body.test ? 'Telegram не принял текст' : 'Не удалось: дайте боту право «Публикация сообщений» в канале');
      return aj({ ok: true });
    }
    if (act === 'rc_toggle' || act === 'rc_hour') {
      const rp = await stGet<RatePost>('ratepost', RP_DEF), day = mskDay(Date.now()), hour = new Date(Date.now() + 3 * 3600e3).getUTCHours();
      if (act === 'rc_toggle') rp.on = !rp.on;
      else { const h = Number(body.h); if (!RP_HOURS.includes(h)) throw new Error('Нет такого часа'); rp.times = rp.times.includes(h) ? rp.times.filter((x) => x !== h) : [...rp.times, h]; }
      for (const h of rp.times) if (h <= hour && rp.done[h] !== day) rp.done[h] = day;
      await stSet('ratepost', rp); return aj({ ok: true, on: rp.on, times: rp.times });
    }
    if (act === 'rc_send') { background(selfCall({ rate_post: body.channel ? 'channel' : 'admin' })); return aj({ ok: true }); }
    if (act === 'rp_toggle') { const rp = await stGet('report', { on: true, day: '' }); await stSet('report', { ...rp, on: !rp.on }); return aj({ ok: true, on: !rp.on }); }
    if (act === 'rp_send') { background(morningReport()); return aj({ ok: true }); }
    if (act === 'sched_cancel') { const list = await stGet<Sched[]>('sched', []); await stSet('sched', list.filter((x) => x.id !== String(body.sid ?? ''))); return aj({ ok: true }); }
    if (act === 'wl_open') { await wlPanel(ADMIN_ID, null); return aj({ ok: true }); }
    if (act === 'wb_propose') { const c = await wbCandidates(); await wbShow(ADMIN_ID, null, false, c); return aj({ ok: true, n: c.filter((x) => !x.skip).length, all: c.length }); }
    if (act === 'bc_counts') { const n = await Promise.all((['all', 'pro', 'exp', 'free'] as Aud[]).map((a) => recipients(a).then((r) => r.length))); return aj({ all: n[0], pro: n[1], exp: n[2], free: n[3] }); }
    if (act === 'bc_test' || act === 'bc_send') {
      const t = String(body.text ?? '').trim(); if (!t) throw new Error('Пустой текст');
      if (act === 'bc_test') { const r = await tg('sendMessage', { chat_id: ADMIN_ID, text: fmtText(t), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: openBtn() }); if (!r?.ok) throw new Error('Telegram не принял текст: ' + (r?.description ?? '')); return aj({ ok: true }); }
      const aud = (['all', 'pro', 'exp', 'free'] as Aud[]).includes(body.aud as Aud) ? body.aud as Aud : 'all';
      // Та же рассылка второй раз за 10 минут — почти наверняка двойное нажатие или повтор после обрыва связи
      const sig = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(aud + '\n' + t)))].slice(0, 12).map((x) => x.toString(16).padStart(2, '0')).join('');
      const last = await stGet<{ sig: string; at: number } | null>('bc_last', null);
      if (last?.sig === sig && Date.now() - last.at < 10 * 60e3) throw new Error('Эта рассылка уже ушла несколько минут назад — второй раз не отправляю');
      await stSet('bc_last', { sig, at: Date.now() });
      const n = (await recipients(aud)).length; background(broadcastText(fmtText(t), aud)); return aj({ ok: true, n });
    }
    if (act.startsWith('bl_')) { const r = await blAdmin(act, body); if (r) return aj(r); }
    return aj({ error: 'Неизвестное действие' }, 400);
  } catch (e) { return aj({ error: String((e as Error)?.message ?? e).slice(0, 300) }, 400); }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: ACORS });
  if (req.method !== 'POST') return aj({ error: 'method' }, 405);
  const raw = await boundedBody(req, 10 * 1024 * 1024);
  if (raw === null) return aj({ error: 'Слишком большой запрос' }, 413);
  // deno-lint-ignore no-explicit-any
  let update: any = null;
  try { update = JSON.parse(raw); } catch (_) { /* не JSON */ }
  // Веб-админка: своя проверка (сессия владельца), секрет Telegram ей не нужен
  if (raw.length > 9e6) return aj({ error: 'Слишком большой запрос' }, 413);
  // Приложение: общий чёрный список (только PRO, проверка по сессии пользователя)
  if (typeof update?.bl_api === 'string') return blApi(update).catch((e) => { console.error('bl api', e); return aj({ error: 'server' }, 500); });
  if (typeof update?.admin_api === 'string') return adminApi(update).catch((e) => { console.error('admin api', e); return aj({ error: 'server' }, 500); });
  // Принимаем запросы только от Telegram и от расписания Supabase: оба присылают секрет, который мы задали
  if (!SECRET || req.headers.get('x-telegram-bot-api-secret-token') !== SECRET) return new Response('forbidden', { status: 403 });
  if (SERVICE) await blCols().catch(() => {}); // only after a trusted Telegram/cron request
  if (update?.cron === 'daily') { if (TOKEN && SERVICE) background(dailyFanout()); return new Response('ok'); }
  if (update?.cron) { if (TOKEN && SERVICE) await tick().catch((e) => console.error('tick', e)); return new Response('ok'); }
  if (update?.rate_post === 'channel' || update?.rate_post === 'admin') {
    if (TOKEN && SERVICE) { const ok = await ratePost(update.rate_post === 'channel' ? CHANNEL : ADMIN_ID).catch((e) => { console.error('rate post', e); return false; });
      if (!ok && update.rate_post === 'channel') await tg('sendMessage', { chat_id: ADMIN_ID, text: '⚠️ Карточка курса не опубликована: проверьте, что у бота есть право «Публикация сообщений» в канале.' }); }
    return new Response('ok');
  }
  if (typeof update?.monthly_user === 'string') { if (TOKEN && SERVICE) await monthSend(update.monthly_user, String(update.month ?? '')).catch((e) => console.error('month', e)); return new Response('ok'); }
  if (typeof update?.daily_user === 'string') { if (TOKEN && SERVICE) await dailySend(update.daily_user, String(update.day ?? mskDay(Date.now()))).catch((e) => console.error('daily', e)); return new Response('ok'); }
  const isAdmin = (id?: number) => id === ADMIN_ID && !!SERVICE && !!TOKEN;
  // Курс в любом чате (инлайн-режим)
  if (update?.inline_query) { if (TOKEN) await inlineAnswer(update.inline_query).catch((e) => console.error('inline', e)); return new Response('ok'); }
  // Оплата звёздами: проверка перед списанием и успешный платёж
  if (update?.pre_checkout_query) { await preCheckout(update.pre_checkout_query).catch((e) => console.error('precheckout', e)); return new Response('ok'); }
  if (update?.message?.successful_payment) { await paid(update.message).catch((e) => console.error('paid', e)); return new Response('ok'); }
  // Нажатие кнопки в админ-панели
  const cq = update?.callback_query;
  const who = cq?.from?.id ?? update?.message?.from?.id;
  if (who && !isAdmin(who) && (flood(who) || (SERVICE && !(await allowRate('bot', String(who), true))))) { if (cq) await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Слишком часто — подождите немного' }); return new Response('ok'); }
  if (cq && /^l[gn]:/.test(cq.data ?? '') && SERVICE) { await loginAnswer(cq).catch((e) => console.error('login', e)); return new Response('ok'); }
  // Кнопки меню и админки отвечаем Telegram сразу, а работу (картинки, подсчёты по всем сделкам) доделываем после.
  // Иначе Telegram ждёт, считает бота зависшим, шлёт нажатие повторно и держит остальные сообщения в очереди
  if (cq && /^rfc:[a-f0-9]{32}$/.test(cq.data??'') && SERVICE) {
    await tg('answerCallbackQuery',{callback_query_id:cq.id});
    if(cq.message?.chat.id===cq.from.id) background(rfStart(cq.from.id,cq.data.slice(4)));
    return new Response('ok');
  }
  if (cq && /^my:/.test(cq.data ?? '') && SERVICE) { background(myCallback(cq).catch((e) => console.error('my', e))); return new Response('ok'); }
  if (cq && /^sv:/.test(cq.data ?? '') && SERVICE) { await saveChatDeal(cq).catch((e) => console.error('save deal', e)); return new Response('ok'); }
  if (cq && cq.data === 'pc:n' && SERVICE) {
    const { data: me } = await admin.from('partners').select('code').eq('tg_id', cq.from.id).maybeSingle();
    if (me) {
      const off = !await pcMuted(me.code);
      await stSet('pmute:' + me.code, off);
      await tg('answerCallbackQuery', { callback_query_id: cq.id, text: off ? 'Уведомления отключены. Статистика по-прежнему в /partner' : 'Уведомления включены' });
      await partnerCabinet(cq.from.id, cq.message?.message_id ?? null).catch((e) => console.error('pc', e));
    } else await tg('answerCallbackQuery', { callback_query_id: cq.id });
    return new Response('ok');
  }
  if (cq && cq.data === 'pc:r' && SERVICE) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Обновляю…' }); await partnerCabinet(cq.from.id, cq.message?.message_id ?? null).catch((e) => console.error('pc', e)); return new Response('ok'); }
  if (cq && (cq.data === 'doff' || cq.data === 'don') && SERVICE) { await dailyToggle(cq).catch((e) => console.error('daily toggle', e)); return new Response('ok'); }
  if (cq && cq.data === 'sub:chk' && SERVICE) { background(subCheck(cq).catch((e) => console.error('sub', e))); return new Response('ok'); }
  if (cq && /^wb:/.test(cq.data ?? '') && isAdmin(cq.from?.id)) { background(wbCallback(cq).catch((e) => console.error('wb', e))); return new Response('ok'); }
  if (cq) {
    if (isAdmin(cq.from?.id)) background(adminCallback(cq).catch((e) => console.error('admin cb', e)));
    else await tg('answerCallbackQuery', { callback_query_id: cq.id });
    return new Response('ok');
  }
  const msg: Msg | undefined = update?.message;
  // Отвечаем только в личных чатах; на ошибки Telegram всё равно получает «ok», иначе будет слать повторно
  if (msg?.chat?.type === 'private' && TOKEN) {
    const text: string = msg.text ?? '';
    try {
      if (text.startsWith('/start login_') && SERVICE) { await loginPrompt(msg); return new Response('ok'); }
      // Вернулись со страницы оплаты СБП: показываем, включился ли PRO
      if (text.trim() === '/start paid' && SERVICE) { await paidBack(msg.chat.id, msg.from?.id ?? 0); return new Response('ok'); }
      // Итоги дня прямо сейчас — для любого, кто входил в P2Pro через Telegram
      if (/^\/itogi(@\w+)?$/i.test(text.trim()) && SERVICE) {
        const { data: t } = await admin.from('tg_users').select('user_id').eq('tg_id', msg.from?.id ?? 0).maybeSingle();
        if (t && !dayBusy(msg.from?.id ?? 0)) await dailySend(t.user_id, mskDay(Date.now()), true);
        else await send(msg.chat.id, 'Сначала войдите в P2Pro через Telegram — кнопка «Открыть P2Pro» ниже.');
        return new Response('ok');
      }
      if (isAdmin(msg.from?.id) && await adminMessage(msg)) return new Response('ok');
      if(msg.from && SERVICE) {
        const rm=text.trim().match(/^\/start r_([a-f0-9]{10}|[a-f0-9]{32})$/);
        if(rm && await rfStart(msg.from.id,rm[1])) return new Response('ok');
        if(/^\/ref(@\w+)?$/i.test(text.trim())) {await rfCabinet(msg.from.id,undefined);return new Response('ok');}
        if(await rfAnswer(msg)) return new Response('ok');
      }
      // Партнёр подключает свой кабинет по ссылке из админки
      const pc = text.trim().match(/^\/start pc_([A-Z2-9]{16})$/);
      if (pc && msg.from && SERVICE) { await partnerClaim(msg.from, pc[1]); return new Response('ok'); }
      if (/^\/partner(@\w+)?$/i.test(text.trim()) && msg.from && SERVICE) { if (await partnerCabinet(msg.from.id, null)) return new Response('ok'); }
      // Пришёл по ссылке партнёра — запоминаем, затем обычное приветствие
      const pm = text.trim().match(/^\/start p_([A-Za-z0-9_]{2,24})$/);
      if (pm && msg.from && SERVICE) await partnerJoin(msg.from, pm[1]).catch((e) => console.error('partner', e));
      if (text.startsWith('/start')) {
        // Первый запуск бота и метка ссылки (31-bot-starts.sql) — для воронки и источников в админке
        const src = (text.trim().split(/\s+/)[1] ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'direct';
        if (msg.from?.id && msg.chat.type === 'private' && SERVICE) background(admin.from('bot_starts').upsert({ tg_id: msg.from.id, src }, { onConflict: 'tg_id', ignoreDuplicates: true }).then(() => {}, () => {}));
        if (SUB_GATE && SERVICE && msg.from?.id && !isAdmin(msg.from.id) && !(await isSubscribed(msg.from.id))) await subPrompt(msg.chat.id, msg.from.first_name ?? '');
        else await sendWelcome(msg.chat.id, msg.from?.id ?? 0, msg.from?.first_name ?? '');
      }
      else await send(msg.chat.id, HELP);
    } catch (_) { /* сеть Telegram недоступна — пропускаем */ }
  }
  return new Response('ok');
});
