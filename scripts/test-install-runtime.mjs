import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { generatedSecrets } from './deploy.mjs';
import { testStoreRuntime } from './test-store-runtime.mjs';

const out = resolve('test-results/install-runtime');
mkdirSync(out, { recursive: true });
execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--config', 'wrangler.example.jsonc', '--dry-run', '--outdir', out], { stdio: 'pipe', env: { ...process.env, WRANGLER_LOG_PATH: resolve(out, 'logs'), WRANGLER_SEND_METRICS: 'false' } });
const options = { modules: true, scriptPath: resolve(out, 'index.js'), compatibilityDate: '2026-10-01', compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: randomUUID() }, bindings: { AUTO_MIGRATE: '1', INSTALL_PROOF: 'a'.repeat(64), ADMIN_USERNAME: 'admin' } };
const mf = new Miniflare(convertV4MiniflareOptions(options));
const origin = 'https://panel.example.com';
const call = (path, method = 'GET', body, cookie = '', entry = '', extra = {}) => mf.dispatchFetch(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'X-Benx-Workspace': entry, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
const cookieOf = response => response.headers.get('Set-Cookie').split(';')[0];
try {
  const status = await call('/api/session');
  assert.equal(status.status, 200);
  assert.equal((await status.json()).installing, true);
  const claim = await call('/api/install/claim', 'POST', { claimId: randomUUID() }, '', '', { Authorization: 'Bearer ' + options.bindings.INSTALL_PROOF });
  assert.equal(claim.status, 200, await claim.text());
  const keys = generatedSecrets();
  await mf.setOptions(convertV4MiniflareOptions({ ...options, bindings: { ...options.bindings, ...keys } }));
  const activated = await call('/api/setup/activate', 'POST', { token: keys.OWNER_SETUP_TOKEN });
  assert.equal(activated.status, 200);
  const owner = await activated.json(), oldCookie = cookieOf(activated);
  assert.equal(owner.username, 'admin'); assert.ok(owner.password.length >= 24);
  const duplicate = await call('/api/setup/activate', 'POST', { token: keys.OWNER_SETUP_TOKEN }); assert.equal(duplicate.status, 409);
  const seed = await call('/api/login', 'POST', { username: 'admin', password: keys.ADMIN_PASSWORD }); assert.equal(seed.status, 401);
  const login = await call('/api/login', 'POST', { username: owner.username, password: owner.password }); assert.equal(login.status, 200);
  const before = await call('/api/account', 'GET', undefined, oldCookie, owner.entryPath); assert.equal(before.status, 200);
  const changed = await call('/api/account', 'PUT', { username: 'changed-owner', password: 'local-runtime-test-password', currentPassword: owner.password, version: 1 }, oldCookie, owner.entryPath); assert.equal(changed.status, 200);
  const old = await call('/api/account', 'GET', undefined, oldCookie, owner.entryPath); assert.equal(old.status, 401);
  const recovery = await call('/api/account/recovery', 'POST', { currentPassword: 'local-runtime-test-password' }, cookieOf(changed), owner.entryPath); assert.equal(recovery.status, 200);
  assert.equal((await recovery.json()).secrets.ENCRYPTION_KEY, keys.ENCRYPTION_KEY);
  const cookie = cookieOf(changed);
  const reads = ['/api/servers', '/api/enrollments', '/api/tunnels', '/api/tunnel-tests', '/api/usage-refresh', '/api/operation-mode', '/api/audit', '/api/store', '/api/store/orders', '/api/lab', '/api/assistant/settings', '/api/cloudflare'];
  for (const path of reads) {
    const anonymous = await call(path); assert.equal(anonymous.status, 401, `Anonymous access: ${path}`);
    const response = await call(path, 'GET', undefined, cookie, owner.entryPath);
    assert.equal(response.status, 200, `Authenticated read: ${path}: ${await response.clone().text()}`);
    assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
    await response.json();
  }
  const foreignOrigin = await call('/api/enrollments', 'POST', { name: 'Local test' }, cookie, owner.entryPath, { Origin: 'https://foreign.example' });
  assert.equal(foreignOrigin.status, 403);
  const enrolled = await call('/api/enrollments', 'POST', { name: 'Local runtime VPS' }, cookie, owner.entryPath);
  assert.equal(enrolled.status, 201);
  const enrollment = await enrolled.json(), pairingToken = enrollment.script.match(/Bearer ([a-f0-9]{64})/)[1];
  const nodeToken = 'b'.repeat(64);
  const ping = await call(`/api/agent/ping/${enrollment.id}`, 'POST', {}, '', '', { Authorization: `Bearer ${pairingToken}` });
  assert.equal(ping.status, 200);
  const paired = await call(`/api/agent/pair/${enrollment.id}`, 'POST', { token: nodeToken }, '', '', { Authorization: `Bearer ${pairingToken}` });
  assert.equal(paired.status, 200);
  const poll = await call(`/api/agent/poll/${enrollment.id}`, 'POST', {}, '', '', { Authorization: `Bearer ${nodeToken}` });
  assert.equal(poll.status, 200); assert.equal((await poll.json()).command, null);
  const rejectedPoll = await call(`/api/agent/poll/${enrollment.id}`, 'POST', {}, cookie, owner.entryPath);
  assert.equal(rejectedPoll.status, 401);
  const listed = await (await call('/api/servers', 'GET', undefined, cookie, owner.entryPath)).json();
  assert.equal(listed.length, 1); assert.equal(listed[0].id, enrollment.id);
  assert.equal(listed[0].online, undefined, 'A new server has no health check yet');
  assert.ok(!JSON.stringify(listed).includes(pairingToken));
  assert.equal((await call('/sub/invalid')).status, 404);
  await verifyRecovery(enrollment.id, nodeToken, cookie, owner.entryPath);
  console.log(JSON.stringify({ runtime: 'Cloudflare local workerd + D1', automaticSchema: 'passed', firstInstallClaim: 'passed', activationAndGeneratedLogin: 'passed', seedRejected: 'passed', credentialChangeAndSessionRevocation: 'passed', originalRecoveryKeys: 'passed', authenticatedReadRoutes: reads.length, anonymousIsolation: 'passed', originRejection: 'passed', outboundEnrollmentPairingPolling: 'passed', credentialRedaction: 'passed', liveAccountWrites: false }));
} finally { await mf.dispose(); }

await testStoreRuntime();
await verifyUpgrade();

// Exercise the real Worker, command queue, D1 leases and logical cutover. Both agents are local emulators.
async function verifyRecovery(id, key, cookie, entry) {
  const panel = async (path, body) => {
    const response = await call('/api/servers/' + id + path, body ? 'POST' : 'GET', body, cookie, entry);
    assert.ok(response.ok, path + ' failed ' + response.status + (response.ok ? '' : ' ' + await response.text()));
    return response.json();
  };
  const channel = async (node, token, action, body) => {
    const result = await call('/api/agent/' + action + '/' + node, 'POST', body, '', '', { Authorization: 'Bearer ' + token });
    if (result.status === 401 && action === 'poll') return null;
    assert.equal(result.status, 200);
    return result.json();
  };
  let running = true, retired = false;
  const agent = async (node, token) => {
    let saved;
    while (running) {
      const job = await channel(node, token, 'poll', {});
      if (!job) break;
      if (!job.command) { await wait(140); continue; }
      const { id: commandId, input } = job.command;
      let obj;
      if (input.path.endsWith('/control/status')) obj = { serverId: saved?.serverId, revision: saved?.revision || 0, job: { state: 'succeeded' } };
      else if (input.path.endsWith('/control/apply')) {
        saved = input.body;
        assert.equal(saved.serverId, id);
        assert.equal(Boolean(saved.replacement), node !== id);
        obj = { state: 'queued' };
      } else if (input.path.endsWith('/control/export')) obj = saved.document;
      else if (input.path.endsWith('/clients/get/alice')) obj = saved.document.state.clients.alice;
      else if (input.path.endsWith('/inbounds/list')) obj = saved.document.state.inbounds.map(i => ({ ...i, settings: { ...i.settings, clients: [saved.document.state.clients.alice] } }));
      else if (input.path.endsWith('/server/status')) obj = { xray: { state: 'running' } };
      else if (input.path.endsWith('/control/retire')) { assert.equal(node, id); retired = true; obj = { retired: true }; }
      else throw Error('Unexpected simulated command ' + input.path);
      await channel(node, token, 'result', { id: commandId, status: 200, result: { success: true, obj } });
    }
  };
  const until = async check => {
    for (let n = 0; n < 100; n++) { if (await check()) return; await wait(120); }
    throw Error('Recovery did not reach expected state.');
  };
  const agents = [agent(id, key)];
  try {
    const document = await panel('/control', { action: 'export' });
    document.state.nextId = 2;
    document.state.clients.alice = { id: randomUUID(), email: 'alice', subId: randomUUID(), enable: true, inboundIds: [1] };
    document.state.inbounds = [{ id: 1, protocol: 'vless', port: 443, remark: 'Local test', enable: true, settings: { publicHost: '1.1.1.1', decryption: 'none' }, streamSettings: { network: 'tcp' }, sniffing: {} }];
    await panel('/control', { action: 'save', revision: 1, document });
    await until(async () => (await panel('/control')).phase === 'applying');
    await panel('/control', { action: 'sync', revision: 2 });
    await until(async () => (await panel('/control')).phase === 'synced');
    const { token } = await panel('/subscriptions', { email: 'alice' });
    const feed = async () => {
      const response = await call('/sub/' + token + '/v2box');
      assert.equal(response.status, 200);
      return Buffer.from(await response.text(), 'base64').toString();
    };
    assert.ok((await feed()).includes('@1.1.1.1:443'));
    const next = await panel('/replacement', { action: 'outbound', publicHost: '9.9.9.9', previousHost: '1.1.1.1', revision: 2 });
    const pair = next.script.match(/Bearer ([a-f0-9]{64})/)[1], fresh = 'c'.repeat(64);
    await channel(next.id, pair, 'pair', { token: fresh });
    agents.push(agent(next.id, fresh));
    await panel('/replacement', { action: 'retry' });
    await until(async () => {
      const state = (await panel('/control')).replacement;
      assert.notEqual(state.state, 'failed', state.error);
      if (state.state === 'ready') return true;
      if (state.state === 'restoring') await panel('/replacement', { action: 'retry' });
    });
    assert.equal((await panel('/control')).inventory.hosts[0], '1.1.1.1');
    assert.equal((await panel('/replacement', { action: 'cutover' })).id, id);
    assert.ok((await feed()).includes('@9.9.9.9:443'));
    await until(async () => retired && !(await panel('/control')).retirement);
    console.log('Local D1 recovery passed. The same customer token served the new VPS and the old agent confirmed retirement.');
  } finally { running = false; await Promise.all(agents); }
}

// Exercise the upgrade path independently from a fresh install. A populated
// database must retain its subscriptions and review queue across cold starts.
async function verifyUpgrade() {
  const versions = JSON.parse(readFileSync('worker/migration-bundle.json', 'utf8'));
  const opts = { ...options, d1Databases: { DB: randomUUID() } };
  const runtime = new Miniflare(convertV4MiniflareOptions(opts));
  try {
    const db = await runtime.getD1Database('DB');
    await db.prepare('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)').run();
    for (const migration of versions.slice(0, 26)) {
      await db.batch([...migration.statements.map(sql => db.prepare(sql)), db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(migration.name)]);
    }
    await db.batch([
      db.prepare("INSERT INTO servers(id,name,url,auth,credentials,created_at) VALUES('original','Test','https://server.example.com','token','saved',1)"),
      db.prepare("INSERT INTO subscriptions(server_id,email,token_hash,secret,created_at,identity) VALUES('original','example','token-hash','saved',1,'user-id')"),
      db.prepare("INSERT INTO telegram_orders(id,update_key,user_id,product_name,amount,status,created_at,email,snapshot,receipt_version) VALUES('order',1,1,'Bundle',100,'awaiting_approval',1,'example','saved',2)"),
    ]);
    for (let coldStart = 0; coldStart < 2; coldStart++) {
      if (coldStart) await runtime.setOptions(convertV4MiniflareOptions(opts));
      const response = await runtime.dispatchFetch(origin + '/api/session');
      assert.equal(response.status, 200);
      const updated = await runtime.getD1Database('DB');
      assert.equal(await updated.prepare('SELECT count(*) AS total FROM d1_migrations').first('total'), versions.length);
      assert.deepEqual(await updated.prepare('SELECT server_id, identity, token_hash, public_host FROM subscriptions JOIN servers ON server_id=servers.id').first(),
        { server_id: 'original', identity: 'user-id', token_hash: 'token-hash', public_host: '' });
      assert.deepEqual(await updated.prepare('SELECT status, receipt_version, sent_parts, notified_admins FROM telegram_orders').first(),
        { status: 'awaiting_approval', receipt_version: 2, sent_parts: 0, notified_admins: '[]' });
      assert.deepEqual((await updated.prepare('PRAGMA foreign_key_check').all()).results, []);
    }
    console.log('Local D1 upgrade passed. Existing profile, customer identity, subscription and pending receipt survived two cold starts.');
  } finally { await runtime.dispose(); }
}
