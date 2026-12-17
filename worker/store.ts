import { botText, bundleDetails, productPrices, hydrateStore, matchesPayment, newStore, storeAmount, validateStore, type StoreConfig } from '../shared/store';
import { parseObject, type JsonObject } from '../shared/types';
import { decrypt, encrypt, equalSecret, HttpError, readJson, readLimited, validateUrl } from './security';
import { checkCatalog, invoiceCurrent, offerServices, type Snapshot } from './store-offers';
import { prepareDelivery, revokeDelivery, sendDelivery, type Order } from './store-delivery';
import { telegramCall } from './telegram-api';
export { telegramCall } from './telegram-api';

interface Secrets { token: string; hook: string; botId?: number }
interface Saved { config: string; secrets: string; username: string; webhook: string; connected: number; revision: number }
interface Update { update_id: number; message?: { chat: { id: number; type: string }; from?: { id: number }; text?: string; photo?: { file_id: string; file_size?: number }[]; document?: { file_id: string; mime_type?: string; file_size?: number }; successful_payment?: { invoice_payload: string; currency: string; total_amount: number; telegram_payment_charge_id: string } }; callback_query?: { id: string; from: { id: number }; message?: { chat: { id: number; type: string } }; data?: string }; pre_checkout_query?: { id: string; from: { id: number }; currency: string; total_amount: number; invoice_payload: string } }
const output = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'no-store' } });
async function saved(env: Env) { return env.DB.prepare('SELECT * FROM telegram_store WHERE id=1').first<Saved>(); }
async function load(env: Env) { const row = await saved(env); if (!row) throw new HttpError(409, 'Save your Telegram store first.'); return { row, config: hydrateStore(JSON.parse(row.config) as StoreConfig), secrets: await decrypt<Secrets>(row.secrets, env.ENCRYPTION_KEY) }; }
export async function storeAdmin(request: Request, env: Env, reviewer = 'panel admin') {
  const path = new URL(request.url).pathname;
  const receiptPath = path.match(/^\/api\/store\/orders\/([a-f0-9-]{36})\/receipt$/);
  if (receiptPath && request.method === 'GET') {
    const version = new URL(request.url).searchParams.get('v');
    const order = await env.DB.prepare('SELECT receipt,receipt_version FROM telegram_orders WHERE id=?').bind(receiptPath[1]).first<{ receipt: string; receipt_version: number }>();
    if (version && Number(version) !== order?.receipt_version) throw new HttpError(409, 'This receipt was replaced. Refresh Orders.');
    if (!order?.receipt) throw new HttpError(404, 'No receipt uploaded.');
    const { secrets } = await load(env), receipt = await decrypt<Receipt>(order.receipt, env.ENCRYPTION_KEY);
    const file = parseObject(await telegramCall(secrets.token, 'getFile', { file_id: receipt.fileId }));
    if (typeof file.file_path !== 'string' || !/^[a-zA-Z0-9_/-]+\.(jpg|jpeg|png)$/i.test(file.file_path) || file.file_path.includes('..')) throw new HttpError(502, 'Telegram did not return a supported receipt image.');
    let response: Response;
    try { response = await fetch(`https://api.telegram.org/file/bot${secrets.token}/${file.file_path}`, { redirect: 'manual', signal: AbortSignal.timeout(8000) }); } catch { throw new HttpError(502, 'Receipt could not be loaded. Review it in Telegram.'); }
    if (!response.ok) throw new HttpError(502, 'Receipt could not be loaded.');
    const content = await readLimited(response, 10 * 1024 * 1024), bytes = new Uint8Array(content), png = [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b), jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!png && !jpeg) throw new HttpError(502, 'Unsupported receipt image.');
    return new Response(content, { headers: { 'Content-Type': png ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (path === '/api/store' && request.method === 'GET') { const row = await saved(env); return output(row ? { config: { ...hydrateStore(JSON.parse(row.config)), revision: row.revision }, hasToken: Boolean((await decrypt<Secrets>(row.secrets, env.ENCRYPTION_KEY)).token), username: row.username, webhook: row.webhook, connected: Boolean(row.connected) } : { config: newStore(), hasToken: false, username: '', webhook: '', connected: false }); }
  if (path === '/api/store' && request.method === 'PUT') {
    const input = await readJson<{ config: StoreConfig; token?: string }>(request); let config: StoreConfig;
    try { config = validateStore(input.config); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const row = await saved(env), secrets: Secrets = row ? await decrypt<Secrets>(row.secrets, env.ENCRYPTION_KEY) : { token: '', hook: crypto.randomUUID().replaceAll('-', '') };
    if (input.token !== undefined && (typeof input.token !== 'string' || input.token && !/^\d{5,20}:[a-zA-Z0-9_-]{20,120}$/.test(input.token))) throw new HttpError(400, 'Enter the bot token from BotFather.');
    const changedToken = Boolean(input.token && input.token !== secrets.token);
    let sameBot = false;
    if (changedToken && row?.connected) {
      if (config.enabled) throw new HttpError(409, 'Pause sales before rotating the bot token.');
      const me = parseObject(await telegramCall(input.token!, 'getMe'));
      sameBot = Boolean(me.is_bot && (secrets.botId ? me.id === secrets.botId : me.username === row.username));
      if (!sameBot) throw new HttpError(409, 'Existing purchases belong to this bot. Use its new token, rather than a different bot.');
    }
    if (!row && config.revision !== 0) throw new HttpError(409, 'Reload the store before saving.');
    if (changedToken && !sameBot && (await env.DB.prepare('SELECT COUNT(*) AS count FROM telegram_orders').first<{ count: number }>())?.count) throw new HttpError(409, 'Keep the original bot for purchase history. A token for another bot cannot take over existing customers.');
    if (input.token) secrets.token = input.token;
    if (changedToken && !sameBot) { secrets.hook = crypto.randomUUID().replaceAll('-', ''); delete secrets.botId; }
    if (config.enabled !== Boolean(row && JSON.parse(row.config).enabled)) throw new HttpError(400, 'Use Start or Pause to change store availability.');
    await checkCatalog(env, config, config.enabled);
    const next = { ...config, revision: config.revision + 1 };
    const result = await env.DB.prepare('INSERT INTO telegram_store(id,revision,config,secrets,username,webhook,connected) VALUES(1,?,?,?,\'\',\'\',0) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,config=excluded.config,secrets=excluded.secrets,username=CASE WHEN ? THEN \'\' ELSE telegram_store.username END,webhook=CASE WHEN ? THEN \'\' ELSE telegram_store.webhook END,connected=CASE WHEN ? THEN 0 ELSE telegram_store.connected END WHERE telegram_store.revision=? RETURNING id').bind(next.revision, JSON.stringify(next), await encrypt(secrets, env.ENCRYPTION_KEY), Number(changedToken && !sameBot), Number(changedToken && !sameBot), Number(changedToken && !sameBot), config.revision).first();
    if (!result) throw new HttpError(409, 'The store changed in another session. Reload before saving.');
    return output({ config: next });
  }
  if (path === '/api/store/orders' && request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    const page = Number(params.get('page') || 0);
    if (!Number.isSafeInteger(page) || page < 0 || page > 1000000) throw new HttpError(400, 'Invalid page.');
    const filter = params.get('review') === '1' ? "WHERE status='awaiting_approval'" : '';
    return output((await env.DB.prepare(`SELECT id,user_id,product_name,amount,status,created_at,paid_at,email,error,currency,payment_method,receipt_version,reviewed_by,receipt!='' AS has_receipt,
      1+COALESCE(json_array_length(snapshot,'$.additionalServices'),0) AS server_count FROM telegram_orders ${filter} ORDER BY created_at DESC,id DESC LIMIT 100 OFFSET ?`).bind(page * 100).all()).results);
  }
  const action = path.match(/^\/api\/store\/(test|connect|start|pause)$/);
  if (action && request.method === 'POST') {
    const { row, config, secrets } = await load(env);
    if (!secrets.token) throw new HttpError(400, 'Save a bot token first.');
    if (action[1] === 'test') { const me = parseObject(await telegramCall(secrets.token, 'getMe')); if (!me.is_bot || typeof me.username !== 'string') throw new HttpError(502, 'This token does not identify a Telegram bot.'); await env.DB.prepare('UPDATE telegram_store SET username=? WHERE id=1 AND revision=?').bind(me.username, row.revision).run(); return output({ username: me.username }); }
    if (action[1] === 'start' || action[1] === 'connect') {
      const origin = new URL(request.url).origin; validateUrl(origin);
      if (action[1] === 'start') {
        if (!config.starsEnabled && !config.transfer.enabled) throw new HttpError(400, 'Enable at least one payment method before opening sales.');
        if (!config.support.trim() || !config.terms.trim() || !config.products.some(p => p.enabled)) throw new HttpError(400, 'Add support details, purchase terms, and at least one active product.');
        try { validateStore(config); } catch (e) { throw new HttpError(400, (e as Error).message); }
        await checkCatalog(env, config, true);
      }
      const me = parseObject(await telegramCall(secrets.token, 'getMe'));
      if (!me.is_bot || !Number.isSafeInteger(me.id) || typeof me.username !== 'string') throw new HttpError(502, 'Telegram did not identify a valid bot.');
      const webhook = origin + '/telegram/webhook';
      await telegramCall(secrets.token, 'setMyName', { name: config.name });
      await telegramCall(secrets.token, 'setMyDescription', { description: Array.from(config.welcome).slice(0, 512).join('') });
      await telegramCall(secrets.token, 'setMyCommands', { commands: [{ command: 'start', description: config.language === 'fa' ? 'فروشگاه' : 'Open store' }, { command: 'id', description: config.language === 'fa' ? 'شناسه عددی من' : 'My numeric Telegram ID' }, { command: 'myconfigs', description: config.language === 'fa' ? 'کانفیگ‌ها و سفارش‌های من' : 'My configs and orders' }, { command: 'terms', description: config.language === 'fa' ? 'قوانین خرید' : 'Purchase terms' }, { command: 'support', description: config.language === 'fa' ? 'پشتیبانی' : 'Customer support' }, { command: 'paysupport', description: config.language === 'fa' ? 'پشتیبانی پرداخت' : 'Payment support' }] });
      await telegramCall(secrets.token, 'setWebhook', { url: webhook, secret_token: secrets.hook, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'], drop_pending_updates: false });
      const result = await env.DB.prepare('UPDATE telegram_store SET config=?,revision=revision+1,username=?,webhook=?,connected=1,secrets=? WHERE id=1 AND revision=? RETURNING id').bind(JSON.stringify({ ...config, enabled: action[1] === 'start' || config.enabled, revision: row.revision + 1 }), String(me.username), webhook, await encrypt({ ...secrets, botId: me.id }, env.ENCRYPTION_KEY), row.revision).first();
      if (!result) throw new HttpError(409, 'Store settings changed while connecting. Reload and check the connection.');
      return output({ connected: true });
    }
    // Keep the webhook active while paused, so already-paid orders still deliver.
    const paused = await env.DB.prepare('UPDATE telegram_store SET config=?,revision=revision+1 WHERE id=1 AND revision=?').bind(JSON.stringify({ ...config, enabled: false, revision: row.revision + 1 }), row.revision).run();
    if (!paused.meta.changes) throw new HttpError(409, 'Store settings changed. Refresh and pause again.');
    return output({ paused: true });
  }
  const orderAction = path.match(/^\/api\/store\/orders\/([a-f0-9-]{36})\/(retry|refund|approve|reject)$/);
  if (orderAction && request.method === 'POST') {
    if (['approve', 'reject'].includes(orderAction[2])) { const body = await readJson<{ receiptVersion: number }>(request); if (!await reviewTransfer(env, orderAction[1], orderAction[2] === 'approve', reviewer, body.receiptVersion)) throw new HttpError(409, 'This receipt was already reviewed or replaced. Refresh Orders.'); return output({ success: true }); }
    if (orderAction[2] === 'retry') { await fulfillOrder(env, orderAction[1]); return output({ success: true }); }
    const order = await env.DB.prepare('SELECT * FROM telegram_orders WHERE id=?').bind(orderAction[1]).first<Order>();
    if (order?.payment_method === 'transfer') throw new HttpError(409, 'Return a card transfer through your bank and contact the buyer. BenX cannot refund a bank transfer automatically.');
    if (!order?.charge_id || !['paid', 'delivery_failed', 'refund_pending'].includes(order.status)) throw new HttpError(409, 'Only an undelivered paid order can be refunded.');
    const claim = await env.DB.prepare("UPDATE telegram_orders SET status='refund_pending',lease_until=? WHERE id=? AND status IN ('paid','delivery_failed','refund_pending') AND lease_until<? RETURNING *").bind(Date.now() + 300000, order.id, Date.now()).first<Order>();
    if (!claim) throw new HttpError(409, 'This order is being processed.');
    try {
      const { secrets } = await load(env);
      await revokeDelivery(env, claim);
      await telegramCall(secrets.token, 'refundStarPayment', { user_id: order.user_id, telegram_payment_charge_id: order.charge_id });
      await env.DB.prepare("UPDATE telegram_orders SET status='refunded',lease_until=0,error='' WHERE id=?").bind(order.id).run();
    }
    catch (e) { await env.DB.prepare("UPDATE telegram_orders SET lease_until=0,error='Refund not confirmed. Check Telegram before retrying.' WHERE id=?").bind(order.id).run(); throw e; }
    return output({ refunded: true });
  }
  throw new HttpError(405, 'Store action not supported.');
}
function chunks<T>(rows: T[], columns: number) { return Array.from({ length: Math.ceil(rows.length / columns) }, (_, i) => rows.slice(i * columns, (i + 1) * columns)); }
function keyboard(config: StoreConfig) { return { inline_keyboard: [...chunks([{ text: config.buyLabel, callback_data: 'plans' }, { text: config.configsLabel, callback_data: 'configs' }], config.buttonColumns), ...chunks(config.buttons.map(b => ({ text: b.label, url: b.url })), config.buttonColumns), ...chunks([{ text: botText(config, 'support'), callback_data: 'support' }, { text: botText(config, 'terms'), callback_data: 'terms' }], config.buttonColumns)] }; }
interface Receipt { fileId: string; document: boolean }
async function acceptReceipt(env: Env, userId: number, message: NonNullable<Update['message']>, config: StoreConfig, token: string) {
  const session = await env.DB.prepare('SELECT order_id FROM telegram_receipt_sessions WHERE user_id=? AND expires_at>?').bind(userId, Date.now()).first<{ order_id: string }>();
  const file = message.photo?.at(-1) ?? message.document;
  if (!session || !file || !file.file_id || file.file_id.length > 1024 || (file.file_size ?? 0) > 10 * 1024 * 1024 || message.document && !['image/jpeg', 'image/png'].includes(message.document.mime_type ?? '')) {
    await telegramCall(token, 'sendMessage', { chat_id: userId, text: botText(config, 'receiptFormat') }); return;
  }
  const receipt = await encrypt({ fileId: file.file_id, document: Boolean(message.document) } satisfies Receipt, env.ENCRYPTION_KEY);
  const order = await env.DB.prepare("UPDATE telegram_orders SET receipt=?,status='awaiting_approval',receipt_notified=0,notified_admins='[]',last_attempt_at=0,receipt_version=receipt_version+1,reviewed_by='',error='' WHERE id=? AND user_id=? AND payment_method='transfer' AND status='awaiting_receipt' AND COALESCE(reviewed_at,created_at)>? RETURNING *").bind(receipt, session.order_id, userId, Date.now() - 86400000).first<Order>();
  if (!order) return;
  await env.DB.prepare('DELETE FROM telegram_receipt_sessions WHERE user_id=? AND order_id=?').bind(userId, order.id).run();
  try { await telegramCall(token, 'sendMessage', { chat_id: userId, text: botText(config, 'received') }); } catch { /* The saved order remains visible through /myconfigs. */ }
  try { await notifyReceipt(env, order); } catch { await env.DB.prepare("UPDATE telegram_orders SET error='Admin notification pending. Make sure the admin has started this bot.' WHERE id=? AND status='awaiting_approval'").bind(order.id).run(); }
}
async function notifyReceipt(env: Env, order: Order) {
  const { config, secrets } = await load(env), receipt = await decrypt<Receipt>(order.receipt, env.ENCRYPTION_KEY), fa = config.language === 'fa';
  if (order.status !== 'awaiting_approval') return;
  const notified = new Set<string>(JSON.parse(order.notified_admins));
  const now = Date.now();
  const claimed = await env.DB.prepare("UPDATE telegram_orders SET last_attempt_at=?,lease_until=? WHERE id=? AND receipt_version=? AND status='awaiting_approval' AND receipt_notified=0 AND lease_until<? RETURNING id").bind(now, now + 120000, order.id, order.receipt_version, now).first();
  if (!claimed) return;
  for (const adminId of config.transfer.adminIds) {
    if (notified.has(adminId)) continue;
    try { await telegramCall(secrets.token, receipt.document ? 'sendDocument' : 'sendPhoto', {
    chat_id: Number(adminId), [receipt.document ? 'document' : 'photo']: receipt.fileId, protect_content: true,
    caption: `${fa ? 'بررسی کارت به کارت' : 'Review card transfer'}\n${order.product_name} · ${order.id.slice(0, 8)}\n${storeAmount(order.amount, order.currency, config.language)}\nTelegram ID: ${order.user_id}\n${fa ? 'قبل از تأیید، واریز را در حساب بانکی بررسی کنید؛ عکس رسید اثبات پرداخت نیست.' : 'Check the bank transaction before approving. A receipt image is not proof of funds.'}`,
    reply_markup: { inline_keyboard: [[{ text: fa ? 'تأیید و تحویل ✅' : 'Approve & deliver ✅', callback_data: `approve:${order.id}:${order.receipt_version}` }, { text: fa ? 'رد رسید ❌' : 'Reject receipt ❌', callback_data: `reject:${order.id}:${order.receipt_version}` }]] },
    });
      notified.add(adminId);
    } catch { /* Keep trying only the admins that could not receive this receipt. */ }
  }
  const done = config.transfer.adminIds.length > 0 && config.transfer.adminIds.every(id => notified.has(id));
  await env.DB.prepare("UPDATE telegram_orders SET receipt_notified=?,notified_admins=?,lease_until=0,error=? WHERE id=? AND receipt_version=? AND status='awaiting_approval'")
    .bind(Number(done), JSON.stringify([...notified]), done ? '' : 'Admin notification pending. Check admin IDs and make sure each admin started this bot.', order.id, order.receipt_version).run();
}
async function reviewTransfer(env: Env, id: string, approve: boolean, reviewer: string, version: number) {
  if (!Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9-]{36}$/.test(id)) throw new HttpError(400, 'Invalid order.');
  const { config, secrets } = await load(env);
  const order = await env.DB.prepare("UPDATE telegram_orders SET status=?,lease_until=0,last_attempt_at=0,paid_at=?,reviewed_by=?,reviewed_at=?,error=? WHERE id=? AND payment_method='transfer' AND status='awaiting_approval' AND receipt!='' AND receipt_version=? RETURNING *").bind(approve ? 'paid' : 'awaiting_receipt', approve ? Date.now() : null, reviewer, Date.now(), approve ? '' : 'Receipt rejected. Waiting for a new receipt.', id, version).first<Order>();
  if (!order) return false; // A replayed or concurrent approval cannot provision twice.
  if (approve) await fulfillOrder(env, order.id);
  else await telegramCall(secrets.token, 'sendMessage', { chat_id: order.user_id, text: botText(config, 'rejected'), reply_markup: { inline_keyboard: [[{ text: botText(config, 'resubmit'), callback_data: `receipt:${order.id}` }]] } });
  return true;
}
async function processUpdate(env: Env, update: Update) {
  const { config, secrets } = await load(env), send = (chat: number, text: string, extra: JsonObject = {}) => telegramCall(secrets.token, 'sendMessage', { chat_id: chat, text, ...extra });
  const query = update.pre_checkout_query;
  if (query) {
    const order = await env.DB.prepare('SELECT * FROM telegram_orders WHERE id=?').bind(query.invoice_payload).first<Order>();
    const snapshot = order ? JSON.parse(order.snapshot) as Snapshot : null;
    const ok = Boolean(config.enabled && config.starsEnabled && order && snapshot && order.status === 'pending'
      && Date.now() - order.created_at < 3600000 && matchesPayment(order, query, query.from.id)
      && await invoiceCurrent(env, config, snapshot, order.amount));
    await telegramCall(secrets.token, 'answerPreCheckoutQuery', { pre_checkout_query_id: query.id, ok, ...(!ok ? { error_message: botText(config, 'expiredInvoice') } : {}) }); return;
  }
  const message = update.message, callback = update.callback_query;
  const chat = message?.chat ?? callback?.message?.chat, userId = message?.from?.id ?? callback?.from.id;
  if (!chat || chat.type !== 'private' || !Number.isSafeInteger(userId) || chat.id !== userId) return;
  const payment = message?.successful_payment;
  if (payment) {
    const order = await env.DB.prepare('SELECT * FROM telegram_orders WHERE id=?').bind(payment.invoice_payload).first<Order>();
    // An invoice can expire locally while a successful_payment update waits in the
    // durable queue. Honour settled payments without reopening checkout.
    const payable = order?.status === 'expired' ? { ...order, status: 'pending' } : order;
    if (!order || !payable || !matchesPayment(payable, payment, userId!) || typeof payment.telegram_payment_charge_id !== 'string' || !payment.telegram_payment_charge_id || payment.telegram_payment_charge_id.length > 256) throw new HttpError(400, 'Payment does not match its order.');
    if (order.charge_id && order.charge_id !== payment.telegram_payment_charge_id) throw new HttpError(409, 'This order already has another payment.');
    if (!order.charge_id) {
      const settled = await env.DB.prepare("UPDATE OR IGNORE telegram_orders SET status='paid',paid_at=?,charge_id=? WHERE id=? AND status IN ('pending','expired') AND charge_id IS NULL RETURNING id").bind(Date.now(), payment.telegram_payment_charge_id, order.id).first();
      if (!settled) return; // A simultaneous update or a charge already associated with another order.
    }
    // Persist payment before delivery; failures are recoverable through Orders and the scheduled queue.
    await fulfillOrder(env, order.id); return;
  }
  const data = callback?.data ?? message?.text?.split(' ')[0] ?? '/start';
  if (callback) {
    try { await telegramCall(secrets.token, 'answerCallbackQuery', { callback_query_id: callback.id }); }
    catch { /* A callback spinner may have expired. The signed action still needs handling. */ }
  }
  if (data === '/id') { await send(chat.id, `${botText(config, 'idLabel')}: ${userId}`); return; }
  if (data.startsWith('approve:') || data.startsWith('reject:')) {
    if (!config.transfer.adminIds.includes(String(userId))) { await send(chat.id, config.language === 'fa' ? 'فقط مدیر مجاز می‌تواند پرداخت را بررسی کند.' : 'Only an authorized admin can review payments.'); return; }
    const [, orderId, version] = data.split(':'), approved = data.startsWith('approve:');
    const reviewed = await reviewTransfer(env, orderId, approved, String(userId), Number(version));
    await send(chat.id, reviewed ? config.language === 'fa' ? approved ? 'پرداخت تأیید شد ✅ وضعیت تحویل در بخش سفارش‌های پنل قابل مشاهده است.' : 'رسید رد شد و مشتری می‌تواند رسید درست را ارسال کند.' : approved ? 'Payment approved. Check delivery status in panel Orders.' : 'Receipt rejected. The buyer can submit a corrected receipt.' : config.language === 'fa' ? 'این رسید قبلاً بررسی یا جایگزین شده است.' : 'This receipt has already been reviewed or replaced.'); return;
  }
  if (message?.photo || message?.document) { await acceptReceipt(env, userId!, message, config, secrets.token); return; }
  if (data.startsWith('receipt:')) {
    const order = await env.DB.prepare("SELECT * FROM telegram_orders WHERE id=? AND user_id=? AND payment_method='transfer' AND status='awaiting_receipt'").bind(data.slice(8), userId).first<Order>();
    if (!order || Date.now() - (order.reviewed_at || order.created_at) > 86400000) { await send(chat.id, botText(config, 'noReceipt')); return; }
    await env.DB.prepare('INSERT INTO telegram_receipt_sessions(user_id,order_id,expires_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET order_id=excluded.order_id,expires_at=excluded.expires_at').bind(userId, order.id, Date.now() + 3600000).run();
    await send(chat.id, `${botText(config, 'receiptPrompt')}\n${order.id.slice(0, 8)}`); return;
  }
  if (['support', '/support', '/paysupport'].includes(data)) { await send(chat.id, config.support || botText(config, 'noSupport')); return; }
  if (['terms', '/terms'].includes(data)) { await send(chat.id, config.terms || botText(config, 'noTerms')); return; }
  if (data.startsWith('retrieve:')) {
    const found = await env.DB.prepare("SELECT * FROM telegram_orders WHERE user_id=? AND id=? AND status='delivered'").bind(userId, data.slice(9)).first<Order>();
    if (found) await sendDelivery(env, found, secrets.token);
    else await send(chat.id, botText(config, 'noPurchases'));
    return;
  }
  if (['configs', '/myconfigs'].includes(data) || /^configs:\d{1,6}$/.test(data)) {
    const offset = Number(data.split(':')[1] || 0);
    const rows = (await env.DB.prepare("SELECT * FROM telegram_orders WHERE user_id=? AND status IN ('paid','processing','delivery_failed','delivered','awaiting_receipt','awaiting_approval') ORDER BY created_at DESC,id DESC LIMIT 11 OFFSET ?").bind(userId, offset).all<Order>()).results;
    if (rows.length > 1 || offset > 0) {
      const fa = config.language === 'fa';
      const buttons = rows.slice(0, 10).map(row => {
        const status = row.status === 'delivered' ? 'QR' : row.status === 'awaiting_receipt' ? botText(config, 'sendReceipt') : row.status === 'awaiting_approval' ? botText(config, 'reviewing') : botText(config, 'pendingDelivery');
        const action = row.status === 'delivered' ? 'retrieve:' : row.status === 'awaiting_receipt' ? 'receipt:' : 'status:';
        return [{ text: `${row.product_name} · ${row.id.slice(0, 8)} · ${status.slice(0, 40)}`, callback_data: action + row.id }];
      });
      if (rows.length > 10) buttons.push([{ text: fa ? 'سفارش‌های قبلی' : 'Older orders', callback_data: 'configs:' + (offset + 10) }]);
      if (offset > 0) buttons.push([{ text: fa ? 'سفارش‌های جدیدتر' : 'Newer orders', callback_data: 'configs:' + Math.max(0, offset - 10) }]);
      await send(chat.id, config.configsLabel, { reply_markup: { inline_keyboard: buttons } }); return;
    }
    if (!rows.length) await send(chat.id, botText(config, 'noPurchases'));
    for (const row of rows) {
      if (row.status === 'delivered') await sendDelivery(env, row, secrets.token);
      else if (['awaiting_receipt', 'awaiting_approval'].includes(row.status)) await send(chat.id, `${row.product_name} · ${row.id.slice(0, 8)}\n${storeAmount(row.amount, row.currency, config.language)}\n${row.status === 'awaiting_approval' ? botText(config, 'reviewing') : botText(config, 'waitingReceipt')}`, { ...(row.status === 'awaiting_receipt' ? { reply_markup: { inline_keyboard: [[{ text: botText(config, 'sendReceipt'), callback_data: `receipt:${row.id}` }]] } } : {}) });
      else await send(chat.id, `${row.product_name}\n${botText(config, 'pendingDelivery')}\n${config.support}`);
    } return;
  }
  if (data.startsWith('status:')) {
    const order = await env.DB.prepare('SELECT * FROM telegram_orders WHERE user_id=? AND id=?').bind(userId, data.slice(7)).first<Order>();
    if (order?.status === 'delivered') await sendDelivery(env, order, secrets.token);
    else if (order) await send(chat.id, `${order.product_name} · ${order.id.slice(0, 8)}\n${storeAmount(order.amount, order.currency, config.language)}\n${order.status === 'awaiting_approval' ? botText(config, 'reviewing') : order.paid_at ? botText(config, 'pendingDelivery') : botText(config, 'waitingReceipt')}\n${config.support}`);
    return;
  }
  if (!config.enabled) { await send(chat.id, botText(config, 'paused')); return; }
  if (data === 'plans') {
    if (!config.starsEnabled && !config.transfer.enabled) { await send(chat.id, botText(config, 'unavailable')); return; }
    const products = config.products.filter(p => p.enabled); await send(chat.id, botText(config, 'choose'), { reply_markup: { inline_keyboard: chunks(products.map(p => ({ text: `${p.name} · ${productPrices(p, config)}`, callback_data: `product:${p.id}` })), config.buttonColumns) } }); return;
  }
  if (data.startsWith('product:')) {
    const p = config.products.find(p => p.id === data.slice(8) && p.enabled); if (!p) { await send(chat.id, botText(config, 'planGone')); return; }
    let details: string;
    try { details = bundleDetails(await offerServices(env, p, false), config.language); }
    catch { await send(chat.id, botText(config, 'planGone')); return; }
    const summary = [p.name, p.description, details, productPrices(p, config)].join('\n');
    if (summary.length + config.terms.length + 2 > 4096) await send(chat.id, summary);
    await send(chat.id, summary.length + config.terms.length + 2 > 4096 ? config.terms : summary + '\n\n' + config.terms, { reply_markup: { inline_keyboard: [...(config.starsEnabled ? [[{ text: botText(config, 'pay'), callback_data: `buy:${p.id}` }]] : []), ...(config.transfer.enabled ? [[{ text: `${botText(config, 'transferLabel')} · ${storeAmount(p.transferPrice!, config.transfer.currency, config.language)}`, callback_data: `transfer:${p.id}` }]] : []), [{ text: botText(config, 'back'), callback_data: 'plans' }]] } }); return;
  }
  if (data.startsWith('buy:') || data.startsWith('transfer:')) {
    const manual = data.startsWith('transfer:'); if (!manual && !config.starsEnabled) { await send(chat.id, botText(config, 'starsOff')); return; } if (manual && !config.transfer.enabled) { await send(chat.id, botText(config, 'transferOff')); return; }
    const p = config.products.find(p => p.id === data.slice(manual ? 9 : 4) && p.enabled); if (!p) { await send(chat.id, botText(config, 'planGone')); return; }
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM telegram_orders WHERE user_id=? AND status IN ('pending','awaiting_receipt','awaiting_approval') AND created_at>?").bind(userId, Date.now() - 3600000).first<{ n: number }>();
    if ((pending?.n || 0) >= 3) { await send(chat.id, botText(config, 'invoiceLimit')); return; }
    let services;
    try { services = await offerServices(env, p, true); }
    catch { await send(chat.id, botText(config, 'unavailable')); return; }
    const id = crypto.randomUUID();
    const snapshot: Snapshot = { terms: config.terms, product: p, service: services[0], serverId: p.serverId,
      additionalServices: services.slice(1), ...(manual ? { transfer: config.transfer } : {}) };
    await env.DB.prepare('INSERT OR IGNORE INTO telegram_orders(id,update_key,user_id,product_name,amount,created_at,email,snapshot,status,currency,payment_method) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(id, update.update_id, userId, p.name, manual ? p.transferPrice! : p.price, Date.now(), `store-${id}`, JSON.stringify(snapshot), manual ? 'awaiting_receipt' : 'pending', manual ? config.transfer.currency : 'XTR', manual ? 'transfer' : 'stars').run();
    const order = await env.DB.prepare('SELECT * FROM telegram_orders WHERE update_key=?').bind(update.update_id).first<Order>();
    if (!order || order.user_id !== userId || order.status !== (manual ? 'awaiting_receipt' : 'pending')) return;
    if (manual) {
      const transfer = (JSON.parse(order.snapshot) as Snapshot).transfer!;
      const card = transfer.cardNumber.match(/.{1,4}/g)!.join(' ');
      await send(chat.id, `${p.name} · ${order.id.slice(0, 8)}\n${botText(config, 'amount')}: ${storeAmount(order.amount, order.currency, config.language)}\n${botText(config, 'card')}: \u2066${card}\u2069\n${transfer.cardHolder} · ${transfer.bankName}\n\n${transfer.instructions}\n${botText(config, 'consent')}`, { reply_markup: { inline_keyboard: [[{ text: botText(config, 'sendReceipt'), callback_data: `receipt:${order.id}` }]] } }); return;
    }
    await telegramCall(secrets.token, 'sendInvoice', { chat_id: chat.id, title: order.product_name, description: (JSON.parse(order.snapshot) as Snapshot).product.description, payload: order.id, provider_token: '', currency: 'XTR', prices: [{ label: order.product_name, amount: order.amount }], start_parameter: `order_${order.id.replaceAll('-', '')}` }); return;
  }
  await send(chat.id, config.welcome, { reply_markup: keyboard(config) });
}
export async function fulfillOrder(env: Env, id: string) {
  const now = Date.now();
  const order = await env.DB.prepare("UPDATE telegram_orders SET status='processing',lease_until=?,last_attempt_at=?,error='' WHERE id=? AND status IN ('paid','delivery_failed','processing') AND lease_until<? RETURNING *").bind(now + 300000, now, id, now).first<Order>();
  if (!order) return;
  try {
    const { config, secrets, row } = await load(env);
    const deliveries = await prepareDelivery(env, order, config, row.webhook);
    await sendDelivery(env, order, secrets.token, deliveries);
    await env.DB.prepare("UPDATE telegram_orders SET status='delivered',lease_until=0,error='' WHERE id=? AND status='processing' AND lease_until=?").bind(id, order.lease_until).run();
  } catch (e) {
    await env.DB.prepare("UPDATE telegram_orders SET status='delivery_failed',lease_until=0,error=? WHERE id=? AND status='processing' AND lease_until=?").bind(e instanceof HttpError ? e.message : 'Delivery failed. Check the server and retry.', id, order.lease_until).run();
  }
}
async function consumeUpdate(env: Env, id: number) {
  const row = await env.DB.prepare("UPDATE telegram_updates SET status='processing',lease_until=?,last_attempt_at=? WHERE id=? AND status!='done' AND lease_until<? RETURNING payload,created_at").bind(Date.now() + 120000, Date.now(), id, Date.now()).first<{ payload: string; created_at: number }>();
  if (!row) return;
  try {
    const update = await decrypt<Update>(row.payload, env.ENCRYPTION_KEY);
    // Old chat actions and expired pre-checkout questions must not resurrect new invoices.
    if (update.message?.successful_payment || !update.pre_checkout_query && Date.now() - row.created_at < 3600000 || update.pre_checkout_query && Date.now() - row.created_at < 9000) await processUpdate(env, update);
    await env.DB.prepare("UPDATE telegram_updates SET status='done',lease_until=0 WHERE id=?").bind(id).run();
  } catch (e) {
    if (e instanceof HttpError && [400, 403, 404, 409].includes(e.status)) { await env.DB.prepare("UPDATE telegram_updates SET status='done',lease_until=0 WHERE id=?").bind(id).run(); return; }
    await env.DB.prepare("UPDATE telegram_updates SET status='pending',lease_until=0 WHERE id=?").bind(id).run(); throw e;
  }
}
export async function telegramWebhook(request: Request, env: Env, ctx: ExecutionContext) {
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const { secrets, row } = await load(env);
  if (!row.connected || !await equalSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', secrets.hook)) throw new HttpError(403, 'Invalid webhook signature.');
  const update = await readJson<Update>(request);
  if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new HttpError(400, 'Invalid Telegram update.');
  await env.DB.prepare('INSERT OR IGNORE INTO telegram_updates(id,payload,created_at) VALUES(?,?,?)').bind(update.update_id, await encrypt(update, env.ENCRYPTION_KEY), Date.now()).run();
  if (update.pre_checkout_query) await consumeUpdate(env, update.update_id);
  else ctx.waitUntil(consumeUpdate(env, update.update_id).catch(() => { /* The scheduled queue retries durable updates. */ }));
  return output({ ok: true });
}
export async function retryStoreQueue(env: Env) {
  const row = await saved(env); if (!row?.connected) return;
  const updates = (await env.DB.prepare("SELECT id FROM telegram_updates WHERE status!='done' AND lease_until<? ORDER BY last_attempt_at,created_at LIMIT 3").bind(Date.now()).all<{ id: number }>()).results;
  for (const update of updates) { try { await consumeUpdate(env, update.id); } catch { /* Leave queued for the next scheduled run. */ } }
  const receipts = (await env.DB.prepare("SELECT * FROM telegram_orders WHERE status='awaiting_approval' AND receipt_notified=0 AND lease_until<? ORDER BY last_attempt_at,created_at LIMIT 2").bind(Date.now()).all<Order>()).results;
  for (const receipt of receipts) { try { await notifyReceipt(env, receipt); } catch { /* Retry notifications on the next scheduled run. */ } }
  const orders = (await env.DB.prepare("SELECT id FROM telegram_orders WHERE status IN ('paid','delivery_failed','processing') AND lease_until<? ORDER BY last_attempt_at,created_at LIMIT 2").bind(Date.now()).all<{ id: string }>()).results;
  for (const order of orders) await fulfillOrder(env, order.id);
  await env.DB.prepare('DELETE FROM telegram_receipt_sessions WHERE expires_at<?').bind(Date.now()).run();
  await env.DB.batch([env.DB.prepare("DELETE FROM telegram_updates WHERE status='done' AND created_at<?").bind(Date.now() - 7 * 86400000), env.DB.prepare("UPDATE telegram_orders SET status='expired' WHERE status IN ('pending','awaiting_receipt') AND COALESCE(reviewed_at,created_at)<?").bind(Date.now() - 86400000)]);
}
