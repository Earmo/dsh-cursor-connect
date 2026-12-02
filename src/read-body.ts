/**
 * 读取有上限的 HTTP 请求体，并在结束、失败和超限时卸下监听。
 *
 * 对话端点和 MCP 桥共用。超限时暂停套接字并拒绝，调用方负责销毁连接。
 *
 * @module dsh-cursor-connect/read-body
 */

import type { IncomingMessage } from 'node:http'

export function readHttpBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('close', onClose)
      if (error === undefined) resolve(Buffer.concat(chunks).toString('utf8'))
      else reject(error)
    }
    const onClose = (): void => {
      if (settled) return
      if (req.readableEnded) finish()
      else finish(new Error('request closed'))
    }
    const onData = (chunk: Buffer): void => {
      size += chunk.length
      if (size > limit) {
        req.pause()
        finish(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = (): void => finish()
    const onError = (error: Error): void => finish(error)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('close', onClose)
  })
}
