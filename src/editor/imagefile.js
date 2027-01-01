// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// PNG, JPEG and WebP files on the byte level. The drawing is stored inside the image file together
// with the ORIGINAL image, so re-opening never degrades the picture and the drawing stays editable:
//   PNG   private chunk "zbRd"
//   JPEG  APP15 segments "ZBRD"
//   WebP  private chunk "ZBRD"
// Everybody else just sees the image with the drawing on it.

const MAGIC = 'ZBRD'
const ascii = (b, p, n) => String.fromCharCode(...b.subarray(p, p + n))
const bytesOf = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0))
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength)
const size = (parts) => parts.reduce((n, x) => n + x.length, 0)
function join(parts) {
	const out = new Uint8Array(size(parts))
	let o = 0
	for (const x of parts) { out.set(x, o); o += x.length }
	return out
}

export function typeOf(b) {
	if (b.length > 8 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') return 'image/png'
	if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg'
	if (b.length > 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'image/webp'
	if (b.length > 6 && ascii(b, 0, 4) === 'GIF8') return 'image/gif'
	return null
}

// ---------- checksum (CRC-32), four bytes at a time
const CRC = (() => {
	const t = Array.from({ length: 4 }, () => new Uint32Array(256))
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		t[0][n] = c >>> 0
	}
	for (let n = 0; n < 256; n++) for (let k = 1; k < 4; k++) t[k][n] = (t[k - 1][n] >>> 8) ^ t[0][t[k - 1][n] & 255]
	return t
})()
export function crc32(parts) {
	const [t0, t1, t2, t3] = CRC
	let c = -1
	for (const b of parts) {
		let i = 0
		for (const n = b.length - 3; i < n; i += 4) {
			c ^= b[i] | b[i + 1] << 8 | b[i + 2] << 16 | b[i + 3] << 24
			c = t3[c & 255] ^ t2[c >>> 8 & 255] ^ t1[c >>> 16 & 255] ^ t0[c >>> 24]
		}
		for (; i < b.length; i++) c = t0[(c ^ b[i]) & 255] ^ (c >>> 8)
	}
	return ~c >>> 0
}

// ---------- stored data: [u32 length of the JSON][JSON][original image file]
function pack(json, original) {
	const j = new TextEncoder().encode(JSON.stringify(json))
	const len = new Uint8Array(4)
	view(len).setUint32(0, j.length)
	return [len, j, original]
}
function unpack(b) {
	const len = view(b).getUint32(0)
	if (4 + len >= b.length) throw new Error('incomplete')
	return { json: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(4, 4 + len))), base: b.slice(4 + len) }
}

// ---------- PNG
function pngChunks(b) {
	const out = []
	const dv = view(b)
	for (let p = 8; p + 12 <= b.length;) {
		const len = dv.getUint32(p)
		const type = ascii(b, p + 4, 4)
		if (p + 12 + len > b.length) { // the file has been cut off
			if (type === 'zbRd') out.push({ type, start: p, end: b.length, data: b.subarray(p + 8), crc: -1 })
			break
		}
		out.push({ type, start: p, end: p + 12 + len, data: b.subarray(p + 8, p + 8 + len), crc: dv.getUint32(p + 8 + len) })
		p += 12 + len
		if (type === 'IEND') break
	}
	return out
}
function pngChunk(type, data) {
	const head = new Uint8Array(8)
	view(head).setUint32(0, size(data))
	head.set(bytesOf(type), 4)
	const crc = new Uint8Array(4)
	view(crc).setUint32(0, crc32([head.subarray(4), ...data]))
	return [head, ...data, crc]
}
const isOurs = (c) => c.type === 'zbRd'

// ---------- JPEG
const SEG = 4 + 1 + 2 + 2 // "ZBRD" \0 index total
const SEG_MAX = 65533 - SEG

/** segments before the image data: { marker, start, end, data }, and where the image data starts */
function jpegSegments(b) {
	const segs = []
	let p = 2
	while (p + 4 <= b.length && b[p] === 0xff) {
		const marker = b[p + 1]
		if (marker === 0xff) { p++; continue } // fill byte
		if (marker === 0xda || marker === 0xd9) break // start of scan / end
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue }
		const len = b[p + 2] << 8 | b[p + 3]
		segs.push({ marker, start: p, end: p + 2 + len, data: b.subarray(p + 4, p + 2 + len) })
		p += 2 + len
	}
	return { segs, scan: p }
}
function jpegSegment(marker, data) {
	const len = 2 + size(data)
	return [new Uint8Array([0xff, marker, len >> 8, len & 255]), ...data]
}
const isOurSegment = (s) => s.marker === 0xef && s.data.length > SEG && ascii(s.data, 0, 4) === MAGIC && s.data[4] === 0
const isExif = (s) => s.marker === 0xe1 && ascii(s.data, 0, 4) === 'Exif'
const isXmp = (s) => s.marker === 0xe1 && ascii(s.data, 0, 5) === 'http:'

// ---------- WebP
function webpChunks(b) {
	const out = []
	const dv = view(b)
	for (let p = 12; p + 8 <= b.length;) {
		const len = dv.getUint32(p + 4, true)
		const end = p + 8 + len + (len & 1)
		if (p + 8 + len > b.length) break
		out.push({ type: ascii(b, p, 4), start: p, end: Math.min(end, b.length), data: b.subarray(p + 8, p + 8 + len) })
		p = end
	}
	return out
}
function webpChunk(type, data) {
	const len = size(data)
	const head = new Uint8Array(8)
	head.set(bytesOf(type))
	view(head).setUint32(4, len, true)
	return [head, ...data, new Uint8Array(len & 1)]
}

// ---------- EXIF
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }
/** visit the entries of the main directory and the Exif directory of TIFF data */
function exifEntries(tiff, fn) {
	const dv = view(tiff)
	const le = ascii(tiff, 0, 2) === 'II'
	if (!le && ascii(tiff, 0, 2) !== 'MM') return
	const dir = (at, main) => {
		if (!at || at + 2 > tiff.length) return
		const n = dv.getUint16(at, le)
		if (at + 2 + n * 12 + 4 > tiff.length) return
		for (let i = 0; i < n; i++) {
			const p = at + 2 + i * 12
			const tag = dv.getUint16(p, le)
			const type = dv.getUint16(p + 2, le)
			const short = TYPE_SIZE[type] === 2
			const value = {
				get: () => (short ? dv.getUint16(p + 8, le) : dv.getUint32(p + 8, le)),
				set: (v) => (short ? dv.setUint16(p + 8, v, le) : dv.setUint32(p + 8, v, le)),
			}
			fn(tag, value)
			if (tag === 0x8769 && main) dir(value.get(), false)
		}
		if (main) fn('next', { get: () => dv.getUint32(at + 2 + n * 12, le), set: (v) => dv.setUint32(at + 2 + n * 12, v, le) })
	}
	try { dir(dv.getUint32(4, le), true) } catch (e) { /* damaged: leave it alone */ }
}
/** EXIF data for the saved image: it is upright now, has a new size, and the old preview is wrong */
function freshExif(tiff, w, h) {
	const out = tiff.slice()
	exifEntries(out, (tag, v) => {
		if (tag === 0x0112) v.set(1)
		else if (tag === 0xa002) v.set(w)
		else if (tag === 0xa003) v.set(h)
		else if (tag === 'next') v.set(0)
	})
	return out
}
function orientationOf(tiff) {
	let o = 1
	if (tiff) exifEntries(tiff, (tag, v) => { if (tag === 0x0112) o = v.get() })
	return o
}
const freshXmp = (data) => bytesOf(ascii2(data).replace(/(tiff:Orientation(?:="|>))[2-8]/g, '$11'))
function ascii2(b) { let s = ''; for (let i = 0; i < b.length; i += 8192) s += ascii(b, i, Math.min(8192, b.length - i)); return s }

// ---------- what a file looks like to other programs
/**
 * Short description of the visible image in a file. It is stored together with the drawing; when it
 * does not match any more on opening, another program has changed the picture in the meantime.
 */
export function fingerprint(b) {
	const type = typeOf(b)
	if (type === 'image/png') {
		const parts = pngChunks(b).filter((c) => ['IHDR', 'PLTE', 'IDAT', 'tRNS'].includes(c.type)).map((c) => new Uint8Array(new Uint32Array([c.data.length, c.crc]).buffer))
		const exif = pngChunks(b).find((c) => c.type === 'eXIf')
		return `png-${crc32(parts).toString(16)}-${orientationOf(exif?.data)}`
	}
	if (type === 'image/jpeg') {
		const { segs, scan } = jpegSegments(b)
		const exif = segs.find(isExif)
		return `jpeg-${b.length - scan}-${crc32([b.subarray(scan)]).toString(16)}-${orientationOf(exif?.data.subarray(6))}`
	}
	if (type === 'image/webp') {
		return 'webp-' + crc32(webpChunks(b).filter((c) => ['VP8 ', 'VP8L', 'ALPH', 'ANMF'].includes(c.type)).map((c) => c.data)).toString(16)
	}
	return ''
}

/** width and height of the visible image, as shown (turned upright) */
export function visibleSize(b) {
	const type = typeOf(b)
	if (type === 'image/png') { const dv = view(b); return [dv.getUint32(16), dv.getUint32(20)] }
	if (type === 'image/jpeg') {
		const { segs } = jpegSegments(b)
		const sof = segs.find((s) => s.marker >= 0xc0 && s.marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(s.marker))
		if (!sof) return null
		const wh = [sof.data[3] << 8 | sof.data[4], sof.data[1] << 8 | sof.data[2]]
		return orientationOf(segs.find(isExif)?.data.subarray(6)) >= 5 ? wh.reverse() : wh
	}
	return null
}

/** animations lose all but their first picture when they are saved */
export function isAnimated(b) {
	const type = typeOf(b)
	if (type === 'image/png') return pngChunks(b).some((c) => c.type === 'acTL')
	if (type === 'image/webp') return webpChunks(b).some((c) => c.type === 'ANIM')
	return false
}

// ---------- reading and writing the stored drawing
/** Stored drawing of a file: { json, base } or null. Throws if there is one, but it is damaged. */
export function readStored(b) {
	const type = typeOf(b)
	if (type === 'image/png') {
		const c = pngChunks(b).find(isOurs)
		if (!c) return null
		if (crc32([b.subarray(c.start + 4, c.end - 4)]) !== c.crc) throw new Error('checksum')
		return unpack(c.data)
	}
	if (type === 'image/jpeg') {
		const segs = jpegSegments(b).segs.filter(isOurSegment)
		if (!segs.length) return null
		const total = segs[0].data[7] << 8 | segs[0].data[8]
		const parts = new Map(segs.map((s) => [s.data[5] << 8 | s.data[6], s.data.subarray(SEG)]))
		const all = Array.from({ length: total }, (_, i) => parts.get(i))
		if (!total || all.some((x) => !x)) throw new Error('incomplete')
		return unpack(join(all))
	}
	if (type === 'image/webp') {
		const c = webpChunks(b).find((x) => x.type === MAGIC)
		return c ? unpack(c.data) : null
	}
	return null
}

/**
 * Put the drawing (JSON) and the original file into a newly encoded image. Date, position,
 * resolution and the like are taken over from the original.
 * @param {Uint8Array} b  the new image as the browser has encoded it
 * @return {Uint8Array[]}  parts of the new file (not joined: the original can be large)
 */
export function writeStored(b, json, original, w, h) {
	const type = typeOf(b)
	const same = typeOf(original) === type
	const data = pack(json, original)
	if (type === 'image/png') {
		const chunks = pngChunks(b)
		const iend = chunks.find((c) => c.type === 'IEND')
		const ihdr = chunks.find((c) => c.type === 'IHDR')
		const keep = same ? pngChunks(original).filter((c) => ['pHYs', 'tEXt', 'zTXt', 'iTXt', 'eXIf'].includes(c.type)) : []
		const meta = keep.flatMap((c) => pngChunk(c.type, [c.type === 'eXIf' ? freshExif(c.data, w, h) : c.data]))
		return [b.subarray(0, ihdr.end), ...meta, b.subarray(ihdr.end, iend.start), ...pngChunk('zbRd', data), b.subarray(iend.start)]
	}
	if (type === 'image/jpeg') {
		const { segs } = jpegSegments(b)
		const jfif = segs[0]?.marker === 0xe0 ? segs[0] : null
		const at = jfif ? jfif.end : 2
		const meta = []
		const head = b.slice(0, at)
		if (same) {
			const old = jpegSegments(original).segs
			const density = old.find((s) => s.marker === 0xe0 && ascii(s.data, 0, 4) === 'JFIF')
			if (jfif && density) head.set(density.data.subarray(7, 12), jfif.start + 4 + 7) // unit and dots per inch
			for (const s of old) {
				if (isExif(s)) meta.push(...jpegSegment(0xe1, [s.data.subarray(0, 6), freshExif(s.data.subarray(6), w, h)]))
				else if (isXmp(s)) meta.push(...jpegSegment(0xe1, [freshXmp(s.data)]))
				else if (s.marker === 0xed) meta.push(...jpegSegment(0xed, [s.data])) // IPTC
			}
		}
		const stored = []
		const all = join(data)
		const total = Math.ceil(all.length / SEG_MAX)
		if (total > 65535) throw new Error('too large')
		for (let i = 0; i < total; i++) {
			stored.push(...jpegSegment(0xef, [bytesOf(MAGIC), new Uint8Array([0, i >> 8, i & 255, total >> 8, total & 255]), all.subarray(i * SEG_MAX, (i + 1) * SEG_MAX)]))
		}
		return [head, ...meta, ...stored, b.subarray(at)]
	}
	if (type === 'image/webp') {
		const chunks = webpChunks(b)
		const old = same ? webpChunks(original) : []
		const exif = old.find((c) => c.type === 'EXIF')
		const xmp = old.find((c) => c.type === 'XMP ')
		// private chunks are only allowed in the extended format
		const vp8x = chunks.find((c) => c.type === 'VP8X')?.data.slice() || new Uint8Array(10)
		const dv = view(vp8x)
		if (chunks.some((c) => c.type === 'ALPH' || (c.type === 'VP8L' && c.data[4] & 0x10))) vp8x[0] |= 0x10
		if (exif) vp8x[0] |= 0x08
		if (xmp) vp8x[0] |= 0x04
		for (const [o, v] of [[4, w - 1], [7, h - 1]]) { dv.setUint16(o, v & 0xffff, true); vp8x[o + 2] = v >> 16 }
		const tiff = (d) => (ascii(d, 0, 4) === 'Exif' ? d.subarray(6) : d)
		const body = [
			...webpChunk('VP8X', [vp8x]),
			...chunks.filter((c) => c.type !== 'VP8X').map((c) => b.subarray(c.start, c.end)),
			...(exif ? webpChunk('EXIF', [freshExif(tiff(exif.data), w, h)]) : []),
			...(xmp ? webpChunk('XMP ', [freshXmp(xmp.data)]) : []),
			...webpChunk(MAGIC, data),
		]
		const head = b.slice(0, 12)
		view(head).setUint32(4, 4 + size(body), true)
		return [head, ...body]
	}
	return [b]
}
