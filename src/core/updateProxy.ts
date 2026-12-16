export type UpdateProxy = { mode: 'system' | 'direct' } | { mode: 'manual'; address: string };

export function normalizeUpdateProxy(proxy: UpdateProxy): UpdateProxy {
  if (proxy?.mode === 'system' || proxy?.mode === 'direct') return { mode: proxy.mode };
  if (proxy?.mode !== 'manual' || typeof proxy.address !== 'string') throw new Error('请选择更新连接方式。');
  const address = proxy.address.trim();
  if (address.includes('@')) throw new Error('代理地址不能包含用户名或密码。');
  const parts = /^(?:(https?|socks5):\/\/)?([a-z0-9.-]+|\[[\da-f:.]+\]):(\d{1,5})\/?$/i.exec(address);
  const invalid = '请输入 HTTP、HTTPS 或 SOCKS5 代理地址和端口，例如 http://127.0.0.1:7890。';
  if (!parts || !Number(parts[3]) || Number(parts[3]) > 65535) throw new Error(invalid);
  const [, protocol = 'http', host, port] = parts;
  const url = URL.parse('http://' + host);
  if (!url || !url.hostname || host.includes('..') || host.startsWith('.')) throw new Error(invalid);
  return { mode: 'manual', address: protocol.toLowerCase() + '://' + url.hostname + ':' + Number(port) };
}
