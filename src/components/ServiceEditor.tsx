import { useState } from 'react';
import { subscriptionFormats, formatNames, type ServerPolicy, type ServicePlan } from '../../shared/policy';
import type { Inbound, Server } from '../../shared/types';
import { t } from '../lib/i18n';
import { Button, Field, Modal, Notice, Switch } from './ui';
import { AttachmentPicker } from './AttachmentPicker';

export function newService(): ServicePlan {
  return { id: crypto.randomUUID(), name: '', description: '', enabled: true, inbounds: [],
    rules: { quotaGB: 0, expiryDays: 0, ipLimit: 0, hwidLimit: 0 }, formats: [...subscriptionFormats] };
}

interface Props {
  initial: ServicePlan; policy: ServerPolicy; server: Server; inbounds: Inbound[]; selling?: boolean;
  onSave: (plan: ServicePlan) => Promise<void>; onClose: () => void;
}

export function ServiceEditor({ initial, policy, server, inbounds, selling, onSave, onClose }: Props) {
  const [editing, setEditing] = useState(initial), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      if (!editing.inbounds.length) throw new Error(t('Add at least one inbound to this service.'));
      if (editing.inbounds.some(i => !inbounds.some(row => row.id === i.inboundId))) throw new Error(t('Remove missing inbounds before saving.'));
      if (selling && !editing.formats.some(f => policy.subscriptions[f]?.enabled !== false)) throw new Error(t('No subscription formats are enabled for this client’s service.'));
      if (selling && server.kind !== 'server' && editing.inbounds.some(i => i.multiplier !== 1)) throw new Error(t('Weighted store plans require a full-access server; a panel connection counts actual traffic.'));
      await onSave(editing);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const labels = { quotaGB: 'Client quota (GB)', expiryDays: 'New-client validity (days)', ipLimit: 'IP limit', hwidLimit: 'Device / HWID limit' };
  return <Modal title={policy.services.some(s => s.id === editing.id) ? t('Edit service · {0}', editing.name) : t('Add service')}
    description={selling ? t('Save this reusable group in Services on {0}.', server.name) : undefined}
    wide onClose={() => { if (!busy) onClose(); }}
    footer={<><Button disabled={busy} onClick={onClose}>Cancel</Button><Button form="service-form" type="submit" variant="primary" busy={busy}>Save service</Button></>}>
    <form id="service-form" className="form-stack" onSubmit={e => void save(e)}>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="form-grid">
        <Field label="Service name"><input required maxLength={80} value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} placeholder={t('Standard, Pro, Max…')} /></Field>
        <Field label="Description"><input maxLength={500} value={editing.description} onChange={e => setEditing({ ...editing, description: e.target.value })} /></Field>
        {(['quotaGB', 'expiryDays', 'ipLimit', 'hwidLimit'] as const).map(k =>
          <Field key={k} label={labels[k]} hint={k === 'expiryDays' ? t('Existing expiry dates are preserved.') : t('0 means unlimited.')}>
            <input type="number" min={0} step={k === 'quotaGB' ? 'any' : 1} disabled={server.kind === 'server' && ['ipLimit', 'hwidLimit'].includes(k)}
              value={editing.rules[k]} onChange={e => setEditing({ ...editing, rules: { ...editing.rules, [k]: Number(e.target.value) } })} />
          </Field>)}
      </div>
      <section className="field"><span className="field-label">{t('Included inbounds and traffic costs')}</span>
        <AttachmentPicker inbounds={inbounds} ids={editing.inbounds.map(i => i.inboundId)}
          onChange={ids => setEditing({ ...editing, inbounds: ids.map(id => editing.inbounds.find(i => i.inboundId === id) ?? { inboundId: id, multiplier: selling && server.kind !== 'server' ? 1 : policy.inboundMultipliers[id] ?? 1 }) })}
          overrides={Object.fromEntries(editing.inbounds.map(i => [i.inboundId, i.multiplier]))} defaults={policy.inboundMultipliers}
          onRate={(id, rate) => setEditing({ ...editing, inbounds: editing.inbounds.map(i => i.inboundId === id ? { ...i, multiplier: rate ?? policy.inboundMultipliers[id] ?? 1 } : i) })} />
      </section>
      <section className="field"><span className="field-label">{t('Available subscription apps')}</span>
        <div className="format-choices">{subscriptionFormats.map(f => <label key={f}><input type="checkbox" checked={editing.formats.includes(f)}
          disabled={selling && policy.subscriptions[f]?.enabled === false}
          onChange={e => setEditing({ ...editing, formats: e.target.checked ? [...editing.formats, f] : editing.formats.filter(v => v !== f) })} />{formatNames[f]}</label>)}</div>
      </section>
      {!selling && <div className="setting-toggle"><span>{t('Available for new client assignments')}</span><Switch label="Service availability" checked={editing.enabled} onChange={enabled => setEditing({ ...editing, enabled })} /></div>}
    </form>
  </Modal>;
}
