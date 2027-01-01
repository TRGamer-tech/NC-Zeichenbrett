// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Opening, showing and saving images. How the drawing is stored in the files: see imagefile.js.

import { drawItem } from './render.js'
import { typeOf, isAnimated, fingerprint, visibleSize, readStored, writeStored } from './imagefile.js'
import { t } from '../l10n.js'

export const WRITABLE = ['image/png', 'image/jpeg', 'image/webp']

async function decode(bytes, mime) {
	const blob = new Blob([bytes], { type: mime })
	try {
		return await createImageBitmap(blob, { imageOrientation: 'from-image' })
	} catch (e) {
		const url = URL.createObjectURL(blob)
		try {
			const img = new Image()
			img.src = url
			await img.decode()
			return img
		} catch (e2) {
			throw new Error(t('The image is damaged or has an unknown format.'))
		} finally {
			URL.revokeObjectURL(url)
		}
	}
}

/**
 * Open an image. If another program has changed the picture since the drawing was saved, `choose`
 * decides which one to use.
 * @param {() => Promise<'picture'|'drawing'>} choose  picture = the changed picture, drawing = the old
 *        one with the editable drawing
 * @return {Promise<{ image, width, height, original: Uint8Array, mime: string, json: object|null, animated: boolean, damaged: boolean }>}
 */
export async function openImage(bytes, mime, choose) {
	const own = { bytes, mime: typeOf(bytes) || mime, json: null }
	let use = own
	let bitmap = null
	let damaged = false
	try {
		const stored = readStored(bytes)
		if (stored) {
			const base = { bytes: stored.base, mime: typeOf(stored.base) || stored.json?.extra?.baseMime || mime, json: stored.json }
			bitmap = await decode(base.bytes, base.mime)
			const saved = stored.json?.extra?.visible
			const now = visibleSize(bytes)
			const { w, h } = stateSize(bitmap, stateOf(stored.json))
			// files of version 1.7 and older have no fingerprint, compare the size
			const changed = saved ? saved !== fingerprint(bytes) : !!now && (now[0] !== Math.round(w) || now[1] !== Math.round(h))
			if (!changed || await choose() === 'drawing') use = base
			else bitmap = null
		}
	} catch (e) {
		// the visible picture is still there
		console.warn('[zeichenbrett] the stored drawing could not be read', e)
		damaged = true
		bitmap = null
		use = own
	}
	bitmap ??= await decode(use.bytes, use.mime)
	const state = stateOf(use.json)
	const image = isPlain(state) ? bitmap : renderState(bitmap, state)
	return { image, bitmap, state, width: image.width, height: image.height, original: use.bytes, mime: use.mime, json: use.json, animated: isAnimated(own.bytes), damaged }
}

// ---------- rotation, crop and colour adjustments: only found in drawings of version 1.0
// orient: 2x2 matrix [a,b,c,d] (canvas convention) applied to the original image around its centre
const PLAIN = { orient: [1, 0, 0, 1], crop: null, adjust: null }
function stateOf(json) {
	const x = json?.extra
	return x && Array.isArray(x.orient) && x.orient.length === 4 ? { orient: x.orient, crop: x.crop || null, adjust: x.adjust || null } : PLAIN
}
const isPlain = (s) => s.orient.join() === '1,0,0,1' && !s.crop && !cssFilter(s.adjust)

function stateSize(bitmap, st) {
	const swap = st.orient[0] === 0
	const rw = swap ? bitmap.height : bitmap.width
	const rh = swap ? bitmap.width : bitmap.height
	return st.crop ? { w: st.crop.w, h: st.crop.h, rw, rh } : { w: rw, h: rh, rw, rh }
}

function renderState(bitmap, st) {
	const { w, h, rw, rh } = stateSize(bitmap, st)
	const c = document.createElement('canvas')
	c.width = Math.max(1, Math.round(w))
	c.height = Math.max(1, Math.round(h))
	const ctx = c.getContext('2d')
	if (st.crop) ctx.translate(-st.crop.x, -st.crop.y)
	ctx.translate(rw / 2, rh / 2)
	ctx.transform(...st.orient, 0, 0)
	ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
	ctx.setTransform(1, 0, 0, 1, 0, 0)
	applyAdjust(c, st.adjust)
	return c
}

function cssFilter(adj) {
	const { brightness: b = 100, contrast: c = 100, saturation: s = 100 } = adj || {}
	return b === 100 && c === 100 && s === 100 ? '' : `brightness(${b}%) contrast(${c}%) saturate(${s}%)`
}

/** Same maths as the CSS filter functions, applied to pixels (works in every browser). */
function applyAdjust(canvas, adj) {
	if (!cssFilter(adj)) return
	const { brightness = 100, contrast = 100, saturation = 100 } = adj
	const s = saturation / 100
	const ctx = canvas.getContext('2d')
	const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
	const d = img.data
	const m = [
		0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s,
		0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s,
		0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s,
	]
	const lut = new Float32Array(256)
	for (let i = 0; i < 256; i++) lut[i] = ((i / 255) * brightness / 100 - 0.5) * contrast / 100 + 0.5
	for (let i = 0; i < d.length; i += 4) {
		const r = lut[d[i]]; const g = lut[d[i + 1]]; const b = lut[d[i + 2]]
		d[i] = (m[0] * r + m[1] * g + m[2] * b) * 255
		d[i + 1] = (m[3] * r + m[4] * g + m[5] * b) * 255
		d[i + 2] = (m[6] * r + m[7] * g + m[8] * b) * 255
	}
	ctx.putImageData(img, 0, 0)
}

// ---------- saving
/** Can this browser create an image of this size? (iOS is much more limited than others) */
export function canExport({ width, height }) {
	if (width * height <= 16e6 && width <= 8192 && height <= 8192) return true
	const c = document.createElement('canvas')
	c.width = width; c.height = height
	const ctx = c.getContext('2d')
	let ok = false
	try {
		ctx.fillRect(width - 1, height - 1, 1, 1)
		ok = ctx.getImageData(width - 1, height - 1, 1, 1).data[3] === 255
	} catch (e) { /* no */ }
	c.width = c.height = 0
	return ok
}

/**
 * The image with the drawing on it, and the editable drawing inside.
 * @return {Promise<{ blob: Blob, mime: string }>}  mime can differ from `format` (Safari cannot write WebP)
 */
export async function exportImage(doc, model, format) {
	const { width, height } = doc
	if (model.isEmpty() && format === doc.mime && isPlain(doc.state)) {
		return { blob: new Blob([doc.original], { type: format }), mime: format } // the original, byte for byte
	}
	const canvas = document.createElement('canvas')
	canvas.width = width
	canvas.height = height
	const ctx = canvas.getContext('2d')
	ctx.drawImage(doc.image, 0, 0)
	for (const layer of model.layers) {
		if (!layer.visible) continue
		for (const it of layer.items) drawItem(ctx, it, [1, 0, 0, 1, 0, 0], layer.opacity)
	}
	ctx.setTransform(1, 0, 0, 1, 0, 0)
	if (format === 'image/jpeg') {
		// JPEG has no transparency: put the image on white
		ctx.globalCompositeOperation = 'destination-over'
		ctx.fillStyle = '#fff'
		ctx.fillRect(0, 0, width, height)
	}
	const encoded = await new Promise((resolve) => canvas.toBlob(resolve, format, 0.92))
	canvas.width = canvas.height = 0
	if (!encoded) throw new Error(t('The image is too large for this browser.'))
	const bytes = new Uint8Array(await encoded.arrayBuffer())
	const mime = typeOf(bytes) || encoded.type
	const json = model.toJSON()
	json.extra = { ...(isPlain(doc.state) ? { orient: PLAIN.orient } : doc.state), baseMime: doc.mime }
	json.extra.visible = fingerprint(bytes) // what is added to the file below does not change it
	try {
		return { blob: new Blob(writeStored(bytes, json, doc.original, width, height), { type: mime }), mime }
	} catch (e) {
		throw new Error(t('The image is too large to store the drawing inside it.'))
	}
}

// ---------- viewer source
export function imageSource(doc) {
	const { image, width, height } = doc
	const size = { w: width, h: height }
	return {
		kind: 'image',
		count: 1,
		size: () => size,
		transform: (i, scale) => [scale, 0, 0, scale, 0, 0],
		render(i, canvas, scale, region) {
			canvas.width = region ? region.w : Math.max(1, Math.round(width * scale))
			canvas.height = region ? region.h : Math.max(1, Math.round(height * scale))
			const ctx = canvas.getContext('2d')
			ctx.imageSmoothingQuality = 'high'
			if (region) ctx.drawImage(image, region.x / scale, region.y / scale, region.w / scale, region.h / scale, 0, 0, region.w, region.h)
			else ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
			return { promise: Promise.resolve(), cancel() {} }
		},
	}
}
