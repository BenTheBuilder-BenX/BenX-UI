import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import type { Server } from '../../shared/types';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { usePanel } from '../context';
import { Badge, Button, Field, Modal, Notice, Select } from './ui';
type Mode = 'cold' | 'fallback' | 'balance';
const modes = { cold: 'Standby backups', fallback: 'Automatic failover', balance: 'Load balancing' };
interface Standby { mode: Mode; public_host: string; checked_at: number; target_id: string; target_name: string; target_revision: number; source_revision: number; enabled: number; phase: string; error: string }
export function ServerStandbys({ source, onClose }: { source: Server; onClose: () => void }) {
  const { servers, confirm, toast, reloadServers } = usePanel();
  const [mode, setMode] = useState<Mode>('cold'), [host, setHost] = useState('');
  const live = mode !== 'cold';
  const [rows, setRows] = useState<Standby[]>([]), [selected, setSelected] = useState<string[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const load = useCallback(async () => { setRows(await api<Standby[]>(`/servers/${source.id}/standbys`)); }, [source.id]);
  useEffect(() => { void load().catch(e => setError(e.message)); }, [load]);
  useEffect(() => {
    if (!rows.some(row => row.enabled && ['preparing', 'pending'].includes(row.phase))) return;
    const timer = setInterval(() => { if (!document.hidden && !busy) void load().catch(e => setError(e.message)); }, 15000);
    return () => clearInterval(timer);
  }, [busy, rows, load]);
  const hasLive = rows.some(r => r.enabled && r.mode !== 'cold');
  const targets = servers.filter(s => s.id !== source.id && s.kind === 'server' && !s.replica_of &&
    (!live || s.enabled) && !rows.some(r => r.target_id === s.id && !(live && r.mode === 'cold' && r.phase === 'ready')));
  const select = (s: Server, checked: boolean) => {
    if (!live) { setSelected(ids => checked ? [...ids, s.id] : ids.filter(id => id !== s.id)); return; }
    setSelected([s.id]);
    setHost(s.public_host || (s.url.startsWith('ssh://') ? new URL(s.url).hostname.replace(/^\[|\]$/g, '') : ''));
  };
  const approve = async () => {
    if (live && !await confirm(t(modes[mode]), t('Both servers will accept the same credentials. Edit users on the primary. Traffic and first-use timers are counted separately on each VPS.'), true)) return;
    if (!live && !await confirm('Approve these standby copies?', 'Copy the source’s confirmed native customers, keys, inbounds, cores and routing to selected empty profiles. Their VPN listeners stay disabled until you approve activation. Domains and provider firewall rules need your own cutover.', false)) return;
    setBusy(true); setError(''); const failed: string[] = [];
    for (const id of selected) {
      try { const status = await api<{ revision: number } | null>(`/servers/${id}/control?summary=1`); if (!status) throw new Error('Create or import an empty target profile first.'); await api(`/servers/${source.id}/standbys`, 'POST', { action: 'approve', targetId: id, revision: status.revision, mode, publicHost: host.trim() }); }
      catch (e) { failed.push(`${servers.find(s => s.id === id)?.name}: ${(e as Error).message}`); }
    }
    setError(failed.join('\n')); setSelected([]); setMode('cold'); setHost(''); await reloadServers(); await load().catch(e => setError(e.message)); setBusy(false); if (!failed.length) toast(live ? t('Live copy requested. Wait for verification before refreshing subscriptions.') : 'Standby copies approved. Connect saved targets to fresh VPSs and refresh to check preparation.');
  };
  const action = async (row: Standby, action: string) => {
    if (action === 'stop' && !await confirm(t('Stop live copy'), t('The second server will be removed from subscriptions. Confirm synchronization before retiring the VPS.'), true)) return;
    if (action === 'activate' && !await confirm('Activate this standby server?', 'Its listeners will start using the source’s latest confirmed configuration. This independent server has its own subscription links. To keep the original identity and existing links, use Replace server instead. Update domains before sending traffic.', false)) return;
    if (action === 'approve' && !await confirm('Resume standby updates?', 'This replaces the target’s saved configuration with a disabled copy of this source, including any independent target edits.', true)) return;
    setBusy(true); setError('');
    try {
      const status = await api<{ revision: number }>(`/servers/${row.target_id}/control?summary=1`);
      await api(`/servers/${source.id}/standbys`, 'POST', { action, targetId: row.target_id, revision: status.revision, mode: action === 'strategy' ? (row.mode === 'fallback' ? 'balance' : 'fallback') : undefined });
      await load(); await reloadServers();
      if (action === 'activate') toast('Standby activation queued. Check target synchronization before use.');
      if (action === 'pause') toast('Automatic standby updates paused.');
    }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <Modal title={t('Failover & backups')} description={source.name} wide onClose={() => { if (!busy) onClose(); }} footer={<><Button disabled={busy} onClick={onClose}>{t('Close')}</Button><Button icon={Copy} variant="primary" busy={busy} disabled={!selected.length || live && (!host.trim() || hasLive)} onClick={() => void approve()}>{t(live ? 'Start live copy' : 'Approve selected backups')}</Button></>}><div className="form-stack">
    <Field label={t('Mode')}><Select value={mode} disabled={busy} onChange={e => { setMode(e.target.value as Mode); setSelected([]); setHost(''); }}>
      {(Object.keys(modes) as Mode[]).map(key => <option key={key} value={key} disabled={key !== 'cold' && hasLive}>{t(modes[key])}</option>)}
    </Select></Field>
    {(live || hasLive) && <>
      <Notice>{t('Refresh the original subscription after pairing. Mihomo can fail over or balance connections. sing-box selects a responsive server. Other apps may require manual selection.')}</Notice>
      <Notice tone="warning">{t('Both servers will accept the same credentials. Edit users on the primary. Traffic and first-use timers are counted separately on each VPS.')}</Notice>
      <small className="muted">{t('Use direct inbounds and check both public addresses, ports, TLS names and firewall rules. A verified copy confirms configuration only.')}</small>
    </>}
    {!live && !hasLive && <Notice>{t('A standby keeps a copy of your confirmed native configuration. Cores are prepared, but VPN listeners stay off. Only you can approve activation. Primary edits update approved copies in the background; failover is never automatic.')}</Notice>}
    {!live && !hasLive && <Notice tone="warning">{t('Use empty targets to avoid overwriting customers. Existing 3X-UI workspaces use Import & migrate; a VPS with a private panel uses Replace server to restore both workspaces together.')}</Notice>}
    {error && <Notice tone="error">{error}</Notice>}<Button icon={RefreshCw} disabled={busy} onClick={() => void load().catch(e => setError(e.message))}>{t('Refresh status')}</Button>
    {rows.map(row => <section className="card form-stack" key={row.target_id}><div className="button-row"><strong>{row.target_name}</strong><Badge color={row.phase === 'ready' ? 'green' : 'gray'}>{t(row.phase)}</Badge><Badge>{t(modes[row.mode])}</Badge><bdi>{row.public_host}</bdi></div><p>{t('Source revision')} {row.source_revision} · {t('Target revision')} {row.target_revision}</p>{row.error && <Notice>{row.error}</Notice>}<div className="button-row">{row.mode !== 'cold' ? <>
      <Button disabled={busy} onClick={() => void action(row, 'refresh')}>{t('Check restore / retry')}</Button>
      <Button disabled={busy} onClick={() => void action(row, 'strategy')}>{t(row.mode === 'fallback' ? modes.balance : modes.fallback)}</Button>
      <Button variant="danger" disabled={busy} onClick={() => void action(row, 'stop')}>{t('Stop live copy')}</Button>
    </> : <>{(!row.enabled || row.phase === 'waiting') && <Button disabled={busy} onClick={() => void action(row, 'approve')}>{t('Reapprove backup updates')}</Button>}{row.enabled === 1 && <Button disabled={busy} onClick={() => void action(row, 'pause')}>{t('Pause backup updates')}</Button>}{row.enabled === 1 && row.phase === 'ready' && <Button variant="primary" disabled={busy} onClick={() => void action(row, 'activate')}>{t('Approve activation')}</Button>}</>}</div></section>)}
    <h3>{t('Choose backup servers')}</h3><p className="muted">{t(live ? 'Choose one empty, synchronized native VPS or a verified standby.' : 'Create an empty saved server first, or connect and import a fresh native VPS. You can approve multiple targets.')}</p>
    {targets.map(s => <label className="setting-toggle" key={s.id}><span>{s.name}</span><input type={live ? 'radio' : 'checkbox'} name="backup-target" disabled={busy} checked={selected.includes(s.id)} onChange={e => select(s, e.target.checked)}/></label>)}
    {live && <Field label={t('Second server public IP or hostname')}><input dir="ltr" value={host} onChange={e => setHost(e.target.value)} placeholder="vpn2.example.com" /></Field>}
  </div></Modal>;
}
