// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// PDF loading and rendering (pdf.js). Writing lives in pdfupdate.js and pdfsave.js.

// The "legacy" build is the same code with fallbacks for browsers that are one or two years old. The
// normal one only works with the latest versions.
import { GlobalWorkerOptions, PasswordResponses, PDFDataRangeTransport, PDFWorker, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { MARKER, buildUpdate, checkUpdate, findUpdate, readDrawing, splitUpdate } from './pdfupdate.js'
import { needsFont, parseFont } from './pdffont.js'

const loadSaver = () => import('./pdfsave.js')

/**
 * Build the annotated PDF.
 * @param {PdfDoc} doc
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
			const update = await buildUpdate(clean, model, doc.pages.length, (i) => doc.page(i), font, missing, doc.balances)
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

/**
 * @param {string} workerUrl  reads PDFs
 * @param {string} rendererUrl  draws the pages, also in a worker; without it that happens in the main thread
 * @param {string} base  URL of js/pdfjs/ (with trailing slash)
 */
export function setPdfFiles(workerUrl, rendererUrl, base) {
	GlobalWorkerOptions.workerSrc = workerUrl
	GlobalWorkerOptions.rendererSrc = rendererUrl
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

const opened = new WeakMap() // worker -> documents (loading tasks of pdf.js) -> completely open?

/** Start the pdf.js worker, so that it is ready when the file has arrived */
export function startWorker() {
	const worker = new PDFWorker()
	worker.promise.catch(() => { /* closed while loading */ })
	opened.set(worker, new Map())
	return worker
}

/** End the worker and everything that belongs to it, also a document that is still being opened */
export async function stopWorker(worker) {
	const open = []
	for (const [task, ready] of opened.get(worker)) {
		if (ready) open.push(task.destroy().catch(() => {})) // pdf.js tidies up (fonts and the like)
		else task._rendererWorker?.destroy() // it would only do that after an answer from the other worker
	}
	if (open.length) await Promise.all(open)
	worker.destroy()
}

/**
 * @param {object} source  where pdf.js gets the file from
 * @param {(wrong: boolean) => Promise<string|null>} askPassword
 * @param {Promise} [limit]  rejects when it takes too long
 */
async function load(source, worker, askPassword, limit) {
	const task = getDocument({
		...source,
		worker,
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
	opened.get(worker).set(task, false)
	task.onPassword = async (answer, reason) => {
		const password = await askPassword(reason === PasswordResponses.INCORRECT_PASSWORD)
		answer(password === null ? new Error('no password') : password)
	}
	try {
		const pdf = await (limit ? Promise.race([task.promise, limit]) : task.promise)
		opened.get(worker).set(task, true)
		return pdf
	} catch (e) {
		opened.get(worker).delete(task)
		task.destroy().catch(() => {})
		throw e
	}
}

/** How can a file be saved? 'append' (fast), 'rewrite' (the whole file, with pdf-lib) or 'encrypted' (not at all) */
const accessOf = (clean) => checkUpdate(clean).then(() => 'append', (e) => (e?.message === 'encrypted' ? 'encrypted' : 'rewrite'))

const AT_ONCE = 100 // longer documents are shown before all their pages are known

/** An opened PDF */
export class PdfDoc {
	constructor(pdf, layersJson) {
		this.pdf = pdf
		this.layersJson = layersJson
		/** pdf.js pages; undefined = not known yet, null = damaged */
		this.pages = new Array(pdf.numPages).fill(undefined)
		this.asked = []
		this.access = null // see accessOf(); null = not known yet
		this.balances = new Map()
		this.ocConfig = null
	}

	/** free everything; the worker for reading (see startWorker) stays */
	destroy() { return this.pdf.loadingTask.destroy() }

	/** page i, null if it is damaged */
	page(i) {
		return this.asked[i] ??= this.pdf.getPage(i + 1).catch((e) => {
			// a damaged page must not keep the others from being shown
			if (!this.pdf.loadingTask.destroyed) console.warn('[zeichenbrett] page ' + (i + 1), e)
			return null
		}).then((p) => (this.pages[i] = p))
	}

	async loadPages(from = 0, to = this.pages.length) {
		for (let i = from; i < to; i += AT_ONCE) {
			await Promise.all(Array.from({ length: Math.min(AT_ONCE, to - i) }, (_, k) => this.page(i + k)))
		}
	}

	/** what has to be known before something can be shown */
	async begin(pages) {
		await this.loadPages(0, Math.min(pages, this.pages.length))
		if (!this.pages.some(Boolean)) await this.loadPages()
		if (!this.pages.some(Boolean)) throw new Error('no pages')
		try { this.ocConfig = await this.pdf.getOptionalContentConfig() } catch (e) { /* ignore */ }
		return this
	}

	/** the file without our own additions */
	cleanBytes() { return this.pdf.getData() } // it is kept once, in the pdf.js worker

	/** Files that have to be rewritten: is pdf-lib able to do that? Loads it on the way. */
	async canSave() {
		if (this.access !== 'rewrite') return this.access === 'append'
		const saver = await loadSaver()
		return saver.checkRewrite(await this.cleanBytes(), this.pages.length).then(() => true, () => false)
	}
}

/**
 * Open a PDF.
 * @param {Uint8Array} bytes  taken over, not usable afterwards
 * @param {object} worker  from startWorker(), ended by the caller
 * @param {(wrong: boolean) => Promise<string|null>} askPassword
 * @return {Promise<PdfDoc>} the first pages are known, the others have to be loaded with loadPages()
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
	const access = await accessOf(clean)
	// pdf.js takes the buffer over (no copy, except to cut off our update), see cleanBytes()
	const doc = new PdfDoc(await load({ data: clean }, worker, askPassword), layersJson)
	doc.access = access
	return doc.begin(AT_ONCE)
}

/** A PDF that is shown while it is still being downloaded */
class PartialPdfDoc extends PdfDoc {
	constructor(pdf, file, own, json) {
		super(pdf, json)
		this.file = file
		this.size = file.size
		this.own = own
		this.whole = new Promise((resolve, reject) => { this.settle = { resolve, reject } })
		this.whole.catch(() => { /* reported by complete() */ })
	}

	cleanBytes() { return this.whole }

	/**
	 * Wait for the rest of the file. Resolves with false if it has to be opened again with openPdf().
	 * Rejects if it does not arrive.
	 */
	async complete() {
		try {
			const bytes = await this.file.done
			if (bytes.length !== this.size) throw Object.assign(new Error('another size'), { changed: true })
			// Changed by another program after it was saved with an older version: only now that is known.
			if (!this.own && containsAscii(bytes, '/' + MARKER)) return false
			const clean = bytes.subarray(0, this.own ? this.own.base : bytes.length)
			this.access = await accessOf(clean)
			this.settle.resolve(clean)
			return true
		} catch (e) {
			this.settle.reject(e)
			throw e
		}
	}
}

const CHUNK = 8192 // pdf.js asks for parts of this size

/**
 * pdf.js reads the cross-reference table bit by bit. Get all of it at once, it is at the end of most
 * files (not in files for "fast web view", there the first page comes first).
 */
async function fetchXref(file, length) {
	const end = new TextDecoder('latin1').decode(await file.range(Math.max(0, length - 1024), length))
	const at = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(end)?.[1])
	if (at > length - Math.min(8e6, length / 2) && at < length) await file.range(at - at % CHUNK, length)
}

/**
 * Open a PDF that is still being downloaded, so that the first page can be shown early: pdf.js says
 * which parts of the file it needs for that.
 * @param {import('./download.js').Download} file
 * @return {Promise<PdfDoc|null>} null if the complete file is needed
 */
export async function openPartialPdf(file, worker, askPassword) {
	if (!new Set().keys().find) return null // pdf.js uses iterator helpers here
	const { size } = file
	const head = String.fromCharCode(...await file.range(0, Math.min(size, 32)))
	// Written by pdf-lib (bytes 81 81 81 81 in the second line), as version 1.7 and older did: their
	// drawing can only be taken out of the complete file.
	if (!/^%PDF-\d\.\d/.test(head) || /^%PDF-\d\.\d\s+%\x81{4}/.test(head)) return null
	const tail = await file.range(Math.max(0, size - 65536), size)
	const own = findUpdate(tail, size)
	if (!own && containsAscii(tail, '/' + MARKER)) return null
	if (!containsAscii(tail, 'startxref')) return null // damaged: pdf.js would search all of the file
	const json = own && await readDrawing(await file.range(own.at, own.at + own.length))
	if (own && !json) return null
	const length = own ? own.base : size
	fetchXref(file, length).catch(() => { /* only to be faster */ })

	const transport = new PDFDataRangeTransport(length, null)
	transport.requestDataRange = async (begin, end) => {
		try {
			await file.need(begin, end)
			// What follows has often arrived as well. Hand it over now instead of in many small steps.
			const known = Math.min(file.knownUntil(end), end + 512 * 1024)
			end = known >= length ? length : Math.max(end, known - known % CHUNK)
			transport.onDataRange(begin, file.bytes.slice(begin, end))
		} catch (e) { /* closed, or reported by complete() */ }
	}
	// An unusual file can need so many steps that it is faster to start again with all the data
	let asked = false
	const limit = file.done.then(() => new Promise((resolve, reject) => {
		setTimeout(() => { if (!asked) reject(new Error('too slow')) }, 1500)
	}))
	limit.catch(() => { /* too late, it is open */ })
	const password = (wrong) => { asked = true; return askPassword(wrong) }
	const pdf = await load({ range: transport, rangeChunkSize: CHUNK, disableStream: true }, worker, password, limit)
	const doc = new PartialPdfDoc(pdf, file, own, json)
	// pdf.js waits forever for data that does not arrive any more
	return Promise.race([doc.begin(1), file.done.then(() => doc.begin(1))])
}

/** @param {PdfDoc} doc */
export function pdfSource(doc) {
	const { pages, ocConfig } = doc
	const vpCache = new Map()
	const sizeOf = (p) => { const v = p.getViewport({ scale: 1 }); return { w: v.width, h: v.height } }
	const usual = sizeOf(pages.find(Boolean)) // for pages that are damaged or not known yet
	const sizes = Array.from(pages, (p) => (p ? sizeOf(p) : usual))
	// pages whose size has been taken over (pdf.js can know more of them already)
	const known = Array.from(pages, (p) => p !== undefined)
	const ocPromise = ocConfig ? Promise.resolve(ocConfig) : undefined
	return {
		kind: 'pdf',
		count: pages.length,
		size: (i) => sizes[i],
		/** Is page i known? Before that it cannot be shown or drawn on. */
		ready: (i) => known[i],
		/** Load page i. Resolves with true if it has another size than expected. */
		async want(i) {
			await doc.page(i)
			return this.refresh(i, i + 1)
		},
		/** Take over the sizes of pages that are known now. Has something changed? */
		refresh(from = 0, to = pages.length) {
			let changed = false
			for (let i = from; i < to; i++) {
				if (pages[i] === undefined) continue
				known[i] = true
				if (!pages[i]) continue
				const { w, h } = sizeOf(pages[i])
				if (Math.abs(w - sizes[i].w) < 0.01 && Math.abs(h - sizes[i].h) < 0.01) continue
				sizes[i] = { w, h }
				changed = true
			}
			return changed
		},
		/** doc units -> page CSS pixels */
		transform(i, scale) {
			if (!known[i] || !pages[i]) return [scale, 0, 0, -scale, 0, sizes[i].h * scale] // damaged or not known yet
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
			const params = { canvas, viewport: vp, optionalContentConfigPromise: ocPromise }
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
			// In the main thread rendering runs in slices: the viewer pauses them while the user interacts.
			if (gate) task.onContinue = (next) => { if (task.isWorkerRendering) next(); else gate(next) }
			return { promise: task.promise, cancel: () => task.cancel(), filtered: !!params.operationsFilter, inWorker: () => task.isWorkerRendering }
		},
		/** let pdf.js free the parsed page and its images, rendering it again parses it again */
		release: (i) => pages[i]?.cleanup(),
	}
}
