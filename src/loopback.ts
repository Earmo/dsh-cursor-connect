/**
 * 回环地址判断，对话端点和 MCP 桥共用。
 *
 * @module dsh-cursor-connect/loopback
 */

/** 连接对端必须是回环。IPv4、IPv4 映射和 IPv6 回环都算。 */
export function remoteIsLoopback(address: string | undefined): boolean {
  if (address === undefined || address === '') return false
  if (address === '::ffff:127.0.0.1') return true
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
  return bare === '127.0.0.1' || bare === '::1'
}

/** Host 必须写成 127.0.0.1 加端口。localhost 不算。 */
export function loopbackHostHeader(host: string | undefined): boolean {
  return host !== undefined && /^127\.0\.0\.1:\d+$/.test(host)
}

/** 没有 Origin 的本机客户端放行。带了 Origin 就必须是回环主机名。 */
export function loopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}
