import { masterDNSBackend } from '../shared/masterdns';
import { bundleService, bundleTargets, type StoreConfig, type StoreProduct, type StoreTarget } from '../shared/store';
import { newPolicy, type ServerPolicy, type ServicePlan } from '../shared/policy';
import { parseObject, type Inbound, type ServerCapabilities } from '../shared/types';
import type { StoredServer } from './remote';
import { provisioningRequest } from './control';
import { HttpError } from './security';

export interface Snapshot {
  terms?: string;
  product: StoreProduct;
  service: ServicePlan;
  serverId: string;
  additionalServices?: ServicePlan[];
  transfer?: StoreConfig['transfer'];
}

export function purchasedServices(snapshot: Snapshot) {
  return [snapshot.service, ...snapshot.additionalServices ?? []];
}

export async function policyFor(env: Env, serverId: string): Promise<ServerPolicy> { const row = await env.DB.prepare('SELECT data,revision FROM server_policy WHERE server_id=?').bind(serverId).first<{ data: string; revision: number }>(); return row ? { ...JSON.parse(row.data), revision: row.revision } : newPolicy(); }

async function inventory(env: Env, serverId: string, remote: boolean) {
  const server = await env.DB.prepare(`SELECT s.* FROM servers s LEFT JOIN managed_state m ON s.id=m.server_id
    LEFT JOIN servers parent ON parent.id=s.parent_id
    WHERE s.id=? AND s.is_candidate=0 AND COALESCE(m.bound,1)=1
      AND NOT EXISTS(SELECT 1 FROM standby_copies WHERE target_id=s.id AND enabled=1)
      AND (s.parent_id IS NULL OR (parent.enabled=1 AND parent.is_candidate=0))`).bind(serverId).first<StoredServer>();
  if (!server?.enabled || server.version !== 'v3') throw new HttpError(409, 'This product needs an enabled 3X-UI 3.x or full-access server.');
  const policy = await policyFor(env, server.id);
  if (!remote) return { server, policy };
  const inbounds = await provisioningRequest(server, env, { path: '/panel/api/inbounds/list', method: 'GET' }) as Inbound[];
  if (!Array.isArray(inbounds)) throw new HttpError(502, 'The server inbound list is unavailable.');
  const capabilities = server.kind === 'server' ? await provisioningRequest(server, env, { path: '/benx/v1/capabilities', method: 'GET' }) as ServerCapabilities : undefined;
  return { server, policy, inbounds, capabilities };
}

// The same server can occur in many products. Share its read-only inventory for one check only.
export function offerChecker(env: Env, remote = true) {
  const cache = new Map<string, ReturnType<typeof inventory>>();
  return async (group: StoreTarget, existingEmail?: string) => {
    if (!cache.has(group.serverId)) cache.set(group.serverId, inventory(env, group.serverId, remote));
    const { server, policy, inbounds, capabilities } = await cache.get(group.serverId)!;
    const plan = policy.services.find(s => s.id === group.serviceId && s.enabled);
    if (Object.keys(policy.clients).length >= 10000 && !(existingEmail && policy.clients[existingEmail])) throw new HttpError(409, 'This server has reached its client policy limit. Choose another server.');
    if (!plan || !plan.inbounds.length || !plan.formats.some(f => policy.subscriptions[f]?.enabled !== false)) throw new HttpError(409, 'Choose an enabled service with inbounds and subscription formats.');
    let service: ServicePlan;
    try { service = bundleService(plan, group); } catch (e) { throw new HttpError(409, (e as Error).message); }
    if (server.kind !== 'server' && service.inbounds.some(i => i.multiplier !== 1)) throw new HttpError(409, 'Weighted store plans require a full-access server; a panel connection counts actual traffic.');
    let passwordLength = 32;
    if (inbounds) {
      const included = service.inbounds.map(i => inbounds.find(n => n.id === i.inboundId));
      for (const inbound of included) {
        if (!inbound?.enable || inbound.excludeFromSub || inbound.expiryTime > 0 && inbound.expiryTime <= Date.now()) throw new HttpError(409, 'Choose active service inbounds visible in subscriptions.');
        if (inbound.protocol === 'masterdnsvpn' && server.kind === 'server') {
          let backend;
          try { backend = masterDNSBackend(inbound, inbounds); } catch (error) { throw new HttpError(409, (error as Error).message); }
          if (!backend && (service.rules.quotaGB || service.rules.expiryDays)) throw new HttpError(409, 'Standalone MasterDNS is unmetered and uses a shared key. Pair a private VLESS backend to sell a capped or expiring plan.');
          if (!backend && included.length === 1 && (!service.formats.includes('v2box') || policy.subscriptions.v2box?.enabled === false)) throw new HttpError(409, 'Enable V2Box for a standalone MasterDNS product.');
        } else if (!['vless', 'vmess', 'trojan', 'shadowsocks'].includes(inbound.protocol)) throw new HttpError(409, 'This inbound does not support automatic store delivery.');
      }
      const ssLengths = new Set(included.filter(i => i?.protocol === 'shadowsocks').map(i => String(parseObject(i!.settings).method || '')).filter(m => m.startsWith('2022-')).map(m => m === '2022-blake3-aes-128-gcm' ? 16 : 32));
      if (ssLengths.size > 1) throw new HttpError(409, 'This service mixes incompatible Shadowsocks 2022 client key sizes. Use separate services.');
      if (ssLengths.size) passwordLength = [...ssLengths][0];
      if (server.kind === 'server') {
        if (included.some(i => i!.protocol !== 'masterdnsvpn' && !parseObject(i!.settings).publicHost)) throw new HttpError(409, 'Set a public proxy host on every service inbound.');
        if (!capabilities?.features.includes('weighted-accounting') || service.rules.ipLimit || service.rules.hwidLimit) throw new HttpError(409, 'Update the accounting agent and remove unsupported IP/HWID limits before selling this service.');
      }
    }
    return { server, policy, service, passwordLength };
  };
}

export async function checkCatalog(env: Env, config: StoreConfig, remote: boolean) {
  const check = offerChecker(env, remote);
  for (const product of config.products.filter(p => p.enabled)) {
    for (const group of bundleTargets(product)) await check(group);
  }
}

export async function offerServices(env: Env, product: StoreProduct, remote: boolean) {
  const check = offerChecker(env, remote);
  return Promise.all(bundleTargets(product).map(async group => (await check(group)).service));
}

export async function invoiceCurrent(env: Env, config: StoreConfig, snapshot: Snapshot, amount: number) {
  const product = config.products.find(p => p.id === snapshot.product.id && p.enabled && p.price === amount);
  if (!product || snapshot.terms !== undefined && snapshot.terms !== config.terms) return false;
  const previous = bundleTargets(snapshot.product), groups = bundleTargets(product);
  if (groups.length !== previous.length || groups.some((group, i) => previous[i].serverId !== group.serverId)) return false;
  try {
    const current = await offerServices(env, product, false);
    return JSON.stringify(current) === JSON.stringify(purchasedServices(snapshot));
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return false;
    throw error;
  }
}
