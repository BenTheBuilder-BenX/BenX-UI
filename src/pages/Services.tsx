import { t as translateUI } from '../lib/i18n';
import { useState } from 'react';
import { Edit3, Plus, Package, Trash2 } from 'lucide-react';
import { formatNames, type ServicePlan } from '../../shared/policy';
import { usePanel } from '../context';
import { Badge, Button, Empty, IconButton, Notice, PageHeading } from '../components/ui';
import { newService, ServiceEditor } from '../components/ServiceEditor';

export function Services() {
  const { policy, policyReady, policyError, savePolicy, inbounds, server, toast, confirm } = usePanel();
  const [editing, setEditing] = useState<ServicePlan>();
  const save = async (plan: ServicePlan) => {
    await savePolicy({ ...policy, services: [...policy.services.filter(s => s.id !== plan.id), plan] });
    setEditing(undefined);
    toast('Service saved. Assign it from Clients; existing client rules change when reapplied.');
  };
  const remove = async (s: ServicePlan) => { if (Object.values(policy.clients).some(c => c.serviceId === s.id)) { toast('Reassign this service’s clients before deleting it.', true); return; } if (!await confirm(`Delete ${s.name}?`, 'This removes the service plan. Its inbounds keep running.')) return; try { await savePolicy({ ...policy, services: policy.services.filter(p => p.id !== s.id) }); } catch (e) { toast((e as Error).message, true); } };
  return <><PageHeading title={translateUI("Services")} description={translateUI("Bundle inbounds, traffic rates and client rules into Standard, Pro, Max or your own plans.")} actions={<Button variant="primary" icon={Plus} disabled={!policyReady || !inbounds.length} onClick={() => setEditing(newService())}>{translateUI("Add service")}</Button>} />{policyError && <Notice tone="error">{policyError}</Notice>}<Notice>{translateUI("Service rates apply when assigning a service to a client. Native quota enforcement supports Xray and WireGuard through the updated agent; panel connections retain their panel’s original quota accounting.")}</Notice><div className="service-grid">{policy.services.map(s => <section className="card service-card" key={s.id}><div className="button-row"><span className="service-symbol"><Package size={21} /></span><Badge color={s.enabled ? 'green' : 'gray'}>{s.enabled ? translateUI("Available") : translateUI("Hidden from new assignments")}</Badge><IconButton icon={Edit3} label={translateUI("Edit service {0}", s.name)} onClick={() => setEditing(structuredClone(s))} /><IconButton icon={Trash2} label={translateUI("Delete service {0}", s.name)} onClick={() => void remove(s)} /></div><h2>{s.name}</h2><p>{s.description || (translateUI("Custom service plan"))}</p><div className="service-details"><strong>{s.rules.quotaGB || (translateUI("Unlimited"))} {s.rules.quotaGB ? translateUI("GB") : translateUI("traffic")}</strong><span>{s.rules.expiryDays ? translateUI("{0} days", s.rules.expiryDays) : translateUI("No expiry by default")}</span><span>{Object.values(policy.clients).filter(c => c.serviceId === s.id).length}{translateUI(" assigned clients")}</span></div><div className="service-inbounds">{s.inbounds.map(i => <div key={i.inboundId}><span>{inbounds.find(row => row.id === i.inboundId)?.remark || (translateUI("Missing inbound #{0}", i.inboundId))}</span><Badge color={i.multiplier === 0 ? 'green' : 'blue'}>{i.multiplier}×</Badge></div>)}</div><small>{s.formats.map(f => formatNames[f]).join(' · ')}</small></section>)}</div>{!policy.services.length && <Empty icon={Package} title={translateUI("Create your first service")} description={translateUI("Choose which inbounds a plan allows and how much traffic each one costs.")} />}
    {editing && <ServiceEditor initial={editing} policy={policy} server={server} inbounds={inbounds} onSave={save} onClose={() => setEditing(undefined)} />}
  </>;
}
