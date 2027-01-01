// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// PDF loading and rendering (pdf.js). Writing lives in pdfupdate.js and pdfsave.js.

import * as pdfjs from 'pdfjs-dist'
import { MARKER, buildUpdate, checkUpdate, splitUpdate } from './pdfupdate.js'
import { needsFont, parseFont } from './pdffont.js'

const loadSaver = () => import('./pdfsave.js')

/**
 * Build the annotated PDF.
 * @param {object} doc  result of openPdf()
 * @param {import('./model.js').Model} model
 * @return {Promise<{ blob: Blob, missing: string }>}  missing = characters that were replaced by "?"
 */
export async function exportPdf(doc, model) {
	const clean = await doc.cleanBytes()
	const blob = (...parts) => new Blob(parts, { type: 'application/pdf' })
	if (model.isEmpty()) return { blob: blob(clean), missing: '' } // nothing drawn: the original, byte for byte
	if (doc.access === 'encrypted') throw new Error('encrypted')
	const missing = new Set()
	const font = model.layers.some((l) => l.items.some((it) => it.type === 'text' && needsFont(it.text))) ? await loadFont() : null
	if (doc.access === 'append') {
		try {
			const update = await buildUpdate(clean, model, doc.pages.length, async (i) => doc.pages[i], font, missing, doc.balances)
			return { blob: blob(clean, update), missing: [...missing].join('') }
		} catch (e) {
			console.info('[zeichenbrett] rewriting the whole PDF:', e?.message)
		}
	}
	missing.clear()
	const bytes = await (await loadSaver()).exportPdf(clean, model, doc.pages.length, font, missing)
	return { blob: blob(bytes), missing: [...missing].join('') }
}

let fontPromise = null
/** Liberation Sans for characters that Helvetica does not have; null if it cannot be loaded */
function loadFont() {
	fontPromise ||= fetch(resourceBase + 'standard_fonts/LiberationSans-Regular.ttf')
		.then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('HTTP ' + r.status))))
		.then((b) => parseFont(new Uint8Array(b)))
		.catch((e) => { fontPromise = null; console.warn('[zeichenbrett] font', e); return null })
	return fontPromise
}

let resourceBase = ''

/** @param {string} workerUrl  @param {string} base URL of js/pdfjs/ (with trailing slash) */
export function setPdfFiles(workerUrl, base) {
	pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
	resourceBase = base
}

function containsAscii(bytes, str) {
	const pat = new TextEncoder().encode(str)
	let i = bytes.indexOf(pat[0])
	while (i !== -1 && i <= bytes.length - pat.length) {
		let ok = true
		for (let k = 1; k < pat.length; k++) if (bytes[i + k] !== pat[k]) { ok = false; break }
		if (ok) return true
		i = bytes.indexOf(pat[0], i + 1)
	}
	return false
}

function hwa() {
	try { return localStorage.getItem('zeichenbrett.hwa') !== '0' } catch (e) { return true }
}

/** Start the pdf.js worker, so that it is ready when the file has arrived */
export function startWorker() {
	const worker = new pdfjs.PDFWorker()
	worker.promise.catch(() => { /* closed while loading */ })
	return worker
}

/**
 * Open a PDF.
 * @param {Uint8Array} bytes  taken over, not usable afterwards
 * @param {object} worker  from startWorker(), ended by the caller
 * @param {(wrong: boolean) => Promise<string|null>} askPassword
 */
export async function openPdf(bytes, worker, askPassword) {
	let clean = bytes
	let layersJson = null
	const own = await splitUpdate(bytes)
	if (own) {
		clean = bytes.subarray(0, own.base)
		layersJson = own.json
	} else if (containsAscii(bytes, '/' + MARKER)) {
		// saved by version 1.7 or older, or changed by another program afterwards
		try {
			const res = await (await loadSaver()).stripBytes(bytes)
			if (res.clean) {
				layersJson = res.json
				clean = res.clean
			}
		} catch (e) {
			console.warn('[zeichenbrett] the stored drawing could not be read', e)
		}
	}
	// How can it be saved? 'append' (fast), 'rewrite' (the whole file, with pdf-lib) or 'encrypted' (not at all)
	const access = await checkUpdate(clean).then(() => 'append', (e) => (e?.message === 'encrypted' ? 'encrypted' : 'rewrite'))
	const task = pdfjs.getDocument({
		// pdf.js takes the buffer over (no copy, except to cut off our update), see cleanBytes()
		data: clean,
		worker,
		isEvalSupported: false,
		enableXfa: false,
		disableAutoFetch: true,
		wasmUrl: resourceBase + 'wasm/',
		standardFontDataUrl: resourceBase + 'standard_fonts/',
		cMapUrl: resourceBase + 'cmaps/',
		cMapPacked: true,
		iccUrl: resourceBase + 'iccs/',
		// GPU-backed scratch canvases (soft masks, transparency groups), as in Firefox's viewer
		enableHWA: hwa(),
	})
	task.onPassword = async (answer, reason) => {
		const password = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD)
		answer(password === null ? new Error('no password') : password)
	}
	const pdf = await task.promise
	// a damaged page must not keep the others from being shown
	const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1).catch((e) => {
		console.warn('[zeichenbrett] page ' + (i + 1), e)
		return null
	})))
	if (!pages.some(Boolean)) throw new Error('no pages')
	let ocConfig = null
	try { ocConfig = await pdf.getOptionalContentConfig() } catch (e) { /* ignore */ }
	return {
		pdf,
		pages,
		access,
		layersJson,
		ocConfig,
		balances: new Map(),
		cleanBytes: () => pdf.getData(), // the original file is kept once, in the pdf.js worker
		/** Files that have to be rewritten: is pdf-lib able to do that? Loads it on the way. */
		async canSave() {
			if (access !== 'rewrite') return access === 'append'
			const saver = await loadSaver()
			return saver.checkRewrite(await pdf.getData(), pages.length).then(() => true, () => false)
		},
	}
}

export function pdfSource({ pages, ocConfig }) {
	const vpCache = new Map()
	const known = pages.find(Boolean).getViewport({ scale: 1 })
	const sizes = pages.map((p) => { const v = p?.getViewport({ scale: 1 }) || known; return { w: v.width, h: v.height } })
	const ocPromise = ocConfig ? Promise.resolve(ocConfig) : undefined
	return {
		kind: 'pdf',
		count: pages.length,
		size: (i) => sizes[i],
		/** doc units -> page CSS pixels */
		transform(i, scale) {
			if (!pages[i]) return [scale, 0, 0, -scale, 0, sizes[i].h * scale] // damaged page
			const key = i + ':' + scale
			let vp = vpCache.get(key)
			if (!vp) {
				if (vpCache.size > 400) vpCache.clear()
				vp = pages[i].getViewport({ scale })
				vpCache.set(key, vp)
			}
			return vp.transform
		},
		/**
		 * Render page i (or a region of it, in device pixels) at `scale`.
		 * The first full render records the bounding box of every drawing operation;
		 * region renders then skip all operations outside the region. On heavy plans this
		 * makes zoomed-in rendering several times faster (same technique as Firefox's viewer).
		 */
		render(i, canvas, scale, region, gate) {
			const page = pages[i]
			if (!page) { // damaged: an empty page
				canvas.width = canvas.height = 1
				const c = canvas.getContext('2d')
				c.fillStyle = '#fff'
				c.fillRect(0, 0, 1, 1)
				return { promise: Promise.resolve(), cancel() {} }
			}
			const full = page.getViewport({ scale })
			const vp = region ? page.getViewport({ scale, offsetX: -region.x, offsetY: -region.y }) : full
			canvas.width = region ? region.w : Math.max(1, Math.floor(full.width))
			canvas.height = region ? region.h : Math.max(1, Math.floor(full.height))
			const ctx2 = canvas.getContext('2d', { alpha: false })
			ctx2.fillStyle = '#fff'
			ctx2.fillRect(0, 0, canvas.width, canvas.height)
			const params = { canvas, canvasContext: ctx2, viewport: vp, optionalContentConfigPromise: ocPromise }
			const boxes = page.recordedBBoxes
			if (!region && !boxes) {
				params.recordOperations = true
			} else if (region && boxes) {
				const minX = region.x / full.width
				const minY = region.y / full.height
				const maxX = (region.x + region.w) / full.width
				const maxY = (region.y + region.h) / full.height
				params.operationsFilter = (idx) => !boxes.isEmpty(idx) &&
					boxes.minX(idx) <= maxX && boxes.maxX(idx) >= minX && boxes.minY(idx) <= maxY && boxes.maxY(idx) >= minY
			}
			const task = page.render(params)
			// when a render is cancelled, pdf.js keeps the boxes recorded so far, and everything after
			// them would be missing in region renders
			if (params.recordOperations) task.promise.catch(() => { page.recordedBBoxes = null })
			// lets the viewer pause rendering between slices while the user interacts
			if (gate) task.onContinue = gate
			return { promise: task.promise, cancel: () => task.cancel(), filtered: !!params.operationsFilter }
		},
		/** let pdf.js free the parsed page and its images, rendering it again parses it again */
		release: (i) => pages[i]?.cleanup(),
	}
}
