import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const mimeTypes: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
}

const notFound = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })

function safeFilename(raw: string): string | null {
  let filename = raw
  try {
    // Next normally decodes params once. Decode remaining encoded layers too.
    for (let i = 0; i < 5 && /%[0-9a-f]{2}/i.test(filename); i++) {
      filename = decodeURIComponent(filename)
    }
  } catch {
    return null
  }

  if (
    !filename ||
    filename === '.' ||
    filename === '..' ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('\0') ||
    /%[0-9a-f]{2}/i.test(filename)
  ) {
    return null
  }
  return filename
}

export function parseRange(value: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (!match || (!match[1] && !match[2]) || size === 0) return null

  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix < 1) return null
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }

  const start = Number(match[1])
  const requestedEnd = match[2] ? Number(match[2]) : size - 1
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start >= size ||
    requestedEnd < start
  ) {
    return null
  }
  return { start, end: Math.min(requestedEnd, size - 1) }
}

function streamFile(
  filePath: string,
  range?: { start: number; end: number },
): ReadableStream<Uint8Array> {
  const source = createReadStream(filePath, range)
  const iterator = source[Symbol.asyncIterator]()
  let canceled = false

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next()
        if (canceled) return
        if (result.done) {
          controller.close()
          return
        }

        const chunk = result.value
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      } catch (error) {
        // Cancellation destroys the Node stream and rejects a pending read. The
        // Web stream is already closed in that case, so touching its controller
        // would raise ERR_INVALID_STATE. Real file errors still reach consumers.
        if (!canceled) controller.error(error)
      }
    },
    cancel() {
      canceled = true
      source.destroy()
    },
  })
}

/** Strong validator from size + mtime (same scheme as nginx); changes whenever the file is replaced. */
function entityTag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

function matchesEtag(header: string, etag: string): boolean {
  return header
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === etag)
}

/** RFC 9110 §13.1: If-None-Match takes precedence; If-Modified-Since is used only without it. */
function isNotModified(request: Request, etag: string, mtimeMs: number): boolean {
  const ifNoneMatch = request.headers.get('if-none-match')
  if (ifNoneMatch) return matchesEtag(ifNoneMatch, etag)

  const ifModifiedSince = request.headers.get('if-modified-since')
  if (!ifModifiedSince) return false
  const since = Date.parse(ifModifiedSince)
  return Number.isFinite(since) && Math.floor(mtimeMs / 1000) * 1000 <= since
}

/** If-Range (RFC 9110 §13.1.5): honor Range only when the validator still matches the file. */
function rangeStillValid(request: Request, etag: string, lastModified: string): boolean {
  const ifRange = request.headers.get('if-range')?.trim()
  if (!ifRange) return true
  if (ifRange.startsWith('"')) return ifRange === etag
  return ifRange === lastModified
}

/** Read an uploaded file at request time rather than relying on Next's public-file index. */
export async function serveMediaFile(
  request: Request,
  rawFilename: string,
  mediaRoot: string,
): Promise<Response> {
  const filename = safeFilename(rawFilename)
  if (!filename) return notFound()

  const root = path.resolve(mediaRoot)
  const filePath = path.resolve(root, filename)
  const relative = path.relative(root, filePath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return notFound()

  try {
    // Reject symlinks pointing outside the volume as well as lexical traversal.
    const [realRoot, realFile, fileStats] = await Promise.all([
      realpath(root),
      realpath(filePath),
      stat(filePath),
    ])
    const realRelative = path.relative(realRoot, realFile)
    if (
      !realRelative ||
      realRelative.startsWith('..') ||
      path.isAbsolute(realRelative) ||
      !fileStats.isFile()
    ) {
      return notFound()
    }

    const mimeType = mimeTypes[path.extname(filename).toLowerCase()] || 'application/octet-stream'
    const headers = new Headers({
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=300',
      'Content-Type': mimeType,
      'X-Content-Type-Options': 'nosniff',
    })
    if (mimeType === 'image/svg+xml') headers.set('Content-Security-Policy', "script-src 'none'")
    if (mimeType === 'application/octet-stream') headers.set('Content-Disposition', 'attachment')

    // Validators let browsers revalidate after max-age with a bodyless 304
    // instead of downloading the whole file (videos are many megabytes).
    const etag = entityTag(fileStats.size, fileStats.mtimeMs)
    const lastModified = new Date(fileStats.mtimeMs).toUTCString()
    headers.set('ETag', etag)
    headers.set('Last-Modified', lastModified)
    if (isNotModified(request, etag, fileStats.mtimeMs)) {
      headers.delete('Accept-Ranges')
      return new Response(null, { status: 304, headers })
    }

    const rangeHeader =
      request.method === 'GET' && rangeStillValid(request, etag, lastModified)
        ? request.headers.get('range')
        : null
    const range = rangeHeader ? parseRange(rangeHeader, fileStats.size) : null
    if (rangeHeader && !range) {
      headers.set('Content-Range', `bytes */${fileStats.size}`)
      return new Response(null, { status: 416, headers })
    }

    const start = range?.start ?? 0
    const end = range?.end ?? fileStats.size - 1
    headers.set('Content-Length', String(range ? end - start + 1 : fileStats.size))
    if (range) headers.set('Content-Range', `bytes ${start}-${end}/${fileStats.size}`)

    if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
    return new Response(streamFile(realFile, range ? { start, end } : undefined), {
      status: range ? 206 : 200,
      headers,
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return notFound()
    throw error
  }
}
