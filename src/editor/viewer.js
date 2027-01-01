// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Scrollable, zoomable page viewer.
//
// * Only pages near the visible area are in the DOM. They are rendered into a "base" canvas whose
//   pixel count is capped, so huge CAD plans do not blow up the browser's memory.
// * When zoomed in past that cap, a "detail" canvas renders only the visible region of the page at
//   full resolution: sharp lines at any zoom level.
// * Annotations are drawn as vectors on ONE overlay canvas that is part of the scrolled content and
//   somewhat larger than the screen. Scrolling moves it along without drawing anything, an edit only
//   redraws the area it touches, and pages with thousands of strokes are drawn in small slices into
//   a second canvas that replaces the first one when it is complete. Highlighter strokes have a
//   canvas of their own below it, which is multiplied with the page, so that text stays black.
// * The "live" canvas on top of the screen shows what is being drawn right now, handles and frames.

import { drawItem } from './render.js'
import { invert, apply, itemBBox } from './geometry.js'
import { addPreview } from './previews.js'

const GAP = 16
const MAX_PIXELS = 16 * 1024 * 1024
const MAX_SIDE = 16384
const MAX_CONTENT = 16e6 // px: browsers cannot lay out much larger elements
// Page cost classes, measured on the first render of a page:
// FAST pages may be fully re-rendered on zoom; pages up to HEAVY get one sharp re-render
// at full pixel density; heavier pages only get the visible region sharpened (renderDetail).
const FAST_PAGE_MS = 250
const HEAVY_PAGE_MS = 800
const SLICE_MS = 8 // time per frame for drawing annotations
const KEEP_SLOW = 4 // so many slow pages stay parsed in memory after they have left the visible area

export class Viewer {
	/** @param {Map<number, Blob>} previews  see previews.js */
	constructor(stage, source, model, previews = new Map()) {
		this.stage = stage
		this.source = source
		this.model = model
		this.previews = previews
		this.scale = 1
		this.minScale = 0.02
		this.maxScale = this.scaleLimit()
		this.dpr = pixelRatio()
		this.width = 0
		this.height = 0
		// The scroll position. Reading it from the element right after changing something makes the
		// browser calculate the whole layout, so it is kept here: see syncScroll() and scrollTo().
		this.sx = 0
		this.sy = 0
		this.rects = []
		this.pages = Array.from({ length: source.count }, () => ({ div: null, base: null, renderedScale: 0, renderedCss: 0, task: null, detail: null, detailTask: null }))
		this.attached = new Set() // indexes of the pages in the DOM
		this.wanted = new Set() // pages that were asked for because they were not known yet
		this.loading = false // the file has not arrived completely
		this.slowPages = new Set() // slow pages that left the visible area but are still parsed, oldest first

		this.scroller = el('div', 'zb-scroll')
		this.sheet = el('div', 'zb-sheet')
		this.scroller.append(this.sheet)
		this.live = el('canvas', 'zb-live')
		stage.append(this.scroller, this.live)
		this.lctx = this.live.getContext('2d')
		this.ov = null // { canvas, ctx, x, y, w, h, scale, dpr, rects, view }: the overlay on screen
		this.job = null // the same for the overlay that is being prepared
		this.itemMs = 0.01 // time to draw one annotation, see measureDrawing()
		this.liveUsed = false

		this._onScroll = () => {
			this.syncScroll()
			if (this.dpr !== pixelRatio()) this.onResize()
			this.scrollUntil = performance.now() + 150
			this.armGate(155)
			this.updatePages()
			this.requestOverlay()
			if (this.liveUsed || this.liveWanted?.()) this.requestLive()
			// a page that is still blank must not wait for the end of the movement
			if (this.visibleRange(0).some((i) => !this.pages[i].renderedScale)) {
				this.cancelStaleRenders(false)
				this.scheduleRender(0, true)
			} else this.scheduleRender()
		}
		this.scroller.addEventListener('scroll', this._onScroll, { passive: true })
		this._ro = new ResizeObserver(() => this.onResize())
		this._ro.observe(this.scroller)
		this._unsub = model.onChange(() => this.requestOverlay())
		this.watchPixelRatio()
		this.layerCache = new WeakMap()
		// Rendering runs in slices on the main thread. While the user draws or zooms, the next slice
		// waits until the interaction has paused. Scrolling only holds back pages that already show
		// something.
		this.busyUntil = 0
		this.scrollUntil = 0
		this.waiting = []
		this.liveDraw = null // function(ctx) set by tools, returns nothing
		this.liveMarker = null // function: is a highlighter stroke being drawn?
		this.drawingOn = null // function: page of the running stroke
		this.liveAppend = null // function(ctx, view): draw only what is new, false if that is not possible
	}

	destroy() {
		this.destroyed = true
		this._ro.disconnect()
		this._unsub()
		this._mq?.removeEventListener('change', this._onRatio)
		clearTimeout(this._renderTimer)
		clearTimeout(this._gateTimer)
		cancelAnimationFrame(this._ovRaf)
		cancelAnimationFrame(this._lvRaf)
		cancelAnimationFrame(this._zoomRaf)
		this.waiting = []
		for (const i of [...this.attached]) this.detach(i)
		for (const c of [this.ov?.canvas, this.ov?.under?.canvas, this.job?.canvas, this.job?.under?.canvas, this.live]) if (c) c.width = c.height = 0 // free the memory now
		this.ov = this.job = null
		this.stage.replaceChildren()
	}

	syncScroll() {
		this.sx = this.scroller.scrollLeft
		this.sy = this.scroller.scrollTop
	}

	scrollTo(x, y) {
		const snap = (v) => Math.round(v * this.dpr) / this.dpr // the browser does that too
		this.sx = snap(Math.max(0, Math.min(this.sheetW - this.width, x)))
		this.sy = snap(Math.max(0, Math.min(this.sheetH - this.height, y)))
		this.scroller.scrollLeft = this.sx
		this.scroller.scrollTop = this.sy
	}

	scrollBy(dx, dy) { this.scrollTo(this.sx + dx, this.sy + dy) }

	/** position of the viewer on the screen */
	stageRect() { return (this._rect ??= this.scroller.getBoundingClientRect()) }

	watchPixelRatio() {
		// moving the window to another screen changes the pixel density without a resize
		this._onRatio = () => { this.watchPixelRatio(); this.onResize() }
		this._mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
		this._mq.addEventListener('change', this._onRatio, { once: true })
	}

	onResize() {
		const w = this.scroller.clientWidth; const h = this.scroller.clientHeight
		if (!w || !h) return
		const first = !this.width
		// (a scrollbar that appears or disappears is not a reason to zoom)
		const wider = Math.abs(w - this.width) > 40
		this._rect = null
		this.width = w; this.height = h
		this.syncScroll()
		this.dpr = pixelRatio()
		this.live.width = Math.round(w * this.dpr)
		this.live.height = Math.round(h * this.dpr)
		this.live.style.width = w + 'px'
		this.live.style.height = h + 'px'
		if (first) {
			this.fit('auto')
			this.busyUntil = this.scrollUntil = 0 // nobody is interacting yet: show the first page right away
		} else if (wider && this.fitted) this.fit(this.fitted, true) // e.g. a tablet was turned
		else { this.layout(); this.updatePages() }
		this.onLayout?.()
		this.requestOverlay()
		this.requestLive()
		this.scheduleRender(first ? 0 : 120)
	}

	// ------------------------------------------------------------------ layout
	scaleLimit() {
		let w = 1; let h = 1
		for (let i = 0; i < this.source.count; i++) { w = Math.max(w, this.source.size(i).w); h += this.source.size(i).h }
		return Math.max(1, Math.min(40, MAX_CONTENT / Math.max(w, h)))
	}

	/** Pages have turned out to have another size than expected: the one in use stays where it is */
	resized() {
		if (!this.rects.length) return
		this.maxScale = this.scaleLimit()
		const i = this.drawingOn?.() ?? this.currentPage()
		const old = this.rects[i]
		this.layout()
		const r = this.rects[i]
		const dy = this.sy - old.y // below 0: there is still a part of the page before on the screen
		this.scrollTo(r.x + (this.sx - old.x) * r.w / old.w, r.y + (dy > 0 ? dy * r.h / old.h : dy))
		this.followZoom(i) // the annotations move along until they are drawn again
		this.updatePages()
		this.onLayout?.()
		this.requestOverlay()
		this.requestLive()
		this.scheduleRender(0)
	}

	/** While a file is still being loaded, not all pages are known */
	ready(i) { return this.source.ready?.(i) ?? true }

	want(i) {
		if (this.wanted.has(i)) return
		this.wanted.add(i)
		this.source.want(i).then((resized) => { if (!this.destroyed) this.pagesKnown(resized) })
	}

	/** @param {boolean} resized  some of them have another size than expected */
	pagesKnown(resized) {
		if (resized) this.resized()
		this.redrawOverlay() // annotations are only shown on known pages
		this.scheduleRender(0, true)
	}

	layout() {
		const s = this.scale
		const n = this.source.count
		let maxW = 0
		for (let i = 0; i < n; i++) maxW = Math.max(maxW, this.source.size(i).w * s)
		this.sheetW = Math.max(this.width, maxW + 2 * GAP)
		let y = GAP
		const rects = new Array(n)
		for (let i = 0; i < n; i++) {
			const { w, h } = this.source.size(i)
			rects[i] = { x: (this.sheetW - w * s) / 2, y, w: w * s, h: h * s }
			y += h * s + GAP
		}
		this.rects = rects
		this.laidOutFor = this.width
		this.sheetH = Math.max(y, this.height)
		this.sheet.style.width = this.sheetW + 'px'
		this.sheet.style.height = this.sheetH + 'px'
		for (const i of this.attached) this.placePage(i)
	}

	placePage(i) {
		const page = this.pages[i]
		const r = this.rects[i]
		Object.assign(page.div.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' })
		if (page.detail) {
			// keep the last sharp region visible (scaled) until a new one is rendered
			const f = this.scale / page.detailScale
			const c = page.detailCss
			Object.assign(page.detail.style, { left: c.x * f + 'px', top: c.y * f + 'px', width: c.w * f + 'px', height: c.h * f + 'px' })
		}
	}

	attach(i) {
		const p = this.pages[i]
		p.div = el('div', 'zb-page')
		p.base = el('canvas', 'zb-base')
		p.div.append(p.base)
		p.div.style.filter = this.source.cssFilter?.() || ''
		p.div.classList.toggle('zb-wait', !!this.loading)
		this.attached.add(i)
		this.slowPages.delete(i)
		this.placePage(i)
		this.sheet.append(p.div)
		p.preview = false
		if (this.previews.has(i)) this.showPreview(i)
	}

	/** a page that takes long to draw: show a small picture of it in the meantime */
	async showPreview(i) {
		const p = this.pages[i]
		const canvas = p.base
		const picture = await createImageBitmap(this.previews.get(i)).catch(() => null)
		if (!picture) return
		if (p.base === canvas && !p.renderedScale) {
			canvas.width = picture.width
			canvas.height = picture.height
			canvas.getContext('2d').drawImage(picture, 0, 0)
			p.div.classList.remove('zb-wait')
			p.preview = true
		}
		picture.close()
	}

	detach(i) {
		const p = this.pages[i]
		p.task?.cancel()
		p.task = null
		this.dropDetail(p)
		p.div.remove()
		p.base.width = p.base.height = 0
		p.div = p.base = null
		p.renderedScale = p.failedScale = 0
		this.attached.delete(i)
		// Let pdf.js forget the page (a scanned page easily holds 35 MB of image data). Only pages that
		// take long to parse again are kept for a while.
		if (p.costMs > FAST_PAGE_MS) {
			this.slowPages.add(i)
			if (this.slowPages.size > KEEP_SLOW) {
				const [oldest] = this.slowPages
				this.slowPages.delete(oldest)
				this.source.release?.(oldest)
			}
		} else this.source.release?.(i)
	}

	/** put the pages near the visible area into the DOM and free the others */
	updatePages() {
		const near = this.visibleRange(this.height)
		// pages that take long to render are kept longer
		const keep = new Set(this.visibleRange(this.height * 2))
		const keepSlow = new Set(this.visibleRange(this.height * 4))
		for (const i of [...this.attached]) {
			if (!(this.pages[i].costMs > FAST_PAGE_MS ? keepSlow : keep).has(i)) this.detach(i)
		}
		for (const i of near) if (!this.attached.has(i)) this.attach(i)
	}

	/** @param {boolean} stay keep the current page instead of going to the start of the document */
	fit(mode = 'width', stay = false) {
		const cw = this.width - 2 * GAP
		const ch = this.height - 2 * GAP
		if (cw <= 0 || ch <= 0) return
		let maxW = 0
		for (let i = 0; i < this.source.count; i++) maxW = Math.max(maxW, this.source.size(i).w)
		const sw = cw / maxW
		const sp = Math.min(sw, ch / this.source.size(0).h)
		const s = mode === 'auto' && this.source.kind === 'image' ? Math.min(sp, 1) : sw
		const i = stay && this.rects.length ? this.currentPage() : 0
		const at = stay && this.rects.length ? (this.sy - this.rects[i].y) / this.rects[i].h : 0
		this.setScale(s)
		this.fitted = mode
		this.scrollTo((this.sheetW - this.width) / 2, stay && at > 0 ? this.rects[i].y + at * this.rects[i].h : this.rects[i].y - GAP)
		this.updatePages()
	}

	/** Zoom, keeping the content under (clientX, clientY) in place, then move by (dx, dy). */
	setScale(ns, clientX, clientY, dx = 0, dy = 0) {
		ns = Math.max(this.minScale, Math.min(this.maxScale, ns))
		const r = this.stageRect()
		const ax = clientX === undefined ? r.width / 2 : clientX - r.left
		const ay = clientY === undefined ? r.height / 2 : clientY - r.top
		const cx = this.sx + ax
		const cy = this.sy + ay
		let anchor = null
		if (this.rects.length) {
			const i = this.pageIndexAtContent(cx, cy)
			const pr = this.rects[i]
			anchor = { i, fx: (cx - pr.x) / pr.w, fy: (cy - pr.y) / pr.h }
		}
		const old = this.scale
		this.scale = ns
		if (old !== ns) this.fitted = null
		if (old !== ns || !anchor || this.laidOutFor !== this.width) this.layout()
		if (anchor) {
			const pr = this.rects[anchor.i]
			this.scrollTo(pr.x + anchor.fx * pr.w - ax - dx, pr.y + anchor.fy * pr.h - ay - dy)
			this.followZoom(anchor.i)
		}
		this.updatePages()
		if (old !== ns) this.cancelStaleRenders()
		this.interacting()
		this.onZoom?.(ns)
		this.requestOverlay()
		this.requestLive()
		this.scheduleRender()
	}

	/** Zoom by a factor and move by (dx, dy). Several calls within one frame are done at once. */
	zoomBy(f, clientX, clientY, dx = 0, dy = 0) {
		const z = this._zoom ||= { f: 1, dx: 0, dy: 0 }
		z.f *= f; z.x = clientX; z.y = clientY; z.dx += dx; z.dy += dy
		this._zoomRaf ||= requestAnimationFrame(() => {
			this._zoomRaf = 0
			this._zoom = null
			this.setScale(this.scale * z.f, z.x, z.y, z.dx, z.dy)
		})
	}

	// ------------------------------------------------------ rendering vs. input
	/** Call on every pointer move / zoom step; holds back rendering for `ms`. */
	interacting(ms = 150) {
		this.busyUntil = Math.max(this.busyUntil, performance.now() + ms)
		this.armGate(ms + 5)
	}

	armGate(ms) {
		clearTimeout(this._gateTimer)
		this._gateTimer = setTimeout(() => this.releaseGate(), ms)
	}

	gateOpen(urgent) {
		return performance.now() >= (urgent ? this.busyUntil : Math.max(this.busyUntil, this.scrollUntil))
	}

	releaseGate() {
		const go = this.waiting.filter((w) => this.gateOpen(w.urgent))
		this.waiting = this.waiting.filter((w) => !go.includes(w))
		const left = Math.max(this.busyUntil, this.scrollUntil) - performance.now()
		if (left > 0) this.armGate(left + 5)
		else this.requestOverlay() // an overlay that has waited for the end of a zoom
		for (const w of go) w.cont()
	}

	/**
	 * Lets pdf.js pause between slices; time() is how long the work took without the waiting.
	 * @param {boolean} [data]  pdf.js may also have to wait for data: then only the slices themselves
	 *   count, and nothing is known (undefined) if the page is not drawn in the main thread
	 */
	makeGate(urgent, data = false) {
		const t0 = performance.now()
		let paused = 0; let busy = 0; let since = 0; let used = false
		const slice = () => (since ? Math.min(100, performance.now() - since) : 0)
		return {
			time: () => (!data ? performance.now() - t0 - paused : used ? busy + slice() : undefined),
			fn: (cont) => {
				used = true
				busy += slice()
				since = 0
				const go = () => { since = performance.now(); cont() }
				if (this.gateOpen(urgent)) { go(); return }
				const from = performance.now()
				this.waiting.push({ urgent, cont: () => { paused += performance.now() - from; go() } })
			},
		}
	}

	/**
	 * Abort renders that keep the visible pages waiting: those of pages outside the visible area and,
	 * after a zoom, those for the old zoom level (unless a page has nothing to show yet).
	 */
	cancelStaleRenders(zoomed = true) {
		const visible = new Set(this.visibleRange(0))
		let any = false
		for (const i of this.attached) {
			const p = this.pages[i]
			if (p.detailTask && zoomed) { p.detailTask.cancel(); p.detailTask = null; any = true }
			if (p.task && (!visible.has(i) || (zoomed && p.renderedScale))) { p.task.cancel(); p.task = null; any = true }
		}
		if (this._rendering && (any || zoomed)) this._renderAgain = true
	}

	// -------------------------------------------------------------- page lookup
	pageIndexAtContent(cx, cy) {
		let best = 0; let bestD = Infinity
		for (let i = this.firstBelow(cy - 2000); i < this.rects.length; i++) {
			const r = this.rects[i]
			const dy = cy < r.y ? r.y - cy : cy > r.y + r.h ? cy - r.y - r.h : 0
			const dx = cx < r.x ? r.x - cx : cx > r.x + r.w ? cx - r.x - r.w : 0
			const d = dy * 4 + dx
			if (d < bestD) { bestD = d; best = i }
			if (r.y > cy + 2000) break
		}
		return best
	}

	/** index of the first page that ends below y (the last page if there is none) */
	firstBelow(y) {
		let a = 0; let b = this.rects.length - 1
		while (a < b) {
			const m = (a + b) >> 1
			if (this.rects[m].y + this.rects[m].h >= y) b = m
			else a = m + 1
		}
		return Math.max(0, a)
	}

	/** indexes of the pages within the visible area plus a margin above and below */
	visibleRange(margin = 0) {
		const top = this.sy - margin
		const bottom = this.sy + this.height + margin
		const out = []
		for (let i = this.firstBelow(top); i < this.rects.length; i++) {
			const r = this.rects[i]
			if (r.y > bottom) break
			if (r.y + r.h >= top) out.push(i)
		}
		return out
	}

	currentPage() {
		return this.pageIndexAtContent(this.sx + this.width / 2, this.sy + this.height / 3)
	}

	scrollToPage(i) {
		if (this.rects[i]) this.scrollTo(this.sx, this.rects[i].y - GAP)
	}

	// ------------------------------------------------------------- coordinates
	/** doc -> live canvas device pixels for page i; with an overlay: -> its pixels */
	deviceMatrix(i, ov = null) {
		const P = this.source.transform(i, ov ? ov.scale : this.scale)
		const r = ov ? ov.rects[i] : this.rects[i]
		const ox = r.x - (ov ? ov.x : this.sx)
		const oy = r.y - (ov ? ov.y : this.sy)
		const d = ov ? ov.dpr : this.dpr
		return [d * P[0], d * P[1], d * P[2], d * P[3], d * (P[4] + ox), d * (P[5] + oy)]
	}

	/** client (mouse) coordinates -> { page, x, y } in document units */
	toDoc(clientX, clientY, forcePage) {
		const r = this.stageRect()
		const cx = clientX - r.left + this.sx
		const cy = clientY - r.top + this.sy
		const page = forcePage ?? this.pageIndexAtContent(cx, cy)
		const pr = this.rects[page]
		const [x, y] = apply(invert(this.source.transform(page, this.scale)), cx - pr.x, cy - pr.y)
		const inside = cx >= pr.x && cx <= pr.x + pr.w && cy >= pr.y && cy <= pr.y + pr.h && this.ready(page)
		return { page, x, y, inside }
	}

	/** function (clientX, clientY) -> [x, y] in document units of a page, for many points at once */
	docMapper(page) {
		const r = this.stageRect()
		const pr = this.rects[page]
		const ox = this.sx - r.left - pr.x
		const oy = this.sy - r.top - pr.y
		const inv = invert(this.source.transform(page, this.scale))
		return (x, y) => apply(inv, x + ox, y + oy)
	}

	/** nearest client point on a page */
	clampToPage(page, clientX, clientY) {
		const r = this.stageRect()
		const pr = this.rects[page]
		const x = pr.x - this.sx + r.left; const y = pr.y - this.sy + r.top
		return [Math.max(x, Math.min(x + pr.w, clientX)), Math.max(y, Math.min(y + pr.h, clientY))]
	}

	/** document vector of one CSS pixel in screen x / y direction (for text orientation) */
	screenAxes(page) {
		const Pi = invert(this.source.transform(page, this.scale))
		const lu = Math.hypot(Pi[0], Pi[1]); const lv = Math.hypot(Pi[2], Pi[3])
		return { ux: Pi[0] / lu, uy: Pi[1] / lu, vx: Pi[2] / lv, vy: Pi[3] / lv }
	}

	docToClient(page, x, y) {
		const [px, py] = apply(this.source.transform(page, this.scale), x, y)
		const r = this.stageRect()
		return [px + this.rects[page].x - this.sx + r.left, py + this.rects[page].y - this.sy + r.top]
	}

	// --------------------------------------------------------------- rendering
	/** @param {boolean} soon do not postpone a pass that is already planned */
	scheduleRender(delay = 120, soon = false) {
		if (this.destroyed || (soon && this._pending && this._due <= performance.now() + delay)) return
		clearTimeout(this._renderTimer)
		this._pending = true
		this._due = performance.now() + delay
		busy(this)
		this._renderTimer = setTimeout(() => { this._pending = false; this.renderPass() }, delay)
	}

	async renderPass() {
		if (this._rendering) { this._renderAgain = true; return }
		this._rendering = true
		busy(this)
		const visible = this.visibleRange(0)
		// a page that fails must not keep the others from being shown
		const run = async (list, fn) => {
			for (const i of list) {
				if (this._renderAgain || this.destroyed) return
				if (!this.attached.has(i)) continue
				if (!this.ready(i)) { this.want(i); continue }
				try {
					await fn(i)
				} catch (e) {
					if (this.destroyed) return
					console.warn('[zeichenbrett] page ' + (i + 1) + ' could not be rendered completely', e)
				}
			}
		}
		await run(visible, (i) => this.renderBase(i))
		// second round: sharp version of the pages that turned out to be cheap
		await run(visible, (i) => this.renderBase(i))
		await run(visible, (i) => this.renderDetail(i))
		await run(visible, (i) => this.renderDetail(i)) // sharper, where that has turned out to be cheap
		await run([...this.attached].filter((i) => !visible.includes(i) && this.visibleRange(this.height).includes(i)), (i) => this.renderBase(i))
		this._rendering = false
		if (this._renderAgain) {
			this._renderAgain = false
			if (!this._pending) this.scheduleRender(0) // otherwise the end of the movement is awaited
		}
		busy(this)
	}

	/**
	 * Resolution for the full-page canvas. The first page is first rendered with one device pixel
	 * per CSS pixel (a quarter of the work on high-DPI screens). Pages that render quickly are then
	 * upgraded to full sharpness; heavy pages keep the light version and get sharp only where the
	 * user zooms in (renderDetail). Once a document has turned out to be cheap, its other pages are
	 * rendered sharply right away.
	 */
	targetBaseScale(i) {
		const { w, h } = this.source.size(i)
		const cap = Math.min(Math.sqrt(MAX_PIXELS / (w * h)), MAX_SIDE / w, MAX_SIDE / h)
		const p = this.pages[i]
		const cost = p.costMs ?? (p.unmeasured ? 0 : this.typicalMs < FAST_PAGE_MS / 2 ? this.typicalMs : Infinity)
		return Math.min(cost > HEAVY_PAGE_MS ? this.scale : this.scale * this.dpr, cap)
	}

	async renderBase(i) {
		const p = this.pages[i]
		const target = this.targetBaseScale(i)
		if (p.renderedScale) {
			const ratio = target / p.renderedScale
			if (ratio < 1.15 && ratio > 0.25) return // close enough (or zoomed out: a sharper canvas is fine)
			const zoomedIn = this.scale / p.renderedCss >= 1.15
			if (zoomedIn && p.costMs > FAST_PAGE_MS) return // the detail view handles zoom-in
		}
		if (p.failedScale === target) return
		p.task?.cancel()
		const tmp = el('canvas', 'zb-base')
		// the second time all data is there, then the time shows what the page really costs
		const gate = this.makeGate(!p.renderedScale, this.loading && !p.unmeasured)
		const task = this.source.render(i, tmp, target, null, gate.fn)
		p.task = task
		const css = this.scale
		const t0 = performance.now()
		const hidden = document.hidden
		let error = null
		try {
			await task.promise
		} catch (e) {
			if (e?.name === 'RenderingCancelledException' || p.task !== task) return
			error = e // show what there is, and do not try again at this size
		}
		if (p.task !== task) return
		p.task = null
		if (error) p.failedScale = target
		else if (!hidden && !document.hidden) { // in a background tab the clock says nothing
			p.costMs ??= gate.time()
			p.unmeasured = p.costMs === undefined
			if (!p.unmeasured) this.typicalMs = this.typicalMs === undefined ? p.costMs : Math.max(p.costMs, this.typicalMs * 0.8)
		}
		stat('base', i, t0, tmp, task)
		p.div.classList.remove('zb-wait')
		p.base.replaceWith(tmp)
		p.base.width = p.base.height = 0
		p.base = tmp
		p.renderedScale = target
		p.renderedCss = css
		p.preview = false
		if (error) throw error
		if (p.costMs > FAST_PAGE_MS) setTimeout(() => { if (p.base === tmp) addPreview(this.previews, i, tmp) }, 300)
	}

	dropDetail(p) {
		p.detailTask?.cancel()
		p.detailTask = null
		if (p.detail) { p.detail.remove(); p.detail.width = p.detail.height = 0; p.detail = null }
	}

	async renderDetail(i) {
		const p = this.pages[i]
		// Heavy pages start with one device pixel per CSS pixel, a quarter of the work on high-DPI
		// screens. Only what is in view is drawn, so full sharpness is often cheap nevertheless.
		const heavy = p.costMs > HEAVY_PAGE_MS && !(p.detailMs < 200)
		const d = heavy ? 1 : this.dpr
		const want = this.scale * d
		const sharpEnough = p.renderedScale >= (heavy ? this.scale / 1.3 : want * 0.95)
		if (!p.renderedScale || sharpEnough) { this.dropDetail(p); return }
		if (p.detailTask) return
		const r = this.rects[i]
		const sx = this.sx; const sy = this.sy
		// visible part of the page in page CSS px, plus a margin (larger where that is cheap, so that
		// small movements do not need a new render)
		const part = (mx, my) => [Math.max(0, sx - r.x - mx), Math.max(0, sy - r.y - my), Math.min(r.w, sx + this.width - r.x + mx), Math.min(r.h, sy + this.height - r.y + my)]
		const seen = part(0, 0)
		if (seen[2] <= seen[0] || seen[3] <= seen[1]) return
		const c = p.detailCss
		if (p.detail && p.detailScale === this.scale && p.detailDensity === d && c.x <= seen[0] + 1 && c.y <= seen[1] + 1 && c.x + c.w >= seen[2] - 1 && c.y + c.h >= seen[3] - 1) return
		const cheap = p.detailMs < 200
		const [x0, y0, x1, y1] = part(cheap ? this.width / 4 : 64, cheap ? this.height / 4 : 64)
		const region = { x: Math.floor(x0 * d), y: Math.floor(y0 * d), w: Math.ceil((x1 - x0) * d), h: Math.ceil((y1 - y0) * d) }
		const canvas = el('canvas', 'zb-detail')
		const gate = this.makeGate(false)
		const task = this.source.render(i, canvas, want, region, gate.fn)
		p.detailTask = task
		const t0 = performance.now()
		try {
			await task.promise
		} catch (e) {
			if (p.detailTask === task) p.detailTask = null
			if (e?.name === 'RenderingCancelledException') return
			throw e
		}
		if (p.detailTask !== task) return
		p.detailTask = null
		p.detailMs = gate.time()
		stat(task.filtered ? 'detail*' : 'detail', i, t0, canvas, task)
		if (this.scale * d !== want) return // zoom changed meanwhile, a new pass follows
		p.detailScale = this.scale
		p.detailDensity = d
		p.detailCss = { x: region.x / d, y: region.y / d, w: region.w / d, h: region.h / d }
		const old = p.detail
		p.detail = canvas
		this.placePage(i)
		if (old) { old.replaceWith(canvas); old.width = old.height = 0 } else p.div.append(canvas)
	}

	// ---------------------------------------------------------------- overlay
	requestOverlay() {
		if (this._ovRaf || this.destroyed) return
		this._ovRaf = requestAnimationFrame(() => { this._ovRaf = 0; this.drawOverlay() })
	}

	requestLive() {
		if (this._lvRaf || this.destroyed) return
		this._lvRaf = requestAnimationFrame(() => { this._lvRaf = 0; this.drawLive() })
	}

	itemsOnPage(layer, i) {
		let byPage = this.layerCache.get(layer.items)
		if (!byPage) {
			byPage = new Map()
			for (const it of layer.items) {
				const a = byPage.get(it.page)
				if (a) a.push(it)
				else byPage.set(it.page, [it])
			}
			this.layerCache.set(layer.items, byPage)
		}
		return byPage.get(i) || []
	}

	/** clip a canvas (the live one, or an overlay) to page i */
	clipToPage(ctx, i, ov = null) {
		const r = ov ? ov.rects[i] : this.rects[i]
		const d = ov ? ov.dpr : this.dpr
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.beginPath()
		ctx.rect((r.x - (ov ? ov.x : this.sx)) * d, (r.y - (ov ? ov.y : this.sy)) * d, r.w * d, r.h * d)
		ctx.clip()
	}

	/** does an overlay cover the visible area (plus `margin` px above and below)? */
	covers(ov, margin = 0) {
		const x = this.sx; const y = this.sy
		return ov.x <= x + 1 && ov.x + ov.w >= Math.min(x + this.width, this.sheetW) - 1
			&& ov.y <= Math.max(0, y - margin) + 1 && ov.y + ov.h >= Math.min(y + this.height + margin, this.sheetH) - 1
	}

	fresh(ov) { return ov && !ov.stale && ov.scale === this.scale && ov.dpr === this.dpr && ov.rects === this.rects }

	drawOverlay() {
		if (!this.width || this.destroyed) return
		if (this.job && !(this.fresh(this.job) && this.covers(this.job))) this.dropJob()
		if (this.fresh(this.ov) && this.covers(this.ov)) {
			this.syncOverlay(this.ov)
			// get the next part ready before the edge comes into view
			if (!this.job && !this.covers(this.ov, this.ov.margin * 0.4)) this.startJob(false)
		} else if (!this.job) this.startJob(true)
		if (this.job) this.runJob()
	}

	/** Prepare a new overlay for the visible area. Few annotations are drawn at once, many in slices. */
	startJob(needed) {
		const W = this.width; const H = this.height; const d = this.dpr
		// larger than the screen, but not more pixels than every browser can handle
		let m = 0.4
		while (m > 0.05 && W * (1 + m / 2) * H * (1 + 2 * m) * d * d > MAX_PIXELS) m -= 0.05
		const snap = (v) => Math.floor(v * d) / d
		const x = snap(Math.max(0, this.sx - W * m / 4)); const y = snap(Math.max(0, this.sy - H * m))
		const w = Math.min(this.sheetW - x, W * (1 + m / 2)); const h = Math.min(this.sheetH - y, H * (1 + 2 * m))
		const ov = { x, y, w, h, scale: this.scale, dpr: d, rects: this.rects, view: this.layerView(), hidden: this.hiddenItemId, margin: H * m }
		ov.list = this.itemsInside(ov)
		if (ov.list.some(([, it]) => isMarker(it))) ov.list = [...ov.list.filter(([, it]) => isMarker(it)), ...ov.list.filter(([, it]) => !isMarker(it))]
		const slow = ov.list.length * this.itemMs > SLICE_MS
		// Zooming with many annotations: the old overlay is shown scaled until the movement ends
		if (slow && this.ov && !this.fresh(this.ov) && performance.now() < this.busyUntil) return
		if (!needed && !slow && !this.gateOpen(false)) return // not urgent, and done quickly when it is
		const direct = !slow && this.ov
		ov.canvas = direct ? this.ov.canvas : el('canvas', 'zb-overlay')
		ov.canvas.width = Math.max(1, Math.round(w * d))
		ov.canvas.height = Math.max(1, Math.round(h * d))
		ov.ctx = ov.canvas.getContext('2d')
		ov.under = direct ? this.ov.under : null
		if (ov.under) {
			ov.under.canvas.width = ov.canvas.width
			ov.under.canvas.height = ov.canvas.height
		}
		ov.next = 0
		this.job = ov
	}

	/** where an annotation is drawn: highlighter strokes have their own canvas, made when it is needed */
	ctxFor(ov, it) {
		if (!isMarker(it)) return ov.ctx
		if (!ov.under) {
			const canvas = el('canvas', 'zb-overlay zb-marker')
			canvas.width = ov.canvas.width
			canvas.height = ov.canvas.height
			ov.under = { canvas, ctx: canvas.getContext('2d') }
			canvas.style.cssText = ov.canvas.style.cssText
			if (ov.canvas.isConnected) ov.canvas.before(canvas)
		}
		return ov.under.ctx
	}

	dropJob() {
		if (this.job.canvas !== this.ov?.canvas) {
			for (const c of [this.job.canvas, this.job.under?.canvas]) if (c) c.width = c.height = 0
		} else { // it was drawn into directly
			this.ov.under ??= this.job.under
			this.ov.stale = true
		}
		this.job = null
	}

	/** all annotations within an overlay, in drawing order: [page, item, opacity of the layer] */
	itemsInside(ov) {
		const out = []
		for (let i = 0; i < ov.rects.length; i++) {
			const r = ov.rects[i]
			if (r.y + r.h < ov.y) continue
			if (r.y > ov.y + ov.h) break
			if (this.ready(i)) this.collect(ov, i, this.docBox(i, ov, 0, 0, ov.w * ov.dpr, ov.h * ov.dpr), out)
		}
		return out
	}

	/** bounding box in document units of a rectangle in pixels of an overlay */
	docBox(i, ov, x0, y0, x1, y1) {
		const inv = invert(this.deviceMatrix(i, ov))
		const c = [apply(inv, x0, y0), apply(inv, x1, y0), apply(inv, x0, y1), apply(inv, x1, y1)]
		const xs = c.map((p) => p[0]); const ys = c.map((p) => p[1])
		return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
	}

	collect(ov, i, box, out) {
		for (const layer of ov.view) {
			if (!layer.visible) continue
			for (const it of this.itemsOnPage(layer, i)) {
				// the text field being edited is shown by the text editor, not the canvas
				if (it.id === ov.hidden) continue
				const b = itemBBox(it)
				const pad = it.type === 'text' ? it.size : 0 // letters can reach out of the measured box
				if (b[2] + pad < box[0] || b[0] - pad > box[2] || b[3] + pad < box[1] || b[1] - pad > box[3]) continue
				out.push([i, it, layer.opacity])
			}
		}
	}

	runJob() {
		const ov = this.job
		const { list } = ov
		const t0 = performance.now()
		const from = ov.next
		const direct = ov.canvas === this.ov?.canvas // few annotations: all at once
		const budget = this.gateOpen(false) ? SLICE_MS * 3 : SLICE_MS // nothing else to do: take larger steps
		const limit = direct ? Infinity : Math.max(16, budget / this.itemMs)
		let page = -1; let m = null; let ctx = null
		while (ov.next < list.length) {
			const [i, it, opacity] = list[ov.next]
			const c = this.ctxFor(ov, it)
			if (i !== page || c !== ctx) {
				ctx?.restore()
				ctx = c
				ctx.save()
				this.clipToPage(ctx, i, ov)
				page = i
				m = this.deviceMatrix(i, ov)
			}
			drawItem(ctx, it, m, opacity)
			ov.next++
			if (ov.next - from >= limit || (!direct && (ov.next & 15) === 0 && performance.now() - t0 > budget)) break
		}
		ctx?.restore()
		this.measureDrawing(ov.next - from, t0)
		if (ov.next < list.length) { this.requestOverlay(); return }
		// complete: show it
		ov.list = null
		this.job = null
		const old = this.ov
		this.ov = ov
		if (old?.canvas !== ov.canvas) {
			this.sheet.append(...[ov.under?.canvas, ov.canvas].filter(Boolean))
			for (const c of [old?.canvas, old?.under?.canvas]) if (c) { c.remove(); c.width = c.height = 0 }
		}
		this.placeOverlay(ov, ov.x, ov.y, 1)
		this.syncOverlay(ov) // changes made while it was being drawn
	}

	/**
	 * Canvas commands are only recorded at first, the browser paints them after the frame. So the time
	 * until the next frame shows what drawing n annotations really costs.
	 */
	measureDrawing(n, t0) {
		if (n < 100 || this._rendering || this._measuring) return
		this._measuring = true
		requestAnimationFrame(() => {
			this._measuring = false
			if (this._rendering || document.hidden) return
			const cost = Math.max(0, performance.now() - t0 - 17) / n
			this.itemMs = Math.min(0.5, Math.max(0.001, cost > this.itemMs ? cost : this.itemMs * 0.8 + cost * 0.2))
		})
	}

	placeOverlay(ov, x, y, f) {
		const place = { left: x + 'px', top: y + 'px', width: ov.canvas.width / ov.dpr * f + 'px', height: ov.canvas.height / ov.dpr * f + 'px' }
		Object.assign(ov.canvas.style, place)
		if (ov.under) Object.assign(ov.under.canvas.style, place)
	}

	/** scale the overlay together with the pages until it is drawn again, aligned to page i */
	followZoom(i) {
		const ov = this.ov
		if (!ov || ov.rects === this.rects) return
		const f = this.scale / ov.scale
		this.placeOverlay(ov, this.rects[i].x + (ov.x - ov.rects[i].x) * f, this.rects[i].y + (ov.y - ov.rects[i].y) * f, f)
	}

	layerView() { return this.model.layers.map((l) => ({ id: l.id, visible: l.visible, opacity: l.opacity, items: l.items })) }

	/** bring an overlay up to date with the drawing by redrawing only what has changed */
	syncOverlay(ov) {
		const view = this.layerView()
		const old = ov.view
		const same = old.length === view.length && old.every((l, k) => l.id === view[k].id && l.visible === view[k].visible && l.opacity === view[k].opacity)
		if (!same) {
			// layers changed (undoing the first stroke in an older file): start over
			ov.view = view
			this.redraw(ov, 0, 0, ov.canvas.width, ov.canvas.height)
			return
		}
		const dirty = new Map() // page -> box in document units
		const addBox = (page, b, pad = 0) => {
			const d = dirty.get(page)
			if (!d) dirty.set(page, [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad])
			else { d[0] = Math.min(d[0], b[0] - pad); d[1] = Math.min(d[1], b[1] - pad); d[2] = Math.max(d[2], b[2] + pad); d[3] = Math.max(d[3], b[3] + pad) }
		}
		const add = (it) => { if (it) addBox(it.page, itemBBox(it), it.type === 'text' ? it.size : 0) }
		const { areas } = this.model
		if (ov === this.ov) this.model.areas = []
		let appended = []
		view.forEach((l, k) => {
			const a = old[k].items; const b = l.items
			if (a === b || !l.visible) return
			// eraser: the model knows exactly where something has changed
			let at = a
			const steps = []
			for (const c of areas) if (c.from === at) { steps.push(c); at = c.to }
			if (at === b) { for (const c of steps) addBox(c.page, c.box); return }
			const min = Math.min(a.length, b.length)
			let s = 0
			while (s < min && a[s] === b[s]) s++
			if (s === a.length && !view.slice(k + 1).some((x) => x.visible && x.items.length)) {
				appended = b.slice(s).map((it) => [it, l.opacity]) // the usual case: a new stroke on top of everything
				return
			}
			let e = 0
			while (e < min - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++
			const gone = new Set(a.slice(s, a.length - e))
			for (const it of b.slice(s, b.length - e)) if (!gone.delete(it)) add(it)
			for (const it of gone) add(it)
		})
		ov.view = view
		if (ov.hidden !== this.hiddenItemId) {
			for (const id of [ov.hidden, this.hiddenItemId]) if (id) for (const l of view) add(l.items.find((it) => it.id === id))
			ov.hidden = this.hiddenItemId
		}
		if (appended.length * this.itemMs > SLICE_MS * 4) { ov.stale = true; this.requestOverlay(); return }
		if (appended.some(([it]) => it.id === ov.hidden) || dirty.size) { appended.forEach(([it]) => add(it)); appended = [] }
		for (const [it, opacity] of appended) {
			if (!this.onOverlay(ov, it.page)) continue
			const ctx = this.ctxFor(ov, it)
			ctx.save()
			this.clipToPage(ctx, it.page, ov)
			drawItem(ctx, it, this.deviceMatrix(it.page, ov), opacity)
			ctx.restore()
		}
		for (const [i, b] of dirty) {
			if (!this.onOverlay(ov, i)) continue
			const m = this.deviceMatrix(i, ov)
			const c = [apply(m, b[0], b[1]), apply(m, b[2], b[1]), apply(m, b[0], b[3]), apply(m, b[2], b[3])]
			const xs = c.map((p) => p[0]); const ys = c.map((p) => p[1])
			this.redraw(ov, Math.floor(Math.min(...xs)) - 2, Math.floor(Math.min(...ys)) - 2, Math.ceil(Math.max(...xs)) + 2, Math.ceil(Math.max(...ys)) + 2, i)
		}
	}

	/** draw all annotations again, e.g. because a font has been loaded */
	redrawOverlay() {
		if (this.ov) this.ov.stale = true
		if (this.job) this.dropJob()
		this.requestOverlay()
	}

	onOverlay(ov, i) {
		const r = ov.rects[i]
		return !!r && r.y + r.h >= ov.y && r.y <= ov.y + ov.h && this.ready(i)
	}

	/** redraw a rectangle (in pixels) of an overlay, on one page or on all of them */
	redraw(ov, x0, y0, x1, y1, only) {
		x0 = Math.max(0, x0); y0 = Math.max(0, y0)
		x1 = Math.min(ov.canvas.width, x1); y1 = Math.min(ov.canvas.height, y1)
		if (x1 <= x0 || y1 <= y0) return
		for (let i = only ?? 0; i <= (only ?? ov.rects.length - 1); i++) {
			if (!this.onOverlay(ov, i)) continue
			const list = []
			this.collect(ov, i, this.docBox(i, ov, x0, y0, x1, y1), list)
			for (const [, it] of list) this.ctxFor(ov, it) // makes sure that there is a canvas for it
			const m = this.deviceMatrix(i, ov)
			for (const ctx of [ov.under?.ctx, ov.ctx]) {
				if (!ctx) continue
				ctx.save()
				this.clipToPage(ctx, i, ov)
				ctx.beginPath()
				ctx.rect(x0, y0, x1 - x0, y1 - y0)
				ctx.clip()
				ctx.clearRect(x0, y0, x1 - x0, y1 - y0)
				for (const [, it, opacity] of list) if (this.ctxFor(ov, it) === ctx) drawItem(ctx, it, m, opacity)
				ctx.restore()
			}
		}
	}

	drawLive() {
		const ctx = this.lctx
		this.live.classList.toggle('zb-marker', !!this.liveMarker?.())
		const view = `${this.scale} ${this.sx} ${this.sy} ${this.live.width} ${this.live.height}`
		if (this.liveAppend?.(ctx, view)) return
		this.liveView = view
		if (this.liveUsed) {
			ctx.setTransform(1, 0, 0, 1, 0, 0)
			ctx.clearRect(0, 0, this.live.width, this.live.height)
		}
		this.liveUsed = !!this.liveWanted?.()
		if (!this.liveUsed) return
		ctx.save()
		this.liveDraw(ctx)
		ctx.restore()
	}
}

const isMarker = (it) => it.blend === 'multiply'

/** Render timings for performance tests: enabled by setting window.__zbStats = [] */
function stat(kind, page, t0, canvas, task) {
	if (Array.isArray(window.__zbStats)) {
		window.__zbStats.push({ kind, page, ms: Math.round(performance.now() - t0), mpx: +(canvas.width * canvas.height / 1e6).toFixed(1), at: Math.round(performance.now()), worker: !!task.inWorker?.() })
	}
}

function busy(viewer) {
	if (Array.isArray(window.__zbStats)) window.__zbBusy = !!(viewer._rendering || viewer._pending)
}

const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 3)

function el(tag, cls) {
	const e = document.createElement(tag)
	if (cls) e.className = cls
	return e
}
