import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Layers, Package, Plus, QrCode, Server as ServerIcon, Trash2 } from 'lucide-react';
import { bundleTargets, maxBundleServers, normalizeDigits, productPrices, type StoreConfig, type StoreProduct, type StoreTarget } from '../../shared/store';
import { enabledSubscriptionFormats, formatNames, validatePolicy, type ServerPolicy, type ServicePlan } from '../../shared/policy';
import type { Inbound, Server } from '../../shared/types';
import { usePanel } from '../context';
import { api, panelRequest } from '../lib/api';
import { t } from '../lib/i18n';
import { Badge, Button, Empty, Field, IconButton, Notice, Select, Switch } from './ui';
import { newService, ServiceEditor } from './ServiceEditor';

interface Inventory { policy: ServerPolicy; inbounds: Inbound[] }
type Catalog = Map<string, Promise<Inventory>>;
interface GroupProps {
  group: StoreTarget; index: number; servers: Server[]; groups: StoreTarget[];
  catalog: Catalog; onChange: (selection: StoreTarget) => void; onRemove: () => void;
  revision: number; onRefresh: () => void;
}

function BundleGroup({ group, index, groups, servers, catalog, onChange, onRemove, revision, onRefresh }: GroupProps) {
  const panel = usePanel();
  const server = servers.find(s => s.id === group.serverId);
  const [inventory, setInventory] = useState<Inventory>(), [error, setError] = useState('');
  const [editing, setEditing] = useState<ServicePlan>();
  const id = group.serverId;
  useEffect(() => {
    let alive = true;
    setError(''); setInventory(undefined);
    if (!server) return;
    if (!catalog.has(id)) {
      const load = panel.demo ? Promise.resolve({ policy: panel.policy, inbounds: panel.inbounds }) :
        Promise.all([api<ServerPolicy>(`/servers/${id}/policy`), panelRequest<Inbound[]>(id, { path: '/panel/api/inbounds/list', method: 'GET' })])
          .then(([policy, inbounds]) => ({ policy, inbounds }));
      catalog.set(id, load);
    }
    void catalog.get(id)!.then(result => { if (alive) setInventory(result); }).catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [catalog, id, revision, server, panel.demo, panel.inbounds, panel.policy]);
  const policy = inventory?.policy;
  const plans = policy?.services.filter(s => s.enabled) ?? [];
  const plan = plans.find(s => s.id === group.serviceId);
  const supported = inventory?.inbounds.filter(i => i.enable && !i.excludeFromSub && !(i.expiryTime > 0 && i.expiryTime <= Date.now()) &&
    (['vless', 'vmess', 'trojan', 'shadowsocks'].includes(i.protocol) || server?.kind === 'server' && i.protocol === 'masterdnsvpn')) ?? [];
  const available = new Map(supported.map(i => [i.id, i]));
  const ids = group.inboundIds ?? plan?.inbounds.map(i => i.inboundId) ?? [];
  const formats = policy && plan ? enabledSubscriptionFormats(policy, plan) : [];
  const unavailable = ids.some(id => !available.has(id) || !plan?.inbounds.some(i => i.inboundId === id));
  const save = async (service: ServicePlan) => {
    if (!inventory || !policy) return;
    const next = validatePolicy({ ...policy, services: [...policy.services, service] });
    let saved = { ...next, revision: next.revision + 1 };
    if (id === panel.server.id) await panel.savePolicy(next);
    else if (!panel.demo) {
      const result = await api<{ policy: ServerPolicy; syncError: string }>(`/servers/${id}/policy`, 'PUT', next);
      saved = result.policy;
      if (result.syncError) panel.toast(result.syncError);
    }
    catalog.set(id, Promise.resolve({ policy: saved, inbounds: inventory.inbounds }));
    onRefresh();
    onChange({ serverId: id, serviceId: service.id });
    setEditing(undefined);
  };
  return <section className="bundle-group">
    <div className="bundle-line">
      <strong><ServerIcon size={15}/>{t('Server {0}', index + 1)}</strong>
      {groups.length > 1 && <IconButton icon={Trash2} label={t('Remove server {0}', index + 1)} onClick={onRemove} />}
    </div>
    <div className="form-grid">
      <Field label="Server"><Select value={id} onChange={event => onChange({ serverId: event.target.value, serviceId: '' })}>
        {!server && <option value={id}>{t('Unavailable')}</option>}
        {servers.map(s => <option key={s.id} value={s.id} disabled={s.id !== id && groups.some(g => g.serverId === s.id)}>{s.name}</option>)}
      </Select></Field>
      <Field label="Service"><Select value={group.serviceId} disabled={!policy} onChange={e => onChange({ serverId: id, serviceId: e.target.value })}>
        <option value="">{t(policy ? 'Choose a service' : 'Loading services…')}</option>
        {!plan && group.serviceId && <option value={group.serviceId}>{t('Unavailable')}</option>}
        {plans.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </Select></Field>
    </div>
    {error && <Notice tone="error">{error} <button type="button" className="text-link" onClick={() => { catalog.delete(id); onRefresh(); }}>{t('Retry')}</button></Notice>}
    {policy && <div className="bundle-line">
      <div className="store-plan-summary">{plan && <>
        <Badge color="blue">{plan.rules.quotaGB ? plan.rules.quotaGB + ' GB' : t('Unlimited')}</Badge>
        <Badge>{plan.rules.expiryDays ? t('{0} days', plan.rules.expiryDays) : t('No expiry')}</Badge>
        {plan.rules.ipLimit > 0 && <Badge>{t('IP limit')} · {plan.rules.ipLimit}</Badge>}
        {plan.rules.hwidLimit > 0 && <Badge>{t('Device / HWID limit')} · {plan.rules.hwidLimit}</Badge>}
      </>}</div>
      <Button icon={Plus} disabled={!supported.length} onClick={() => setEditing({ ...newService(), formats: enabledSubscriptionFormats(policy) })}>Add service</Button>
    </div>}
    {!server && <Notice tone="warning">This product needs an enabled 3X-UI 3.x or full-access server.</Notice>}
    {inventory && !supported.length && <Notice tone="warning">Choose active service inbounds visible in subscriptions.</Notice>}
    {plan && <>
      <div className="bundle-line"><strong>{t('Inbounds')} · {ids.length}/{plan.inbounds.length}</strong>
        <label className="bundle-check"><input type="checkbox" checked={!group.inboundIds}
          onChange={e => onChange({ ...group, inboundIds: e.target.checked ? undefined : [...ids] })}/>{t('All inbounds')}</label>
      </div>
      <div className="bundle-inbounds">
        {plan.inbounds.map(({ inboundId, multiplier }) => {
          const inbound = available.get(inboundId);
          return <label key={inboundId} className={inbound ? '' : 'red-text'}>
            <input type="checkbox" checked={ids.includes(inboundId)} disabled={!inbound && !ids.includes(inboundId)}
              onChange={e => onChange({ ...group, inboundIds: e.target.checked ? [...ids, inboundId] : ids.filter(i => i !== inboundId) })} />
            <span>{inbound?.remark || t('Inbound {0}', inboundId)}<small dir="ltr">#{inboundId} · {inbound ? inbound.protocol.toUpperCase() + ' · ' + inbound.port : t('Unavailable')}</small></span>
            <Badge>{multiplier}×</Badge>
          </label>;
        })}
      </div>
      {(!ids.length || unavailable) && <Notice tone="warning">Choose active service inbounds visible in subscriptions.</Notice>}
      {formats.length ? <small className="bundle-formats"><QrCode size={16}/> {formats.map(f => formatNames[f]).join(' · ')}</small> : <Notice tone="warning">No subscription formats are enabled for this client’s service.</Notice>}
    </>}
    {editing && policy && server && <ServiceEditor key={editing.id} initial={editing} policy={policy} server={server} inbounds={supported} selling onSave={save} onClose={() => setEditing(undefined)} />}
  </section>;
}

export function StoreBundles({ draft, onChange }: { draft: StoreConfig; onChange: (products: StoreProduct[]) => void }) {
  const { servers, server, policy } = usePanel();
  const catalog = useRef<Catalog>(new Map());
  const [revision, setRevision] = useState(0);
  const eligible = servers.filter(s => s.version === 'v3' && s.enabled && s.bound !== 0);
  const preferred = eligible.find(s => s.id === server.id) ?? eligible[0];
  const add = () => {
    if (!preferred) return;
    const plan = preferred.id === server.id ? policy.services.find(s => s.enabled) : undefined;
    onChange([{ id: crypto.randomUUID(), name: plan?.name.slice(0, 32) || t('New bundle'), description: plan?.description.slice(0, 255) || '',
      serverId: preferred.id, serviceId: plan?.id || '', price: 100, transferPrice: 150000, enabled: false }, ...draft.products]);
  };
  return <>
    <div className="store-section-head"><div><h3>{t('Bundles')}</h3><p>{t('One purchase delivers a private link and QR code for each server. Quotas and expiry apply separately.')}</p></div>
      <Button icon={Plus} variant="primary" disabled={draft.products.length >= 50 || !preferred} onClick={add}>Add bundle</Button>
    </div>
    {!draft.products.length && <Empty icon={Package} title={t('Add your first bundle')} description={t(preferred ? 'Pick a server and service, then set your payment prices.' : 'This product needs an enabled 3X-UI 3.x or full-access server.')} />}
    {draft.products.map(p => {
      const groups = bundleTargets(p);
      const next = eligible.find(s => !groups.some(g => g.serverId === s.id));
      const change = (fields: Partial<StoreProduct>) => onChange(draft.products.map(product => product.id === p.id ? { ...p, ...fields } : product));
      const setGroups = ([first, ...others]: StoreTarget[]) => change({ ...first, inboundIds: first.inboundIds, additionalTargets: others });
      return <details className="bundle-card" key={p.id} open={draft.products.length === 1 || !p.enabled}>
        <summary><span className="store-icon"><Layers size={19}/></span><div><strong>{p.name || t('New bundle')}</strong>
          <small>{t(groups.length === 1 ? '1 server' : '{0} servers', groups.length)} · <bdi>{productPrices(p, draft)}</bdi></small></div>
          <Badge color={p.enabled ? 'green' : 'gray'} dot>{t(p.enabled ? 'Active' : 'Paused')}</Badge><ChevronDown size={16}/></summary>
        <div className="bundle-body">
          <div className="bundle-line"><label className="bundle-check"><Switch checked={p.enabled} label={t('Sell {0}', p.name)} onChange={enabled => change({ enabled })}/>{t('Sell this bundle')}</label>
            <IconButton icon={Trash2} label={t('Remove {0}', p.name)} onClick={() => onChange(draft.products.filter(n => n.id !== p.id))}/>
          </div>
          <Field label="Bundle name"><input maxLength={32} value={p.name} onChange={e => change({ name: e.target.value })} /></Field>
          <Field label="Description"><textarea rows={2} maxLength={255} value={p.description} onChange={e => change({ description: e.target.value })}/></Field>
          <div className="form-grid">
            <Field label="Price in Stars" hint={draft.starsEnabled ? undefined : t('Stars disabled; this saved price is hidden from buyers.')}><input disabled={!draft.starsEnabled} type="number" min={draft.starsEnabled ? 1 : 0} max={1000000} step={1} value={p.price} onChange={e => change({ price: Number(e.target.value) })}/></Field>
            <Field label={t('Card-transfer price ({0})', t(draft.transfer.currency === 'IRT' ? 'تومان · Toman' : 'ریال · Rial'))}><input inputMode="numeric" value={p.transferPrice || ''} placeholder="150000" onChange={e => { const raw = normalizeDigits(e.target.value).replace(/[,\u066c\s]/g, ''); if (/^\d{0,13}$/.test(raw)) change({ transferPrice: Number(raw) }); }}/></Field>
          </div>
          {groups.map((group, i) => <BundleGroup key={group.serverId} group={group} index={i} groups={groups} servers={eligible}
            onChange={value => setGroups(groups.map((g, j) => i === j ? value : g))} onRemove={() => setGroups(groups.filter((_, j) => j !== i))}
            catalog={catalog.current} revision={revision} onRefresh={() => setRevision(n => n + 1)}/>)}
          <Button icon={Plus} disabled={!next || groups.length >= maxBundleServers} onClick={() => next && setGroups([...groups, { serverId: next.id, serviceId: '' }])}>Add server to bundle</Button>
        </div>
      </details>;
    })}
    <Notice>Sell 3X-UI 3.x services or native VLESS, VMess, Trojan, Shadowsocks and MasterDNS. Pair MasterDNS with private VLESS for a data allowance. Standalone shared-key access can be unlimited.</Notice>
  </>;
}
