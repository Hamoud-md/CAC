import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { getPayload } from 'payload'
import sharp from 'sharp'
import config from '../src/payload.config'
import { cloudinaryMediaAdapter, serveCloudinaryMedia, uploadCloudinaryImage } from '../src/utilities/cloudinaryMedia'

assert.match(process.env.MEDIA_CLOUDINARY_NAMESPACE ?? '', /^(mbi|cac)-disposable-[a-f0-9]+$/)
assert.match(process.env.DATABASE_URL ?? '', /^file:/)
const payload = await getPayload({ config })
const context = { disableRevalidate: true }
const docs: (number | string)[] = []
const localImages = async () => (await readdir('public/media').catch(() => [] as string[])).sort()
const before = await localImages()

function image() {
  const color = randomBytes(3).toString('hex')
  return sharp({ create: { width: 1600, height: 1000, channels: 3, background: `#${color}` } }).png().toBuffer()
}

const request = (method = 'GET', headers?: HeadersInit) => new Request('https://example.test/media-runtime/example', { method, headers })
try {
  const incoming = await image()
  let doc = await payload.create({ collection: 'media', data: { alt: 'Disposable integration image' },
    file: { data: incoming, mimetype: 'image/png', name: 'canary.png', size: incoming.length }, context })
  docs.push(doc.id)
  assert.ok(doc.filename)
  const originalName = doc.filename
  const response = await serveCloudinaryMedia(request(), originalName)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  const actual = Buffer.from(await response.arrayBuffer())
  assert.equal((await sharp(actual).metadata()).width, 1600)
  const thumbnailName = doc.sizes?.thumbnail?.filename
  assert.ok(thumbnailName, 'Payload must write a derived image')
  const thumbnail = await serveCloudinaryMedia(request(), thumbnailName)
  assert.equal(thumbnail.status, 200)
  assert.equal((await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).width, 300)
  const head = await serveCloudinaryMedia(request('HEAD'), originalName)
  assert.equal(head.status, 200)
  assert.equal(Number(head.headers.get('content-length')), actual.length)
  const partial = await serveCloudinaryMedia(request('GET', { Range: 'bytes=0-7' }), originalName)
  assert.equal(partial.status, 206)
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), actual.subarray(0, 8))
  const updated = await image()
  doc = await payload.update({ id: doc.id, collection: 'media', data: { alt: 'Replacement' },
    file: { data: updated, mimetype: 'image/png', name: 'canary.png', size: updated.length }, context })
  assert.ok(doc.filename)
  assert.notEqual(doc.filename, originalName)
  const cloud = await serveCloudinaryMedia(request(), doc.filename)
  assert.equal(cloud.status, 200)
  assert.notDeepEqual(Buffer.from(await cloud.arrayBuffer()), actual)
  assert.deepEqual(await localImages(), before)
  await payload.delete({ collection: 'media', id: doc.id, context })
  docs.pop()
  if (process.argv.includes('--large')) {
    const filename = 'disposable-large.png'
    const media = payload.collections.media.config
    const req = { payload } as Parameters<ReturnType<typeof cloudinaryMediaAdapter>['handleDelete']>[0]['req']
    const adapter = cloudinaryMediaAdapter({ collection: media })
    const full = await sharp(randomBytes(2000 * 2000 * 3), { raw: { width: 2000, height: 2000, channels: 3 } }).png().toBuffer()
    assert.ok(full.length > 10 * 1024 * 1024)
    try {
      await uploadCloudinaryImage(filename, full)
      const head = await serveCloudinaryMedia(request('HEAD'), filename)
      assert.equal(head.status, 200)
      assert.equal(Number(head.headers.get('content-length')), full.length)
      const body = await serveCloudinaryMedia(request(), filename)
      assert.deepEqual(Buffer.from(await body.arrayBuffer()), full)
      const start = 8 * 1024 * 1024 - 32
      const end = start + 96
      const partial = await serveCloudinaryMedia(request('GET', { Range: `bytes=${start}-${end}` }), filename)
      assert.equal(partial.status, 206)
      assert.deepEqual(Buffer.from(await partial.arrayBuffer()), full.subarray(start, end + 1))
      assert.deepEqual(await localImages(), before)
      console.log('Verified large upload and range across Cloudinary objects with no local image writes')
    } finally {
      await adapter.handleDelete({ collection: media, filename, doc: { id: 'canary' }, req })
    }
  }
  console.log('Verified Payload create, read, HEAD, range, replacement, delete and no local image writes')
} finally {
  for (const id of docs) await payload.delete({ collection: 'media', id, context })
  await payload.destroy()
}
