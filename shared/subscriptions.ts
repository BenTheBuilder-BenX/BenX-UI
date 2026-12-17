import type { JsonObject } from './types';
export interface ProxyRecord { name: string; type: string; host: string; port: number; id?: string; username?: string; password?: string; cipher?: string; flow?: string; network: string; tls: string; sni: string; fp: string; publicKey: string; shortId: string; path: string; wsHost: string; service: string; insecure: boolean; addresses?: string[]; preSharedKey?: string; allowedIPs?: string[]; mtu?: number; keepAlive?: number; hostKey?: string }
export function decode64(text: string) { const s = text.replace(/-/g, '+').replace(/_/g, '/'); return new TextDecoder().decode(Uint8Array.from(atob(s.padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0))); }
export function encode64(text: string) { return btoa(Array.from(new TextEncoder().encode(text), c => String.fromCharCode(c)).join('')); }
export function parseProxy(link: string): ProxyRecord {
  if (link.length > 16000) throw new Error('Connection link is too long.');
  if (link.startsWith('vmess://')) {
    const v = JSON.parse(decode64(link.slice(8))) as Record<string, string>;
    if (Number(v.aid ?? 0)) throw new Error('Legacy VMess alterId is unsupported.');
    return check({ name: v.ps || v.add, type: 'vmess', host: v.add, port: Number(v.port), id: v.id, cipher: v.scy || 'auto', network: v.net || 'tcp', tls: v.tls || '', sni: v.sni || v.host || v.add, fp: v.fp || 'chrome', publicKey: '', shortId: '', path: v.path || '/', wsHost: v.host || '', service: v.net === 'grpc' ? v.path : '', insecure: false });
  }
  let value = link;
  if (link.startsWith('ss://') && !link.slice(5).split('#')[0].includes('@')) value = 'ss://' + decode64(link.slice(5).split('#')[0]) + (link.includes('#') ? '#' + link.split('#')[1] : '');
  const u = new URL(value), q = u.searchParams, type = u.protocol.slice(0, -1);
  if (q.has('plugin') || q.get('encryption') && !['none', ''].includes(q.get('encryption')!)) throw new Error('This link requires an unsupported plugin or encryption extension.');
  const record: ProxyRecord = { name: decodeURIComponent(u.hash.slice(1)) || u.hostname, type, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || (type === 'hysteria2' ? 443 : type === 'http' ? 80 : 0)), id: decodeURIComponent(u.username), password: decodeURIComponent(u.username), network: q.get('type') || 'tcp', tls: q.get('security') || (['trojan', 'hysteria2'].includes(type) ? 'tls' : ''), sni: q.get('sni') || u.hostname, fp: q.get('fp') || 'chrome', publicKey: q.get('pbk') || '', shortId: q.get('sid') || '', path: q.get('path') || '/', wsHost: q.get('host') || '', service: q.get('serviceName') || '', flow: q.get('flow') || '', insecure: q.get('allowInsecure') === '1' || q.get('insecure') === '1' };
  if (record.tls === 'none') record.tls = '';
  if (['http', 'socks', 'ssh'].includes(type)) { record.username = decodeURIComponent(u.username); record.password = decodeURIComponent(u.password); }
  if (type === 'ssh') record.hostKey = q.get('host_key') || '';
  if (['wireguard', 'wg'].includes(type)) { record.type = 'wireguard'; record.publicKey = q.get('publickey') || q.get('public-key') || ''; record.addresses = (q.get('address') || '').split(',').map(v => v.trim()).filter(Boolean); record.preSharedKey = q.get('presharedkey') || ''; record.allowedIPs = (q.get('allowedips') || '0.0.0.0/0,::/0').split(',').map(v => v.trim()); record.mtu = Number(q.get('mtu') || 1420); record.keepAlive = Number(q.get('keepalive') || 25); }
  if (type === 'ss') { const auth = u.password ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : decode64(decodeURIComponent(u.username)); const split = auth.indexOf(':'); if (split < 1) throw new Error('Invalid Shadowsocks credentials.'); record.cipher = auth.slice(0, split); record.password = auth.slice(split + 1); record.type = 'shadowsocks'; }
  return check(record);
}
function check(p: ProxyRecord) { if (['http', 'socks', 'ssh'].includes(p.type) && (!p.username || !p.password || p.network !== 'tcp' || !['none', '', 'tls'].includes(p.tls))) throw new Error('HTTP/SOCKS/SSH exports require TCP and a username/password.'); if (!['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2', 'http', 'socks', 'ssh', 'wireguard'].includes(p.type) || !p.host || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535 || /[\s/\\]/.test(p.host) || Array.from(p.host).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new Error('Unsupported or invalid proxy link.'); if (['vless', 'vmess'].includes(p.type) && !/^[0-9a-f-]{36}$/i.test(p.id || '')) throw new Error('Invalid UUID.'); if (['trojan', 'shadowsocks', 'hysteria2'].includes(p.type) && !p.password) throw new Error('Missing proxy password.'); if (p.tls === 'reality' && !p.publicKey) throw new Error('Missing REALITY public key.'); if (p.type === 'wireguard' && (!p.addresses?.length || !/^[A-Za-z0-9+/]{43}=$/.test(p.password || '') || !/^[A-Za-z0-9+/]{43}=$/.test(p.publicKey))) throw new Error('WireGuard requires private/public keys and a client address.'); return p; }
function transport(p: ProxyRecord, clash: boolean): JsonObject {
  if (!['tcp', 'ws', 'grpc', 'httpupgrade'].includes(p.network) || clash && p.network === 'httpupgrade') throw new Error(`${p.network} is not supported by this subscription converter.`);
  if (p.network === 'tcp') return {};
  const options = p.network === 'grpc' ? { service_name: p.service } : { path: p.path, ...(p.wsHost ? { headers: { Host: p.wsHost } } : {}) };
  return clash ? p.network === 'grpc' ? { network: 'grpc', 'grpc-opts': { 'grpc-service-name': p.service } } : { network: 'ws', 'ws-opts': options } : { transport: { type: p.network, ...options } };
}
export function singOutbound(p: ProxyRecord, tag: string): JsonObject {
  if (p.type === 'ssh') { if (!p.hostKey) throw new Error('SSH requires the server host key.'); return { type: 'ssh', tag, server: p.host, server_port: p.port, user: p.username, password: p.password, host_key: [p.hostKey] }; }
  if (p.type === 'wireguard') return { type: 'wireguard', tag, address: p.addresses, private_key: p.password, mtu: p.mtu, peers: [{ address: p.host, port: p.port, public_key: p.publicKey, ...(p.preSharedKey ? { pre_shared_key: p.preSharedKey } : {}), allowed_ips: p.allowedIPs, persistent_keepalive_interval: p.keepAlive }] };
  if (p.type === 'socks' && p.tls) throw new Error('sing-box SOCKS outbounds do not support TLS; use the Xray profile or plain SOCKS test.');
  const credentials = ['http', 'socks'].includes(p.type) ? { username: p.username, password: p.password, ...(p.type === 'socks' ? { version: '5', network: 'tcp' } : {}) } : ['vless', 'vmess'].includes(p.type) ? { uuid: p.id, ...(p.type === 'vmess' ? { security: p.cipher || 'auto', alter_id: 0 } : p.flow ? { flow: p.flow } : {}) } : { password: p.password, ...(p.type === 'shadowsocks' ? { method: p.cipher } : {}) };
  const tls = p.tls ? { tls: { enabled: true, server_name: p.sni, insecure: p.insecure, ...(p.type === 'hysteria2' ? {} : { utls: { enabled: true, fingerprint: p.fp } }), ...(p.tls === 'reality' ? { reality: { enabled: true, public_key: p.publicKey, short_id: p.shortId } } : {}) } } : {};
  return { type: p.type, tag, server: p.host, server_port: p.port, ...credentials, ...tls, ...transport(p, false) };
}
export function clashProxy(p: ProxyRecord, name: string): JsonObject {
  if (p.type === 'ssh') throw new Error('Clash does not support SSH outbounds.');
  if (p.type === 'wireguard') { const ipv4 = p.addresses?.find(v => !v.includes(':'))?.split('/')[0], ipv6 = p.addresses?.find(v => v.includes(':'))?.split('/')[0]; return { name, type: 'wireguard', server: p.host, port: p.port, ...(ipv4 ? { ip: ipv4 } : {}), ...(ipv6 ? { ipv6 } : {}), 'private-key': p.password, 'public-key': p.publicKey, ...(p.preSharedKey ? { 'pre-shared-key': p.preSharedKey } : {}), mtu: p.mtu, udp: true }; }
  return { name, type: p.type === 'shadowsocks' ? 'ss' : p.type === 'socks' ? 'socks5' : p.type, server: p.host, port: p.port, udp: !['http', 'socks'].includes(p.type), ...(['http', 'socks'].includes(p.type) ? { username: p.username, password: p.password } : ['vless', 'vmess'].includes(p.type) ? { uuid: p.id, ...(p.type === 'vmess' ? { alterId: 0, cipher: p.cipher || 'auto' } : p.flow ? { flow: p.flow } : {}) } : { password: p.password, ...(p.type === 'shadowsocks' ? { cipher: p.cipher } : {}) }), ...(p.tls ? { tls: true, servername: p.sni, 'skip-cert-verify': p.insecure, 'client-fingerprint': p.fp, ...(p.tls === 'reality' ? { 'reality-opts': { 'public-key': p.publicKey, 'short-id': p.shortId } } : {}) } : {}), ...transport(p, true) };
}
export function xrayOutbound(p: ProxyRecord, tag: string): JsonObject {
  if (!['vless', 'vmess', 'trojan', 'shadowsocks', 'http', 'socks'].includes(p.type)) throw new Error('Use a native core for this protocol; it cannot be imported as an Xray outbound here.');
  transport(p, false);
  const server = { address: p.host, port: p.port };
  const settings = ['http', 'socks'].includes(p.type) ? { servers: [{ ...server, users: [{ user: p.username, pass: p.password }] }] } : ['vless', 'vmess'].includes(p.type) ? { vnext: [{ ...server, users: [{ id: p.id, ...(p.type === 'vless' ? { encryption: 'none', ...(p.flow ? { flow: p.flow } : {}) } : { security: p.cipher || 'auto', alterId: 0 }) }] }] } : { servers: [{ ...server, password: p.password, ...(p.type === 'shadowsocks' ? { method: p.cipher } : {}) }] };
  return { protocol: p.type, tag, settings, streamSettings: { network: p.network, security: p.tls || 'none', ...(p.tls === 'reality' ? { realitySettings: { serverName: p.sni, fingerprint: p.fp, publicKey: p.publicKey, shortId: p.shortId } } : p.tls ? { tlsSettings: { serverName: p.sni, allowInsecure: p.insecure, fingerprint: p.fp } } : {}), ...(p.network === 'ws' ? { wsSettings: { path: p.path, headers: p.wsHost ? { Host: p.wsHost } : {} } } : p.network === 'grpc' ? { grpcSettings: { serviceName: p.service } } : p.network === 'httpupgrade' ? { httpupgradeSettings: { path: p.path, host: p.wsHost } } : {}) } };
}
export function subscription(links: string[], format: string, options: Record<string, string | number | boolean> = {}, routing?: 'fallback' | 'balance') {
  if (['v2ray', 'v2box', 'happ'].includes(format)) { const valid = links.filter(l => (format === 'v2box' ? /^(vless|vmess|trojan|ss|hysteria2|http|socks|ssh|wireguard|wg|masterdns|dnstt):\/\// : /^(vless|vmess|trojan|ss|hysteria2|http|socks|wireguard|wg):\/\//).test(l)); if (!valid.length) throw new Error('No shareable compatible proxy links. Open the customer page for native profiles.'); return { body: encode64(valid.join('\n')), type: 'text/plain; charset=utf-8', count: valid.length, excluded: links.length - valid.length }; }
  const errors: string[] = [], proxies: JsonObject[] = [];
  links.forEach((link, index) => { try { const p = parseProxy(link); const name = `${p.name} · ${index + 1}`; proxies.push(format === 'singbox' ? singOutbound(p, name) : clashProxy(p, name)); } catch (e) { errors.push((e as Error).message); } });
  if (!proxies.length) throw new Error(`Unable to export ${format}: ${errors[0] || 'no compatible links'}. Use standard format or adjust the incompatible inbound.`);
  const names = proxies.map(p => String(format === 'singbox' ? p.tag : p.name));
  const port = Number(options.localPort || 2080); if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Local port must be 1024–65535.');
  const automatic = routing && names.length > 1;
  const url = 'https://www.gstatic.com/generate_204';
  const singGroup = automatic
    ? { type: 'urltest', tag: 'BenX', outbounds: names, url, interval: '1m', tolerance: 50 }
    : { type: 'selector', tag: 'BenX', outbounds: names, default: names[0] };
  const clashGroup = automatic
    ? { name: 'BenX', type: routing === 'balance' ? 'load-balance' : 'fallback', ...(routing === 'balance' ? { strategy: 'round-robin' } : {}), proxies: names, url, interval: 60, lazy: false }
    : { name: 'BenX', type: 'select', proxies: names };
  const config = format === 'singbox' ? { log: { level: 'warn' }, dns: { servers: [{ type: 'local', tag: 'local-dns' }, { type: 'udp', tag: 'proxy-dns', server: '1.1.1.1', detour: 'BenX' }], final: 'proxy-dns' }, inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: port }, ...(options.tun === false ? [] : [{ type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'], auto_route: true, strict_route: true }])], endpoints: proxies.filter(p => p.type === 'wireguard'), outbounds: [singGroup, ...proxies.filter(p => p.type !== 'wireguard'), { type: 'direct', tag: 'direct' }], route: { auto_detect_interface: true, default_domain_resolver: 'local-dns', rules: [{ action: 'sniff' }, { protocol: 'dns', action: 'hijack-dns' }], final: 'BenX' } } : { 'mixed-port': port, 'allow-lan': false, mode: 'rule', 'log-level': 'warning', proxies, 'proxy-groups': [clashGroup], rules: ['MATCH,BenX'] };
  return { body: JSON.stringify(config, null, 2), type: 'application/json; charset=utf-8', count: proxies.length, excluded: errors.length };
}
