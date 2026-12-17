export type TunnelMethod = 'backhaul-tcp' | 'backhaul-tcpmux' | 'backhaul-ws' | 'wireguard' | 'ssh-direct' | 'ssh-reverse' | 'gre' | 'ipip' | 'frp-tls' | 'frp-wss' | 'phormal-relay' | 'hedioum';
export const tunnelCatalog: Array<{ id: TunnelMethod; name: string; detail: string; speed: number; dpi: number; exposure: 'High' | 'Medium' | 'Unknown'; confidence: 'Medium' | 'Low'; transport: string; link: string }> = [
  ...(['tcp','tcpmux','ws'] as const).map(transport=>({id:`backhaul-${transport}` as TunnelMethod,name:`Backhaul reverse · ${transport.toUpperCase()}`,detail:'Authenticated reverse forwarding with automatic reconnect. Transport does not encrypt payloads; use TLS in the forwarded inbound. TCP multiplexing reduces pooled sockets; WS needs WebSocket reachability.',speed:transport==='tcp'?4:3,dpi:transport==='ws'?2:1,exposure:'High' as const,confidence:'Low' as const,transport:transport==='ws'?'WebSocket':'TCP',link:'https://github.com/Musixal/Backhaul'})),
  { id: 'wireguard', name: 'WireGuard site-to-site', detail: 'Encrypted private network. Needs UDP reachability; its handshake is recognizable.', speed: 5, dpi: 1, exposure: 'High', confidence: 'Medium', transport: 'UDP', link: 'https://www.wireguard.com/protocol/' },
  { id: 'ssh-direct', name: 'SSH direct forwarding', detail: 'Source loopback port reaches a service on the target over pinned SSH.', speed: 3, dpi: 2, exposure: 'High', confidence: 'Medium', transport: 'TCP', link: 'https://www.openssh.com/manual.html' },
  { id: 'ssh-reverse', name: 'SSH reverse forwarding', detail: 'Source initiates; a target loopback port reaches the source service.', speed: 3, dpi: 2, exposure: 'High', confidence: 'Medium', transport: 'TCP', link: 'https://www.openssh.com/manual.html' },
  { id: 'gre', name: 'GRE private link', detail: 'Fast kernel IPv4 tunnel. Protocol 47 must pass. Payload is unencrypted; no camouflage.', speed: 5, dpi: 1, exposure: 'High', confidence: 'Medium', transport: 'IP protocol 47', link: 'https://man7.org/linux/man-pages/man8/ip-tunnel.8.html' },
  { id: 'ipip', name: 'IP-in-IP private link', detail: 'Simple kernel IPv4 encapsulation. Protocol 4 must pass; use encryption above it.', speed: 5, dpi: 1, exposure: 'High', confidence: 'Medium', transport: 'IP protocol 4', link: 'https://man7.org/linux/man-pages/man8/ip-tunnel.8.html' },
  { id: 'frp-tls', name: 'FRP reverse · TLS', detail: 'Authenticated reverse forwarding with verified TLS. Reconnects automatically.', speed: 4, dpi: 2, exposure: 'Medium', confidence: 'Medium', transport: 'TCP + TLS', link: 'https://gofrp.org/en/docs/features/common/network/network/' },
  { id: 'frp-wss', name: 'FRP reverse · WSS', detail: 'Reverse forwarding over TLS WebSocket. A dedicated endpoint, not a guaranteed CDN bypass.', speed: 3, dpi: 3, exposure: 'Medium', confidence: 'Medium', transport: 'WebSocket + TLS', link: 'https://gofrp.org/en/docs/features/common/network/network/' },
  { id: 'phormal-relay', name: 'Phormal Relay', detail: 'The Phormal Hysteria 2 + Salamander recipe, isolated per tunnel with pinned certificates. Requires UDP.', speed: 4, dpi: 3, exposure: 'Unknown', confidence: 'Low', transport: 'Obfuscated QUIC', link: 'https://github.com/Schmi7zz/Phormal' },
  { id: 'hedioum', name: 'Hedioum Pool Tunnel', detail: 'Adaptive connection pool with SSH or TLS mimicry and a private SOCKS5 egress. Experimental adapter.', speed: 4, dpi: 4, exposure: 'Unknown', confidence: 'Low', transport: 'Mimicked TCP pool', link: 'https://github.com/hedioum/Hedioum-Pool-Tunnel' },
];
export const privateLink = (method: string) => ['wireguard', 'gre', 'ipip'].includes(method);
// Legacy adapters remain readable/removable for existing deployments. New setup is curated.
export const supportedTunnelMethods: TunnelMethod[] = ['wireguard', 'ssh-direct', 'ssh-reverse', 'frp-tls', 'frp-wss'];
export const supportedTunnels = tunnelCatalog.filter(m => supportedTunnelMethods.includes(m.id));
export interface TunnelTestResult { method: TunnelMethod; state: 'passed' | 'failed' | 'unsupported'; message: string; latencyMs?: number; jitterMs?: number; lossPercent?: number; uploadMbps?: number; downloadMbps?: number; bytes?: number; durationMs?: number; testedAt: number; scope: string; cleanup?: string }

type Pair = { sourceId: string; targetId: string; method: TunnelMethod; port: number; listenPort: number; subnet: string };
export function tunnelPort(method: TunnelMethod) { return method === 'wireguard' ? 51830 : method.startsWith('ssh-') ? 2223 : 8443; }
export function tunnelSockets(tunnel: Pair) {
  const { sourceId, targetId, method, port, listenPort } = tunnel;
  if (method === 'wireguard') return [sourceId, targetId].map(id => ({ id, port, protocol: 'UDP' }));
  if (privateLink(method)) return [];
  return [{ id: targetId, port, protocol: method === 'phormal-relay' ? 'UDP' : 'TCP' },
    { id: method === 'ssh-direct' ? sourceId : targetId, port: listenPort, protocol: 'TCP' }];
}
export function tunnelConflict(tunnel: Pair, others: Pair[]) {
  const sockets = tunnelSockets(tunnel), used = others.flatMap(tunnelSockets);
  if (privateLink(tunnel.method) && others.some(p => privateLink(p.method) && p.subnet === tunnel.subnet && [p.sourceId, p.targetId].some(id => id === tunnel.sourceId || id === tunnel.targetId))) return 'subnet';
  for (const socket of sockets) {
    if (used.some(s => s.id === socket.id && s.port === socket.port && s.protocol === socket.protocol)) return 'port';
    used.push(socket);
  }
  return '';
}

export function tunnelEndpoint(server?: { url: string; public_host?: string }) {
  if (server?.public_host) return server.public_host;
  if (!server?.url?.startsWith('ssh://')) return '';
  try { return new URL(server.url).hostname.replace(/^\[|\]$/g, ''); } catch { return ''; }
}
