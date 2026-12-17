import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyDocument, configurationView, type ManagedDocument } from '../shared/managed';
import { parseObject } from '../shared/types';
import { createManaged, managedRow, saveManaged, savedDocument, controlRoute } from '../worker/control';
import { agentChannel, enrollmentRoute, outboundRequest, tokenHash } from '../worker/outbound-agent';
import { advanceReplacement, replacementRoute } from '../worker/replacement';
import { callRemoteJson, type StoredServer } from '../worker/remote';
import { standbyRoute, reconcileStandbys } from '../worker/standby';
import { publicSubscription, issueStoreSubscription } from '../worker/subscriptions';
import { HttpError } from '../worker/security';
import { teamFixture } from './team-fixture';
vi.mock('../worker/remote', async original => ({ ...await original<typeof import('../worker/remote')>(), callRemoteJson: vi.fn() }));
vi.mock('../worker/retirement', () => ({ cleanupRetiredServers: vi.fn() }));
let f: ReturnType<typeof teamFixture>, primary: StoredServer, backup: StoredServer, token: string;
const remote = vi.mocked(callRemoteJson);
const one = '10000000-0000-4000-8000-000000000001', two = '10000000-0000-4000-8000-000000000002';
const email = 'alice', sub = 'permanent-id';
const get = (id: string) => f.db.prepare('SELECT * FROM servers WHERE id=?').get(id) as unknown as StoredServer;
const profile = async (server = one) => savedDocument(f.env, (await managedRow(f.env, server))!);
const post = (body: unknown) => new Request('https://panel.example.com/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const replace = (body: object) => replacementRoute(post(body), f.env, get(one), f.ctx);
const action = (action: string, extra = {}) => standbyRoute(post({ targetId: two, revision: 1, action, ...extra }), f.env, primary, f.ctx);
const open = (format: string) => publicSubscription(new Request('https://panel.example.com/sub/' + token + '/' + format), f.env);
const connected = new Map<string, { serverId: string; revision: number; document: ManagedDocument }>();
let unavailable = '', disabled = false, wrongIdentity = '';
beforeEach(async () => {
  f = teamFixture(); connected.clear(); unavailable = wrongIdentity = ''; disabled = false;
  const d = emptyDocument(); d.state.nextId = 2;
  d.state.clients.alice = { id: crypto.randomUUID(), email, enable: true, subId: sub, inboundIds: [1], password: 'pass' };
  d.state.inbounds = [{ id: 1, protocol: 'vless', port: 443, remark: 'Home', enable: true, settings: { publicHost: '1.1.1.1', decryption: 'none' }, streamSettings: { network: 'tcp', security: 'none' }, sniffing: {} }];
  for (const id of [one,two]) {
    f.db.prepare("INSERT INTO servers(id,name,url,version,kind,auth,credentials,created_at) VALUES(?,?,?,'v3','server','token','sealed',1)").run(id, id, 'agent://' + id + '/');
    f.db.prepare("INSERT INTO agent_connections(server_id,state,token_hash,pairing_hash,last_seen,expires_at) VALUES(?,'connected',?,'',?,0)").run(id, await tokenHash('c'.repeat(64)), Date.now());
    const document = id === one ? d : emptyDocument();
    await createManaged(f.env, id, document);
    connected.set(id, { serverId: id, revision: 1, document });
  }
  f.db.exec("UPDATE managed_state SET applied_revision=revision,phase='synced'");
  primary = get(one); backup = get(two);
  token = await issueStoreSubscription(f.env, primary, email, sub);
  remote.mockReset().mockImplementation(async (server, _env, request) => {
    const id = new URL(server.url).hostname, state = connected.get(id);
    if (id === unavailable) throw new HttpError(503, 'offline');
    if (request.path.endsWith('/control/status')) return { serverId: state?.serverId, revision: state?.revision, job: { state: 'succeeded' } };
    if (request.path.endsWith('/control/apply')) {
      connected.set(id, request.body as unknown as typeof state & object);
      return { state: 'applying' };
    }
    if (request.path.endsWith('/control/export')) return state?.document;
    if (request.path.endsWith('/server/status')) return { xray: { state: 'running' } };
    const view = configurationView(state!.document, request);
    if (request.path.endsWith('/clients/get/alice')) return { ...parseObject(view), ...(disabled && id === one ? { enable: false } : {}), ...(wrongIdentity === id ? { subId: 'rotated' } : {}) };
    return view;
  });
});
afterEach(async () => { await Promise.allSettled(f.waits); f.db.close(); });
async function mirror() {
  await action('approve', { mode: 'fallback', publicHost: '8.8.8.8' }); await Promise.all(f.waits);
  const { reconcileServer } = await import('../worker/control');
  expect(await reconcileServer(f.env, backup)).toBe(true);
  await reconcileStandbys(f.env, true);
  expect(f.db.prepare('SELECT phase FROM standby_copies').get()?.phase).toBe('ready');
}
describe('Active second VPS', () => {
  it('serves both verified endpoints and health-checked app groups under one token', async () => {
    await mirror();
    const d = await profile(two);
    expect(d.state.clients).toEqual((await profile()).state.clients);
    expect(d.state.inbounds[0]).toMatchObject({ enable: true, settings: { publicHost: '8.8.8.8' } });
    const raw = atob(await (await open('v2box')).text());
    expect(raw).toContain('@1.1.1.1:443'); expect(raw).toContain('@8.8.8.8:443');
    expect(await (await open('clash')).json()).toMatchObject({ 'proxy-groups': [{ type: 'fallback', interval: 60 }] });
    await action('strategy', { mode: 'balance' });
    expect(await (await open('clash')).json()).toMatchObject({ 'proxy-groups': [{ type: 'load-balance', strategy: 'round-robin' }] });
    expect((await (await open('singbox')).json() as {outbounds: object[]}).outbounds[0]).toMatchObject({ type: 'urltest' });
    unavailable = two;
    expect(atob(await (await open('v2box')).text())).not.toContain('8.8.8.8');
  });
  it('keeps the original subscription and page when primary fails or is turned off', async () => {
    await mirror(); unavailable = one;
    expect(atob(await (await open('v2box')).text())).toContain('@8.8.8.8:443');
    f.db.prepare('UPDATE servers SET enabled=0 WHERE id=?').run(one);
    expect(await (await open('page')).text()).toContain('8.8.8.8');
    wrongIdentity = two;
    await expect(open('v2box')).rejects.toMatchObject({ status: 503 });
  });
  it('refuses disabled or changed identities, outdated copies and independent replica edits', async () => {
    await mirror(); disabled = true;
    await expect(open('v2box')).rejects.toMatchObject({ status: 403 });
    disabled = false; wrongIdentity = one;
    await expect(open('v2box')).rejects.toMatchObject({ status: 404 });
    await expect(saveManaged(f.env, (await managedRow(f.env, two))!, await profile(two))).rejects.toMatchObject({ status: 409 });
    await saveManaged(f.env, (await managedRow(f.env, one))!, emptyDocument());
    unavailable = one;
    await expect(open('v2box')).rejects.toThrow('offline');
  });
  it('propagates newly approved users and credentials, retaining existing replica traffic on later revisions', async () => {
    await mirror();
    const changed = await profile();
    changed.state.clients.bob = { ...changed.state.clients.alice, email: 'bob', id: crypto.randomUUID(), subId: 'second-user' };
    await saveManaged(f.env, (await managedRow(f.env, one))!, changed);
    await reconcileStandbys(f.env, true);
    expect((await profile(two)).state.clients.bob).toBeUndefined();
    f.db.prepare("UPDATE managed_state SET applied_revision=revision,phase='synced' WHERE server_id=?").run(one);
    await reconcileStandbys(f.env, true);
    expect((await profile(two)).state.clients.bob.subId).toBe('second-user');
    expect(remote.mock.calls.filter(c => c[2].path.endsWith('/apply')).map(c => c[2].body?.replacement)).toEqual([true, false]);
  });
  it('requires distinct addresses and disables the live listeners on stop', async () => {
    await expect(action('approve', { mode: 'balance', publicHost: '1.1.1.1' })).rejects.toThrow('different');
    await mirror(); await action('stop', { revision: 2 }); await Promise.all(f.waits);
    expect((await profile(two)).state.inbounds[0].enable).toBe(false);
    expect(atob(await (await open('v2box')).text())).not.toContain('8.8.8.8');
  });
});
describe('Command-based disaster recovery', () => {
  const request = { action: 'outbound', publicHost: '9.9.9.9', previousHost: '1.1.1.1', revision: 1 };
  it('stages and verifies a fresh node without changing live intent, then moves the logical URL and fences the retired agent', async () => {
    unavailable = one;
    const candidate = await (await replace(request)).json() as { id: string; script: string };
    expect(candidate.script).toContain('fresh VPS');
    expect(candidate.script).not.toContain(sub);
    expect(await advanceReplacement(f.env, primary)).toMatchObject({ state: 'installing' });
    const secret = candidate.script.match(/Authorization: Bearer ([a-f0-9]{64})/)![1], nodeToken = 'a'.repeat(64);
    const channel = (action: string, key: string, body: object) => agentChannel(new Request('https://panel.example.com/api/agent/' + action + '/' + candidate.id, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), f.env);
    await channel('pair', secret, { token: nodeToken });
    expect(await advanceReplacement(f.env, primary)).toMatchObject({ state: 'restoring' });
    expect(await advanceReplacement(f.env, primary)).toMatchObject({ state: 'ready' });
    expect((await profile()).state.inbounds[0].settings).toMatchObject({ publicHost: '1.1.1.1' });
    expect(get(one).url).toEqual(primary.url);
    await replace({ action: 'cutover' });
    expect(get(one).url).toBe('agent://' + candidate.id + '/');
    expect((await profile()).state.inbounds[0].settings).toMatchObject({ publicHost: '9.9.9.9' });
    expect(atob(await (await open('v2box')).text())).toContain('@9.9.9.9:443');
    expect((await channel('poll', nodeToken, {})).ok).toBe(true);
    await expect(outboundRequest(one, f.env, { path: '/benx/v1/control/status', method: 'GET' })).rejects.toMatchObject({ status: 503 });
    const renewal = await (await enrollmentRoute(post({ id: one }), f.env)).json() as { script: string };
    expect(renewal.script).toContain('/api/agent/ping/' + candidate.id);
  });
  it('keeps the original if a candidate reports success but omits a customer', async () => {
    const candidate = await (await replace(request)).json() as { id: string };
    f.db.prepare("UPDATE agent_connections SET state='connected',last_seen=? WHERE server_id=?").run(Date.now(), candidate.id);
    await advanceReplacement(f.env, primary);
    delete connected.get(candidate.id)!.document.state.clients.alice;
    expect(await advanceReplacement(f.env, primary)).toMatchObject({ state: 'failed', error: expect.stringContaining('customer') });
    await expect(replace({ action: 'cutover' })).rejects.toMatchObject({ status: 409 });
    expect((await profile()).state.clients.alice.subId).toBe(sub);
    expect(get(one).url).toBe(primary.url);
  });
  it('rejects stale approvals and invalidates cancelled installers without removing the saved customers', async () => {
    await expect(replace({ ...request, revision: 7 })).rejects.toMatchObject({ status: 409 });
    const candidate = await (await replace(request)).json() as { id: string };
    await replace({ action: 'cancel', candidateId: candidate.id });
    expect(f.db.prepare('SELECT state FROM agent_connections WHERE server_id=?').get(candidate.id)?.state).toBe('revoked');
    expect(get(one)).toEqual(primary);
    expect((await profile()).state.clients.alice.subId).toBe(sub);
  });
  it('allows a legacy panel as a source for a 3.x workspace, without submitting writes to the legacy panel', async () => {
    f.db.prepare("UPDATE servers SET kind='panel',version='v2',url='https://legacy.example.com/' WHERE id=?").run(one);
    f.db.prepare("UPDATE servers SET kind='panel',version='v3',url='https://target.example.com/' WHERE id=?").run(two);
    f.db.prepare('DELETE FROM managed_state WHERE server_id=?').run(one);
    remote.mockImplementation(async (s, _env, request) => {
      expect(s.id).toBe(one);
      if (request.path === '/panel/api/inbounds/list') return [{ id: 1, port: 443, protocol: 'vless', enable: true, settings: { clients: [{ id: crypto.randomUUID(), email, subId: sub }] } }];
      if (request.path === '/panel/setting/all') return {};
      if (request.path === '/panel/xray/') return { xraySetting: JSON.stringify({ outbounds: [{ protocol: 'freedom' }] }) };
      throw Error('Unexpected legacy operation');
    });
    const preview = await controlRoute(post({ action: 'preview', sourceId: one, revision: 1 }), f.env, get(two), f.ctx);
    expect(await preview.json()).toMatchObject({ incoming: { users: 1, inbounds: 1, mode: 'panel' } });
    expect(await managedRow(f.env, one)).toBeNull();
    await expect(controlRoute(post({ action: 'import', sourceId: two }), f.env, get(one), f.ctx)).rejects.toMatchObject({ status: 409 });
  });
  it('previews migration inventory without writing or submitting a configuration', async () => {
    const response = await controlRoute(post({ action: 'preview', sourceId: one, revision: 1 }), f.env, backup, f.ctx);
    const preview = await response.json() as { previewId: string };
    expect(preview).toMatchObject({ current: { users: 0 }, incoming: { users: 1, inbounds: 1 } });
    expect(JSON.stringify(preview)).not.toContain(sub);
    expect((await profile(two)).state.clients).toEqual({});
    expect(remote).not.toHaveBeenCalled();
    const wrong = { action: 'import', revision: 1, sourceId: one, previewId: crypto.randomUUID() };
    await expect(controlRoute(post(wrong), f.env, backup, f.ctx)).rejects.toMatchObject({ status: 409 });
    await saveManaged(f.env, (await managedRow(f.env, one))!, emptyDocument());
    await controlRoute(post({ ...wrong, previewId: preview.previewId }), f.env, backup, f.ctx);
    await Promise.all(f.waits);
    expect((await profile(two)).state.clients.alice.subId).toBe(sub);
    expect(f.db.prepare('SELECT * FROM import_previews').get()).toBeUndefined();
  });
});
