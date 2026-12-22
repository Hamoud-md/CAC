import type { Adapter } from '@payloadcms/plugin-cloud-storage/types'
import { v2 as cloudinary } from 'cloudinary'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { parseRange, serveMediaFile } from './serveMediaFile'

const imageTypes: Record<string, string> = {
  '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
}
const videoExtensions = new Set(['.mp4', '.webm'])
const mediaRoot = path.resolve(process.cwd(), 'public/media')
const requestHeaders = ['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since']
const responseHeaders = ['accept-ranges', 'cache-control', 'content-length', 'content-range', 'etag', 'last-modified']
const partSize = 8 * 1024 * 1024
const maxUpload = 100 * 1024 * 1024
const shaPattern = /^[0-9a-f]{64}$/
type ImageParts = { bytes: number; sha256: string; parts: string[] }

export const cloudinaryMediaEnabled = () => Boolean(process.env.MEDIA_CLOUDINARY_URL_FILE)
export const isCloudinaryImage = (filename: string) => Boolean(imageTypes[path.extname(filename).toLowerCase()])

export function uniqueCloudinaryImageName(filename: string) {
  return `${randomUUID()}${path.extname(filename).toLowerCase()}`
}

function configuration() {
  const file = process.env.MEDIA_CLOUDINARY_URL_FILE
  const namespace = process.env.MEDIA_CLOUDINARY_NAMESPACE
  if (!file || !namespace || !/^(?:mbi|cac)-[a-z0-9-]+$/.test(namespace)) {
    throw new Error('Cloudinary image storage is not configured')
  }
  const url = new URL(readFileSync(file, 'utf8').trim())
  if (url.protocol !== 'cloudinary:' || !/^[a-z0-9-]+$/.test(url.hostname) || !url.username || !url.password) {
    throw new Error('Invalid Cloudinary image storage credentials')
  }
  return { cloud_name: url.hostname, api_key: decodeURIComponent(url.username),
    api_secret: decodeURIComponent(url.password), namespace }
}

function assetKey(filename: string, namespace: string) {
  return `${namespace}/${createHash('sha256').update(filename).digest('hex')}${path.extname(filename).toLowerCase()}`
}

function credentials() {
  const { namespace, ...options } = configuration()
  return { namespace, options: { ...options, resource_type: 'raw' as const, type: 'upload' as const, timeout: 60_000 } }
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const partKey = (key: string, checksum: string, index: number) => `${key}.parts/${checksum}/${index}.part`
const deliveryURL = (key: string, cloudName: string) => cloudinary.url(key, {
  cloud_name: cloudName, resource_type: 'raw', type: 'upload', secure: true, force_version: false,
})

async function uploadObject(key: string, bytes: Buffer, context: Record<string, string>,
  storage: ReturnType<typeof credentials>) {
  const { namespace, options } = storage
  const checksum = sha(bytes)
  const result = await new Promise<Awaited<ReturnType<typeof cloudinary.uploader.upload>>>((resolve, reject) => {
    const upload = cloudinary.uploader.upload_stream({ ...options, public_id: key, overwrite: false, context }, (error, result) => {
      if (error) reject(new Error(`Cloudinary image upload failed${error.http_code ? ` (HTTP ${error.http_code})` : ''}`))
      else if (result) resolve(result)
      else reject(new Error('Cloudinary returned no upload result'))
    })
    upload.once('error', () => reject(new Error('Cloudinary image upload stream failed')))
    upload.end(bytes)
  })
  const { cloud_name } = options
  const url = new URL(result.secure_url)
  if (result.public_id !== key || url.origin !== 'https://res.cloudinary.com' ||
      !url.pathname.match(new RegExp(`^/${cloud_name}/raw/upload/(?:v[0-9]+/)?${namespace}/`))) {
    throw new Error('Cloudinary returned an unexpected image identity')
  }
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000) })
  if (!response.ok || !response.body) throw new Error('Cloudinary image was uploaded but could not be verified')
  const digest = createHash('sha256')
  const reader = response.body.getReader()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    digest.update(chunk.value)
  }
  if (digest.digest('hex') !== checksum) {
    throw new Error('Cloudinary image differs from the uploaded bytes')
  }
  return result
}

export async function uploadCloudinaryImage(filename: string, bytes: Buffer) {
  if (bytes.length > maxUpload) throw new Error('Image exceeds the maximum upload size')
  const storage = credentials()
  const key = assetKey(filename, storage.namespace)
  const checksum = sha(bytes)
  const context = { filename_b64: Buffer.from(filename).toString('base64url'), sha256: checksum }
  if (bytes.length <= partSize) return uploadObject(key, bytes, context, storage)
  const manifest: ImageParts = { bytes: bytes.length, sha256: checksum, parts: [] }
  const attempted = []
  const manifestKey = `${key}.parts.json`
  try {
    for (let offset = 0; offset < bytes.length; offset += partSize) {
      const part = bytes.subarray(offset, offset + partSize)
      const object = partKey(key, checksum, manifest.parts.length)
      attempted.push(object)
      await uploadObject(object, part, { kind: 'image_part' }, storage)
      manifest.parts.push(sha(part))
    }
    attempted.push(manifestKey)
    return await uploadObject(manifestKey, Buffer.from(JSON.stringify(manifest)),
      { ...context, kind: 'image_manifest', image_bytes: String(bytes.length) }, storage)
  } catch (error) {
    await Promise.allSettled(attempted.reverse().map((object) =>
      cloudinary.uploader.destroy(object, { ...storage.options, invalidate: true })))
    throw error
  }
}

async function getParts(key: string, cloudName: string): Promise<ImageParts | null> {
  const response = await fetch(deliveryURL(`${key}.parts.json`, cloudName), {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Cloudinary image manifest could not be retrieved')
  const manifest = await response.json() as Partial<ImageParts>
  if (!Number.isSafeInteger(manifest.bytes) || !manifest.bytes || manifest.bytes <= partSize || manifest.bytes > maxUpload ||
      !manifest.sha256 || !shaPattern.test(manifest.sha256) || !Array.isArray(manifest.parts) ||
      manifest.parts.length !== Math.ceil(manifest.bytes / partSize) ||
      !manifest.parts.every((part) => typeof part === 'string' && shaPattern.test(part))) {
    throw new Error('Invalid Cloudinary image manifest')
  }
  return manifest as ImageParts
}

function serveParts(request: Request, key: string, manifest: ImageParts, cloudName: string, headers: Headers) {
  const etag = `"${manifest.sha256}"`
  const conditional = request.headers.get('if-none-match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''))
  headers.set('ETag', etag)
  headers.set('Accept-Ranges', 'bytes')
  headers.set('Cache-Control', 'public, max-age=300')
  if (conditional?.includes('*') || conditional?.includes(etag)) return new Response(null, { status: 304, headers })
  const requested = request.method === 'GET' && (!request.headers.has('if-range') || request.headers.get('if-range') === etag)
    ? request.headers.get('range') : null
  const range = requested ? parseRange(requested, manifest.bytes) : null
  if (requested && !range) {
    headers.set('Content-Range', `bytes */${manifest.bytes}`)
    return new Response(null, { status: 416, headers })
  }
  const start = range?.start ?? 0
  const end = range?.end ?? manifest.bytes - 1
  headers.set('Content-Length', String(end - start + 1))
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${manifest.bytes}`)
  if (request.method === 'HEAD') return new Response(null, { headers })
  let index = Math.floor(start / partSize)
  const final = Math.floor(end / partSize)
  const cancellation = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const response = await fetch(deliveryURL(partKey(key, manifest.sha256, index), cloudName), {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(25_000)]),
        })
        if (!response.ok) throw new Error('Cloudinary image part could not be retrieved')
        const part = new Uint8Array(await response.arrayBuffer())
        const offset = index * partSize
        if (part.byteLength !== Math.min(partSize, manifest.bytes - offset) || sha(part) !== manifest.parts[index]) {
          throw new Error('Cloudinary image part did not pass verification')
        }
        if (cancellation.signal.aborted) return
        controller.enqueue(part.subarray(Math.max(start - offset, 0), Math.min(end - offset + 1, part.byteLength)))
        if (index === final) controller.close()
        index += 1
      } catch (error) {
        if (!cancellation.signal.aborted) controller.error(error)
      }
    },
    cancel: () => cancellation.abort(),
  })
  return new Response(stream, { status: range ? 206 : 200, headers })
}

export async function serveCloudinaryMedia(request: Request, filename: string) {
  const mediaType = imageTypes[path.extname(filename).toLowerCase()]
  if (!mediaType || !cloudinaryMediaEnabled()) return serveMediaFile(request, filename, mediaRoot)
  const { namespace, options } = credentials()
  const key = assetKey(filename, namespace)
  const url = deliveryURL(key, options.cloud_name)
  const headers = new Headers()
  for (const name of requestHeaders) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  const response = await fetch(url, { method: request.method, headers, cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(15_000) })
  const servedHeaders = new Headers({ 'Content-Type': mediaType, 'X-Content-Type-Options': 'nosniff' })
  if (mediaType === 'image/svg+xml') {
    servedHeaders.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
  }
  if (response.status === 404) {
    await response.body?.cancel()
    const parts = await getParts(key, options.cloud_name)
    if (parts) return serveParts(request, key, parts, options.cloud_name, servedHeaders)
    if (process.env.MEDIA_CLOUDINARY_ALLOW_LOCAL === '1') return serveMediaFile(request, filename, mediaRoot)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  }
  for (const name of responseHeaders) {
    const value = response.headers.get(name)
    if (value) servedHeaders.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers: servedHeaders })
}

export const cloudinaryMediaAdapter: Adapter = () => ({
  name: 'Cloudinary images and local videos',
  async handleUpload({ file }) {
    if (file.filename !== path.basename(file.filename) || file.filename.includes('\\')) throw new Error('Invalid filename')
    const bytes = file.tempFilePath ? await readFile(file.tempFilePath) : file.buffer
    if (imageTypes[path.extname(file.filename).toLowerCase()]) {
      await uploadCloudinaryImage(file.filename, bytes)
      return
    }
    if (!videoExtensions.has(path.extname(file.filename).toLowerCase())) throw new Error('Unsupported media upload')
    await mkdir(mediaRoot, { recursive: true })
    const temporary = path.join(mediaRoot, `.${randomUUID()}.upload`)
    try {
      await writeFile(temporary, bytes, { flag: 'wx' })
      await rename(temporary, path.join(mediaRoot, file.filename))
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
  },
  async handleDelete({ filename }) {
    if (filename !== path.basename(filename) || filename.includes('\\')) throw new Error('Invalid filename')
    if (imageTypes[path.extname(filename).toLowerCase()]) {
      const { namespace, options } = credentials()
      const key = assetKey(filename, namespace)
      const result = await cloudinary.uploader.destroy(key, { ...options, invalidate: true })
      if (!['ok', 'not found'].includes(result.result)) throw new Error('Cloudinary image deletion failed')
      if (result.result === 'not found') {
        const parts = await getParts(key, options.cloud_name)
        if (parts) {
          const deleted = await cloudinary.uploader.destroy(`${key}.parts.json`, { ...options, invalidate: true })
          if (!['ok', 'not found'].includes(deleted.result)) throw new Error('Cloudinary image manifest deletion failed')
          for (let index = 0; index < parts.parts.length; index++) {
            const part = await cloudinary.uploader.destroy(partKey(key, parts.sha256, index), { ...options, invalidate: true })
            if (!['ok', 'not found'].includes(part.result)) throw new Error('Cloudinary image part deletion failed')
          }
        }
      }
    }
    if (videoExtensions.has(path.extname(filename).toLowerCase()) || process.env.MEDIA_CLOUDINARY_ALLOW_LOCAL === '1') {
      await unlink(path.join(mediaRoot, filename)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
  },
  staticHandler(request, { params }) {
    const fileRequest = new Request(request.url ?? 'http://localhost/', {
      method: request.method ?? 'GET', headers: request.headers,
    })
    return serveCloudinaryMedia(fileRequest, params.filename)
  },
})
