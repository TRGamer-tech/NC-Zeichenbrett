// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// The drawing and the original picture inside PNG, JPEG and WebP files
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { crc32, fingerprint, isAnimated, readStored, typeOf, visibleSize, writeStored } from '../src/editor/imagefile.js'

const u32 = (n) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255]
const text = (s) => [...Buffer.from(s, 'latin1')]
const chunk = (type, data) => [...u32(data.length), ...text(type), ...data, ...u32(crc32([Uint8Array.from([...text(type), ...data])]))]
const png = (gray, ...extra) => Uint8Array.from([0x89, ...text('PNG\r\n\x1a\n'), ...chunk('IHDR', [...u32(2), ...u32(1), 8, 0, 0, 0, 0]), ...extra, ...chunk('IDAT', [...deflateSync(Buffer.from([0, gray, gray]))]), ...chunk('IEND', [])])
/** EXIF with orientation 6 (turned) */
const exif = [...text('II*\0'), 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]
const segment = (marker, data) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data]
const jpeg = (scan, ...extra) => Uint8Array.from([0xff, 0xd8, ...segment(0xe0, [...text('JFIF\0'), 1, 1, 1, 1, 44, 1, 44, 0, 0]), ...extra, ...segment(0xc0, [8, 0, 10, 0, 20, 1, 1, 0x11, 0]), 0xff, 0xda, 0, 2, ...scan, 0xff, 0xd9])
const webp = (data) => { const body = [...text('WEBPVP8L'), data.length, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])]; return Uint8Array.from([...text('RIFF'), body.length, 0, 0, 0, ...body]) }
const join = (parts) => new Uint8Array(Buffer.concat(parts))
const drawing = { layers: [{ items: [] }], note: 'Grüezi' }

for (const [name, original, saved, same] of [
	['PNG', png(10, ...chunk('eXIf', exif), ...chunk('pHYs', [...u32(3780), ...u32(3780), 1])), png(200), (b) => Buffer.from(b).includes('pHYs')],
	['JPEG', jpeg([1, 2, 3], ...segment(0xe1, [...text('Exif\0\0'), ...exif])), jpeg([7, 8, 9]), (b) => Buffer.from(b).includes('Exif')],
	['WebP', webp([0x2f, 1, 0, 0, 0, 5]), webp([0x2f, 1, 0, 0, 0, 9, 9]), () => true],
]) {
	test(`${name}: the drawing and the original come back unchanged`, () => {
		const file = join(writeStored(saved, drawing, original, 20, 10))
		assert.equal(typeOf(file), typeOf(original))
		const back = readStored(file)
		assert.deepEqual(back.json, drawing); assert.deepEqual(back.base, original)
		assert.ok(same(file), 'resolution, date and the like are kept')
		assert.equal(fingerprint(file), fingerprint(saved), 'storing something does not change the picture')
		assert.notEqual(fingerprint(file), fingerprint(original))
		assert.equal(readStored(original), null)
	})
}

test('PNG and JPEG: damaged data is noticed', () => {
	const p = join(writeStored(png(200), drawing, png(10), 2, 1)); p[p.length - 40] ^= 1
	assert.throws(() => readStored(p))
	const big = Uint8Array.from({ length: 150000 }, (_, i) => i & 255); big.set(jpeg([1]), 0)
	const parts = writeStored(jpeg([7]), drawing, big, 20, 10)
	assert.deepEqual(readStored(join(parts)).base, big, 'several segments')
	const at = parts.findIndex((x) => x[0] === 0xff && x[1] === 0xef)
	assert.throws(() => readStored(join(parts.filter((_, i) => i < at || i > at + 3))), /incomplete/)
})

test('size and animation', () => {
	assert.deepEqual(visibleSize(png(1)), [2, 1])
	assert.deepEqual(visibleSize(jpeg([1])), [20, 10])
	assert.deepEqual(visibleSize(jpeg([1], ...segment(0xe1, [...text('Exif\0\0'), ...exif]))), [10, 20], 'turned by its orientation')
	assert.ok(!isAnimated(png(1))); assert.ok(isAnimated(png(1, ...chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]))))
})
