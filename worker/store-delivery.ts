import { botText, bundleDetails, bundleTargets, type StoreConfig } from '../shared/store';
import { formatNames, serviceClientFields, type ServicePlan } from '../shared/policy';
import { parseObject, type Client } from '../shared/types';
import type { StoredServer } from './remote';
import { provisioningRequest, managedRow, reconcileServer } from './control';
import { decrypt, encrypt, HttpError } from './security';
import { issueStoreSubscription, storeFormats } from './subscriptions';
import { policyRoute } from './policy';
import { offerChecker, policyFor, purchasedServices, type Snapshot } from './store-offers';
import { telegramCall } from './telegram-api';
import { subscriptionPng } from './subscription-qr';

export interface Order { id: string; update_key: number; user_id: number; product_name: string; amount: number; status: string; created_at: number; paid_at: number; email: string; snapshot: string; provision: string; delivery: string; charge_id: string; lease_until: number; currency: string; payment_method: string; receipt: string; receipt_notified: number; receipt_version: number; reviewed_at: number | null; notified_admins: string; sent_parts: number }
interface Delivery { text: string; url: string; caption: string }

async function savedClients(env: Env, order: Order): Promise<Client[]> {
  if (!order.provision) return [];
  const saved = await decrypt<Client | Client[]>(order.provision, env.ENCRYPTION_KEY);
  return Array.isArray(saved) ? saved : [saved];
}

async function savedDeliveries(env: Env, order: Order): Promise<Delivery[]> {
  if (!order.delivery) return [];
  const saved = await decrypt<Delivery[] | string>(order.delivery, env.ENCRYPTION_KEY);
  if (typeof saved !== 'string') return saved;
  // Older encrypted deliveries stored only text. Recover the first app URL after
  // the generated customer page, never an arbitrary URL in the seller's copy.
  const page = saved.match(/https:\/\/[^\s/]+\/sub\/[a-f0-9]{64}\/page\s*$/m);
  const base = page?.[0].trim().slice(0, -4);
  const url = base && saved.split('\n').find(line => line.startsWith(base) && Object.hasOwn(formatNames, line.slice(base.length)));
  return [{ text: saved, url: url || '', caption: order.product_name }];
}

async function checkpoint(env: Env, order: Order, field: 'provision' | 'delivery' | 'sent_parts', value: string | number) {
  const result = await env.DB.prepare(`UPDATE telegram_orders SET ${field}=? WHERE id=? AND status='processing' AND lease_until=?`).bind(value, order.id, order.lease_until).run();
  if (!result.meta.changes) throw new HttpError(409, 'Another worker is handling this order.');
}

async function findClient(env: Env, server: StoredServer, client: Client) {
  const directory = await provisioningRequest(server, env, { path: '/panel/api/clients/list', method: 'GET' });
  if (!Array.isArray(directory)) throw new HttpError(502, 'The server client directory is unavailable.');
  const existing = directory.map(d => parseObject(parseObject(d).client || d)).find(c => c.email === client.email);
  if (existing && ((existing.uuid || existing.id) !== client.id || existing.subId !== client.subId)) throw new HttpError(409, 'Client identity conflict. Review this order before retrying.');
  return existing;
}

async function syncRules(env: Env, server: StoredServer, client: Client, service: ServicePlan) {
  for (let attempt = 0; ; attempt++) {
    const policy = await policyFor(env, server.id);
    try {
      const rule = { serviceId: service.id, multiplier: 1, overrides: Object.fromEntries(service.inbounds.map(i => [i.inboundId, i.multiplier])) };
      const managed = await managedRow(env, server.id);
      if (!managed || JSON.stringify(policy.clients[client.email]) !== JSON.stringify(rule)) {
        const result = await policyRoute(new Request('https://benx.local/policy', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...policy, clients: { ...policy.clients, [client.email]: rule } }) }), env, server);
        const value = await result.json() as { syncError: string };
        if (value.syncError && !managed) throw new HttpError(502, 'Server has not confirmed the service rules.');
      }
      if (managed) {
        await reconcileServer(env, server, undefined, true);
        const applied = await managedRow(env, server.id);
        if (applied?.phase !== 'synced' || applied.applied_revision !== applied.revision) throw new HttpError(502, 'Saved service rules are waiting for server confirmation. Delivery will retry.');
      }
      return;
    } catch (e) { if (!(e instanceof HttpError) || e.status !== 409 || attempt === 2) throw e; }
  }
}

function newClient(order: Order, service: ServicePlan, passwordLength: number): Client {
  const id = crypto.randomUUID();
  return {
    email: order.email, id, uuid: id, password: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(passwordLength)))),
    enable: false, expiryTime: 0, tgId: order.user_id, subId: crypto.randomUUID().replaceAll('-', ''),
    flow: '', security: 'auto', ...serviceClientFields(service, true),
  };
}

async function provision(env: Env, server: StoredServer, service: ServicePlan, client: Client) {
  if (!await findClient(env, server, client)) {
    await provisioningRequest(server, env, { path: '/panel/api/clients/add', method: 'POST', body: { client, inboundIds: service.inbounds.map(i => i.inboundId) } });
  }
  await syncRules(env, server, client, service);
  const path = `/panel/api/clients/update/${encodeURIComponent(client.email)}`;
  await provisioningRequest(server, env, { path, method: 'POST', body: { ...client, enable: true } });
  const policy = await policyFor(env, server.id);
  const formats = await storeFormats(env, server, client.email, client.subId!, policy, service);
  if (!formats.length) {
    await provisioningRequest(server, env, { path, method: 'POST', body: { ...client, enable: false } });
    throw new HttpError(409, 'No subscription format can render this service.');
  }
  const token = await issueStoreSubscription(env, server, client.email, client.subId!);
  return { formats, token, origin: policy.subscriptionOrigin };
}

export async function prepareDelivery(env: Env, order: Order, config: StoreConfig, webhook: string) {
  const snapshot = JSON.parse(order.snapshot) as Snapshot;
  const groups = bundleTargets(snapshot.product), services = purchasedServices(snapshot);
  const deliveries = await savedDeliveries(env, order);
  if (deliveries.length === groups.length) return deliveries;
  const clients = await savedClients(env, order);
  const check = offerChecker(env);
  for (let i = deliveries.length; i < groups.length; i++) {
    const { server, service, passwordLength } = await check(groups[i], order.email);
    if (JSON.stringify(service) !== JSON.stringify(services[i])) throw new HttpError(409, 'The purchased service changed. Restore its rules or refund this undelivered order.');
    if (!clients[i]) {
      clients.push(newClient(order, service, passwordLength));
      // Persist the credentials before touching a server, including on an ambiguous timeout.
      await checkpoint(env, order, 'provision', await encrypt(groups.length === 1 ? clients[0] : clients, env.ENCRYPTION_KEY));
    }
    const { formats, token, origin } = await provision(env, server, service, clients[i]);
    const base = `${origin || new URL(webhook).origin}/sub/${token}/`;
    const links = [botText(config, 'page') + ':\n' + base + 'page', ...formats.map(f => formatNames[f] + ':\n' + base + f)];
    const label = order.product_name + (groups.length > 1 ? ` · ${i + 1}/${groups.length}` : '');
    const text = [i === 0 && config.thankYou, label + '\n' + bundleDetails([service], config.language), ...links].filter(Boolean).join('\n\n');
    const caption = `${label} · ${service.name}\n${config.language === 'fa' ? 'کد QR اشتراک' : 'Subscription QR'} · ${formatNames[formats[0]]}`;
    deliveries.push({ text, caption, url: base + formats[0] });
    await checkpoint(env, order, 'delivery', await encrypt(deliveries, env.ENCRYPTION_KEY));
  }
  return deliveries;
}

export async function sendDelivery(env: Env, order: Order, bot: string, initial?: Delivery[]) {
  const deliveries = initial ?? await savedDeliveries(env, order);
  // Only release a complete bundle. Resume a failed QR upload independently of its text.
  if (!initial && order.status !== 'delivered') throw new HttpError(409, 'Delivery is pending.');
  for (let i = initial ? order.sent_parts : 0; i < deliveries.length * 2; i++) {
    const part = deliveries[Math.floor(i / 2)];
    if (i % 2 === 0) {
      await telegramCall(bot, 'sendMessage', { chat_id: order.user_id, text: part.text, protect_content: true, link_preview_options: { is_disabled: true } });
    } else if (part.url) {
      const photo = new FormData();
      photo.set('chat_id', String(order.user_id));
      photo.set('protect_content', 'true');
      photo.set('caption', part.caption);
      photo.set('photo', await subscriptionPng(part.url), 'subscription.png');
      await telegramCall(bot, 'sendPhoto', photo);
    }
    if (initial) await checkpoint(env, order, 'sent_parts', i + 1);
  }
}

export async function revokeDelivery(env: Env, order: Order) {
  if (!order.provision) return;
  const groups = bundleTargets((JSON.parse(order.snapshot) as Snapshot).product);
  const clients = await savedClients(env, order);
  for (const [i, client] of clients.entries()) {
    const server = await env.DB.prepare('SELECT * FROM servers WHERE id=?').bind(groups[i].serverId).first<StoredServer>();
    if (!server) throw new HttpError(409, 'Reconnect the server to disable generated access before refunding.');
    if (await findClient(env, server, client)) {
      await provisioningRequest(server, env, { path: `/panel/api/clients/update/${encodeURIComponent(client.email)}`, method: 'POST', body: { ...client, enable: false } });
    }
    await env.DB.prepare('DELETE FROM subscriptions WHERE server_id=? AND email=?').bind(server.id, client.email).run();
  }
}
