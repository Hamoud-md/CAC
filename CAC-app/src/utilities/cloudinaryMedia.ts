import type { Adapter } from '@payloadcms/plugin-cloud-storage/types'
import { v2 as cloudinary } from 'cloudinary'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { serveMediaFile } from './serveMediaFile'

const imageTypes: Record<string, string> = {
  '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
}
const videoExtensions = new Set(['.mp4', '.webm'])
const mediaRoot = path.resolve(process.cwd(), 'public/media')
const requestHeaders = ['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since']
const responseHeaders = ['accept-ranges', 'cache-control', 'content-length', 'content-range', 'etag', 'last-modified']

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

export async function uploadCloudinaryImage(filename: string, bytes: Buffer) {
  const { namespace, options } = credentials()
  const key = assetKey(filename, namespace)
  const checksum = createHash('sha256').update(bytes).digest('hex')
  const result = await new Promise<Awaited<ReturnType<typeof cloudinary.uploader.upload>>>((resolve, reject) => {
    const upload = cloudinary.uploader.upload_chunked_stream({ ...options, public_id: key, overwrite: false,
      context: { filename_b64: Buffer.from(filename).toString('base64url'), sha256: checksum },
      chunk_size: 8 * 1024 * 1024 }, (error, result) => {
      if (error) reject(new Error('Cloudinary image upload failed'))
      else if (result && result.done !== false) resolve(result)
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

export async function serveCloudinaryMedia(request: Request, filename: string) {
  const mediaType = imageTypes[path.extname(filename).toLowerCase()]
  if (!mediaType || !cloudinaryMediaEnabled()) return serveMediaFile(request, filename, mediaRoot)
  const { namespace, options } = credentials()
  const url = cloudinary.url(assetKey(filename, namespace), { ...options, secure: true, force_version: false })
  const headers = new Headers()
  for (const name of requestHeaders) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  const response = await fetch(url, { method: request.method, headers, cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (response.status === 404) {
    await response.body?.cancel()
    if (process.env.MEDIA_CLOUDINARY_ALLOW_LOCAL === '1') return serveMediaFile(request, filename, mediaRoot)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  }
  const servedHeaders = new Headers({ 'Content-Type': mediaType, 'X-Content-Type-Options': 'nosniff' })
  if (mediaType === 'image/svg+xml') {
    servedHeaders.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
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
      const result = await cloudinary.uploader.destroy(assetKey(filename, namespace), { ...options, invalidate: true })
      if (!['ok', 'not found'].includes(result.result)) throw new Error('Cloudinary image deletion failed')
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
