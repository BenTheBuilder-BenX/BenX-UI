import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { generatedSecrets } from './deploy.mjs';

// Exercise the built Worker and real D1 SQL with all outbound traffic intercepted.
export async function testStoreRuntime(withBrowser) {
  const keys = generatedSecrets(), clients = new Map(), calls = [];
  const origin = 'https://panel.example.com';
  const outboundService = async request => {
    const url = new URL(request.url), path = url.pathname;
    if (url.hostname === 'cloudflare-dns.com') return Response.json({ Answer: [{ type: 1, data: '1.1.1.1' }] });
    if (url.hostname === 'api.telegram.org') {
      if (path.startsWith('/file/')) return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'), { headers: { 'Content-Type': 'image/png' } });
      const method = path.split('/').at(-1);
      const data = request.headers.get('content-type').includes('multipart/form-data') ? Object.fromEntries(await request.formData()) : await request.json();
      calls.push({ method, data });
      const result = method === 'getMe' ? { id: 123456789, is_bot: true, username: 'test_bot' }
        : method === 'getFile' ? { file_path: 'photos/receipt.png' } : true;
      return Response.json({ ok: true, result });
    }
    const items = clients.get(url.hostname);
    if (!items) throw Error('Unexpected external request to ' + url.hostname);
    const email = decodeURIComponent(path.split('/').at(-1));
    const reply = obj => Response.json({ success: true, obj });
    if (path.endsWith('/inbounds/list')) return reply([1, 2].map(id => ({
      id, protocol: 'vless', port: 442 + id, enable: true, expiryTime: 0, remark: id === 1 ? 'Primary network' : 'Weekend network',
      settings: { clients: [...items.values()].filter(c => c.inboundIds.includes(id)) },
    })));
    if (path.endsWith('/clients/list')) return reply([...items.values()]);
    if (path.endsWith('/clients/add')) {
      const { client, inboundIds } = await request.json();
      assert.equal(client.enable, false); assert.ok(!items.has(client.email));
      items.set(client.email, { ...client, inboundIds }); return reply(true);
    }
    if (path.includes('/clients/update/')) {
      const input = await request.json();
      assert.ok(items.has(email)); items.set(email, { ...items.get(email), ...input }); return reply(true);
    }
    if (path.includes('/clients/get/')) return reply(items.get(email));
    if (path.includes('/clients/links/')) return reply([`vless://${items.get(email).id}@${url.hostname}:443?security=tls#Test`]);
    if (path.endsWith('/server/status')) return reply({ cpu: 0.1, mem: { current: 1, total: 4 } });
    if (path.endsWith('/onlines') || path.endsWith('/nodes/list')) return reply([]);
    throw new Error('Unexpected mock panel request ' + path);
  };
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: resolve('test-results/install-runtime/index.js'), compatibilityDate: '2026-10-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: randomUUID() }, bindings: { AUTO_MIGRATE: '1', ADMIN_USERNAME: 'admin', ...keys }, outboundService,
  }));
  let cookie = '', entry = '';
  async function send(path, method = 'GET', body, extra = {}) {
    const response = await mf.dispatchFetch(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'X-Benx-Workspace': entry, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, path + ' ' + response.status + (response.ok ? '' : ' ' + await response.text()));
    return response;
  }
  async function api(...args) { return (await send(...args)).json(); }
  const last = method => calls.findLast(r => r.method === method)?.data;
  const until = async check => {
    for (let i = 0; i < 80; i++) { if (await check()) return; await wait(100); }
    const orders = await api('/api/store/orders');
    throw Error(JSON.stringify({ pending: String(check), calls: calls.map(r => r.method), orders: orders.map(o => [o.status, o.error]) }));
  };
  try {
    const activated = await send('/api/setup/activate', 'POST', { token: keys.OWNER_SETUP_TOKEN });
    cookie = activated.headers.get('Set-Cookie').split(';')[0]; entry = (await activated.json()).entryPath;
    const groups = [];
    for (const [name, host] of [['Amsterdam', 'first.example.com'], ['Frankfurt', 'second.example.com']]) {
      clients.set(host, new Map());
      const { id } = await api('/api/servers', 'POST', { name, url: 'https://' + host + '/', version: 'v3', kind: 'panel', auth: 'token', token: 'test-connection' });
      const policy = await api('/api/servers/' + id + '/policy');
      const service = { name: name + ' Plus', description: 'Private bundle', enabled: true, id: 'plus', formats: ['v2ray','singbox','clash'],
        rules: { quotaGB: 50, expiryDays: 30, ipLimit: 2, hwidLimit: 0 }, inbounds: [{ inboundId: 1, multiplier: 1 }, { inboundId: 2, multiplier: 1 }] };
      await api('/api/servers/' + id + '/policy', 'PUT', { ...policy, services: [service] });
      groups.push({ serverId: id, serviceId: service.id, ...(groups.length ? { inboundIds: [2] } : {}) });
    }
    const config = (await api('/api/store')).config;
    config.support = '@test_support';
    config.transfer = { ...config.transfer, enabled: true, adminIds: ['789'], cardNumber: '1111222233334444', cardHolder: 'Example Seller' };
    config.products = [{ ...groups[0], additionalTargets: [groups[1]], id: 'both', name: 'Two locations', description: 'Two private subscriptions', price: 90, transferPrice: 200000, enabled: true }];
    await api('/api/store', 'PUT', { config, token: '123456789:' + 'z'.repeat(32) });
    await api('/api/store/start', 'POST');
    const hook = last('setWebhook').secret_token;
    let updateId = 0;
    const update = payload => api('/telegram/webhook', 'POST', { update_id: ++updateId, ...payload }, { 'X-Telegram-Bot-Api-Secret-Token': hook });
    const chat = { id: 123, type: 'private' }, from = { id: chat.id };
    const click = data => update({ callback_query: { id: randomUUID(), from, message: { chat }, data } });
    await click('buy:both'); await until(() => last('sendInvoice'));
    const invoice = last('sendInvoice');
    const payment = { invoice_payload: invoice.payload, total_amount: 90, currency: 'XTR' };
    await update({ pre_checkout_query: { id: randomUUID(), from, ...payment } });
    assert.equal(last('answerPreCheckoutQuery').ok, true);
    for (const items of clients.values()) assert.equal(items.size, 0);
    await update({ message: { chat, from, successful_payment: { ...payment, telegram_payment_charge_id: randomUUID() } } });
    await until(async () => (await api('/api/store/orders'))[0]?.status === 'delivered');
    const photos = calls.filter(r => r.method === 'sendPhoto');
    assert.equal(photos.length, 2);
    for (const { data } of photos) {
      assert.equal(data.chat_id, '123'); assert.equal(data.protect_content, 'true'); assert.equal(data.photo.type, 'image/png');
      assert.equal(Buffer.from(await data.photo.arrayBuffer()).subarray(0,8).toString('hex'), '89504e470d0a1a0a');
    }
    for (const { data } of calls.filter(r => r.method === 'sendMessage')) {
      const feed = data.text.match(/\/sub\/[a-f0-9]{64}\/v2ray/)[0];
      assert.ok(Buffer.from(await (await send(feed)).text(), 'base64').toString().startsWith('vless://'));
    }
    await click('transfer:both'); await until(() => last('sendMessage').reply_markup);
    const button = last('sendMessage').reply_markup.inline_keyboard[0][0];
    await click(button.callback_data);
    await until(() => last('sendMessage').text.includes('receipt photo'));
    await update({ message: { chat, from, photo: [{ file_id: 'photo-test', file_size: 68 }] } });
    await until(() => last('sendPhoto').chat_id === 789);
    const pending = (await api('/api/store/orders?review=1'))[0];
    assert.equal(pending.status, 'awaiting_approval'); assert.equal(pending.server_count, 2);
    for (const items of clients.values()) assert.equal(items.size, 1);
    const action = '/api/store/orders/' + pending.id;
    assert.equal((await send(action + '/receipt?v=1')).headers.get('Content-Type'), 'image/png');
    if (withBrowser) await withBrowser({ mf, origin, entry, cookie, api, calls });
    else await api(action + '/approve', 'POST', { receiptVersion: 1 });
    await until(async () => (await api('/api/store/orders')).find(o => o.id === pending.id)?.status === 'delivered');
    for (const [host,items] of clients) {
      assert.equal(items.size, 2);
      for (const c of items.values()) {
        assert.deepEqual(c.inboundIds, host === 'first.example.com' ? [1,2] : [2]);
        assert.equal(c.enable, true); assert.equal(c.tgId, 123);
      }
    }
    assert.equal(calls.filter(r => r.method === 'sendPhoto' && r.data.chat_id === '123').length, 4);
    console.log('Local workerd + D1 shop passed. Two servers, confirmed Stars, receipt, panel approval, four private PNGs, working app feeds. External requests intercepted.');
  } finally { await mf.dispose(); }
}
