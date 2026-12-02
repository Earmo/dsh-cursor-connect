import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'

export function sendLoopback(port: number, options: {
  path: string
  method: string
  origin?: string
  headers?: Record<string, string | string[]>
  body?: string
}): Promise<{ status: number, body: string, headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers = { ...options.headers }
    if (options.origin !== undefined) headers.origin = options.origin
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: options.path,
      method: options.method,
      headers,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers })
      })
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}
