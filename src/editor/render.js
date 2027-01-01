// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Canvas rendering of model items. The same visual rules are used by the PDF exporter (pdfcontent.js).

import { multiply, isDot } from './geometry.js'

// Helvetica and fonts with the same letter widths, because that is what the text has in the PDF.
// The last one is shipped with the app, for devices that have none of the others (Android).
const WEB_FONT = 'Zeichenbrett Sans'
export const FONT_FAMILY = `Helvetica, Arial, "Liberation Sans", Arimo, "Nimbus Sans", "${WEB_FONT}", sans-serif`
export const TEXT_ASCENT = 0.78 // baseline of the first line, relative to font size
export const LINE_HEIGHT = 1.2

let fontUrl = ''
let fontPromise = null
export function setFontFile(url) { fontUrl = url }

/** Load the app's font if the device needs it. Resolves with true when it has just become available. */
export function loadTextFont() {
	if (fontPromise) return fontPromise.then(() => false)
	const probe = document.createElement('canvas').getContext('2d')
	const width = (family) => { probe.font = `100px ${family}`; return probe.measureText('mmmMMMiiilll1234').width }
	const has = ['Helvetica', 'Arial', '"Liberation Sans"', 'Arimo', '"Nimbus Sans"'].some((f) => width(`${f}, monospace`) !== width('monospace') || width(`${f}, serif`) !== width('serif'))
	if (has || !fontUrl || typeof FontFace === 'undefined') { fontPromise = Promise.resolve(); return fontPromise.then(() => false) }
	const face = new FontFace(WEB_FONT, `url("${fontUrl}")`)
	fontPromise = face.load().then(() => { document.fonts.add(face); return true }, (e) => { console.warn('[zeichenbrett] font', e); return false })
	return fontPromise
}

const pathCache = new WeakMap()
function pathOf(it) {
	let p = pathCache.get(it)
	if (!p) {
		p = new Path2D()
		for (const pts of it.paths) {
			if (pts.length < 2) continue
			p.moveTo(pts[0], pts[1])
			// a dot: canvas draws nothing for a line of length 0 (dots can become exactly that when
			// their coordinates are rounded for saving)
			if (isDot(pts)) p.lineTo(pts[0] + Math.max(0.001, Math.abs(pts[0]) * 1e-6), pts[1])
			else for (let i = 2; i < pts.length; i += 2) p.lineTo(pts[i], pts[i + 1])
		}
		pathCache.set(it, p)
	}
	return p
}

/**
 * Draw an item onto ctx. `m` maps document units to device pixels.
 * The caller is responsible for clipping.
 */
export function drawItem(ctx, it, m, layerOpacity = 1) {
	const alpha = (it.opacity ?? 1) * layerOpacity
	if (alpha <= 0) return
	ctx.globalAlpha = alpha
	ctx.globalCompositeOperation = it.blend === 'multiply' ? 'multiply' : 'source-over'
	if (it.type === 'stroke') {
		ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5])
		ctx.strokeStyle = it.color
		ctx.lineWidth = it.width
		ctx.lineCap = it.cap === 'butt' ? 'butt' : 'round'
		ctx.lineJoin = 'round'
		ctx.stroke(pathOf(it))
	} else if (it.type === 'text') {
		const t = multiply(m, [it.ux, it.uy, it.vx, it.vy, it.x, it.y])
		ctx.setTransform(t[0], t[1], t[2], t[3], t[4], t[5])
		ctx.fillStyle = it.color
		setFont(ctx, it.size)
		ctx.textBaseline = 'alphabetic'
		it.text.split('\n').forEach((line, i) => ctx.fillText(line, 0, it.size * (TEXT_ASCENT + i * LINE_HEIGHT)))
	}
	ctx.globalAlpha = 1
	ctx.globalCompositeOperation = 'source-over'
}

function setFont(ctx, size) {
	ctx.font = `${size}px ${FONT_FAMILY}`
	ctx.fontKerning = 'none' // PDF text has none either
}

let measureCtx = null
/** Width/height of a (multi-line) text in units of `size`. */
export function measureText(text, size) {
	measureCtx ??= document.createElement('canvas').getContext('2d')
	setFont(measureCtx, 100)
	const lines = text.split('\n')
	const w = Math.max(...lines.map((l) => measureCtx.measureText(l).width)) / 100 * size
	const h = size * (TEXT_ASCENT + 0.25 + (lines.length - 1) * LINE_HEIGHT)
	return { w, h }
}

/** Where a browser puts the baseline of the first line in an element with our font, relative to font size */
export function htmlBaseline() {
	measureCtx ??= document.createElement('canvas').getContext('2d')
	setFont(measureCtx, 100)
	const m = measureCtx.measureText('x')
	const up = m.fontBoundingBoxAscent / 100; const down = m.fontBoundingBoxDescent / 100
	return (LINE_HEIGHT - up - down) / 2 + up
}
