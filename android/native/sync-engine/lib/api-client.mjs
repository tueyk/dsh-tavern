import http from 'node:http'
import https from 'node:https'
import { ApiError, SyncError } from './errors.mjs'

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

export class ApiClient {
  constructor({ baseUrl, token, timeoutMs = 120_000, maxResponseBytes = MAX_RESPONSE_BYTES }) {
    if (typeof baseUrl !== 'string' || !baseUrl) throw new TypeError('baseUrl is required')
    if (typeof token !== 'string' || !token) throw new TypeError('token is required')
    let parsed
    try { parsed = new URL(baseUrl) } catch { throw new TypeError('invalid baseUrl') }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new TypeError('unsupported baseUrl protocol')
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.token = token
    this.timeoutMs = timeoutMs
    this.maxResponseBytes = maxResponseBytes
    this.transport = parsed.protocol === 'https:' ? https : http
    this.agent = new this.transport.Agent({ keepAlive: true, maxSockets: 8 })
  }

  close() {
    this.agent.destroy()
  }

  async request(method, path, {
    body, json, headers = {}, acceptStatuses = [200],
    timeoutMs = this.timeoutMs, maxResponseBytes = this.maxResponseBytes,
  } = {}) {
    let payload
    const allHeaders = { ...headers }
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json), 'utf8')
      allHeaders['Content-Type'] = 'application/json; charset=utf-8'
    } else if (body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(body)
    }
    if (payload !== undefined) allHeaders['Content-Length'] = String(payload.length)
    allHeaders['Authorization'] = `Bearer ${this.token}`
    allHeaders['Accept'] = 'application/json, application/octet-stream'
    if (!path.startsWith('/')) throw new TypeError('path must start with /')
    const url = this.baseUrl + path

    const response = await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        fn(value)
      }
      let req
      try {
        req = this.transport.request(url, {
          method, headers: allHeaders, agent: this.agent,
        }, res => {
          const declared = Number(res.headers['content-length'])
          if (Number.isFinite(declared) && declared > maxResponseBytes) {
            res.destroy()
            finish(reject, new SyncError('RESPONSE_TOO_LARGE', '服务端响应超过大小上限'))
            return
          }
          const parts = []
          let size = 0
          res.on('data', chunk => {
            size += chunk.length
            if (size > maxResponseBytes) {
              res.destroy()
              finish(reject, new SyncError('RESPONSE_TOO_LARGE', '服务端响应超过大小上限'))
              return
            }
            parts.push(chunk)
          })
          res.on('end', () => finish(resolve, {
            status: res.statusCode, headers: res.headers, body: Buffer.concat(parts),
          }))
          res.on('error', error => finish(reject, error))
        })
      } catch (error) {
        finish(reject, error)
        return
      }
      req.setTimeout(timeoutMs, () => {
        req.destroy(new SyncError('NETWORK_TIMEOUT', '网络请求超时'))
      })
      req.on('error', error => finish(reject, error))
      if (payload !== undefined) req.write(payload)
      req.end()
    }).catch(error => {
      if (error instanceof SyncError) throw error
      throw new SyncError('NETWORK_ERROR', `网络请求失败：${error?.code || error?.message || 'unknown'}`)
    })

    if (!acceptStatuses.includes(response.status)) {
      let code = `HTTP_${response.status}`
      let message = `服务端返回 ${response.status}`
      let details
      try {
        const parsed = JSON.parse(response.body.toString('utf8'))
        if (parsed?.error) {
          code = parsed.error.code || code
          message = parsed.error.message || message
          details = parsed.error
        }
      } catch { /* keep HTTP error */ }
      throw new ApiError(response.status, code, message, details)
    }
    return response
  }

  _jsonBody(response, codeIfInvalid = 'INVALID_RESPONSE') {
    try {
      return JSON.parse(response.body.toString('utf8'))
    } catch {
      throw new SyncError(codeIfInvalid, '服务端响应不是有效 JSON')
    }
  }

  async getMeta() {
    const response = await this.request('GET', '/v1/meta')
    return this._jsonBody(response)
  }

  async getVault() {
    const response = await this.request('GET', '/v1/vault', { acceptStatuses: [200, 404] })
    if (response.status === 404) return null
    const body = this._jsonBody(response)
    if (!body?.vault) throw new SyncError('INVALID_RESPONSE', 'vault 响应缺少记录')
    return body.vault
  }

  async putVault(record) {
    const response = await this.request('PUT', '/v1/vault', { json: record, acceptStatuses: [201] })
    const body = this._jsonBody(response)
    return body.vault
  }

  async putChunk(chunkId, data) {
    const response = await this.request('PUT', `/v1/chunks/${chunkId}`, {
      body: data, acceptStatuses: [200, 201], headers: { 'Content-Type': 'application/octet-stream' },
    })
    return response.status === 201
  }

  async getChunk(chunkId) {
    const response = await this.request('GET', `/v1/chunks/${chunkId}`, { acceptStatuses: [200, 404] })
    if (response.status === 404) return null
    return response.body
  }

  async presentChunks(ids) {
    const out = []
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const batch = ids.slice(offset, offset + 1000)
      if (batch.length === 0) continue
      const response = await this.request('POST', '/v1/chunks/present', {
        json: { ids: batch }, acceptStatuses: [200],
      })
      const body = this._jsonBody(response)
      if (!Array.isArray(body.present)) throw new SyncError('INVALID_RESPONSE', 'present 响应无效')
      out.push(...body.present)
    }
    return out
  }

  async putManifest(digest, data) {
    const response = await this.request('PUT', `/v1/manifests/${digest}`, {
      body: data, acceptStatuses: [200, 201], headers: { 'Content-Type': 'application/octet-stream' },
    })
    return response.status === 201
  }

  async listSnapshots() {
    const response = await this.request('GET', '/v1/snapshots')
    const body = this._jsonBody(response)
    if (!Array.isArray(body.snapshots)) throw new SyncError('INVALID_RESPONSE', '快照列表响应无效')
    return body.snapshots
  }

  async getSnapshotManifest(snapshotId) {
    const response = await this.request('GET', `/v1/snapshots/${snapshotId}/manifest`, { acceptStatuses: [200] })
    return response.body
  }

  async commitSnapshot(payload) {
    const response = await this.request('POST', '/v1/snapshots', { json: payload, acceptStatuses: [200] })
    return this._jsonBody(response)
  }
}
