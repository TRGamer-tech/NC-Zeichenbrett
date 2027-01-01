// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Pointer input. Deliberately simple: strokes are NOT selectable objects, so putting
// the pen down always draws a new stroke (no hitboxes that grab and move old lines).
//
//   pen / marker : draw (hold Shift for a straight line)
//   shape        : line, arrow, double arrow, rectangle, ellipse, triangle (drag from corner to corner).
//                  Hold still for a moment (or hold Shift) and it snaps: square, circle, equilateral
//                  triangle, lines in 15° steps. The new shape is selected; tap a shape's outline to
//                  select an older one. Only its handles move / resize it: any drag that does not
//                  start on a handle draws a new shape, so shapes never get moved by accident.
//   eraser       : removes only what it touches, on all drawings
//   text         : tap = new text field or edit an existing one, drag a text field = move it,
//                  drag the round handle at its corner = resize it (it stays real text, so it
//                  is sharp at any size).
//                  Text fields can only be grabbed with this tool, never while drawing.
//   two fingers, middle/right mouse button, Space + drag : pan,  Ctrl + wheel / pinch : zoom
//
// Stylus devices (S Pen, Surface Pen, Lenovo/Wacom pens, Apple Pencil: all report
// pointerType "pen"): once a pen has been used, one finger pans and only the pen draws
// (remembered per device). settings.fingerMode = 'auto' | 'draw' | 'scroll'.
// The pen's side (barrel) button or eraser end erases, also when pressed in the middle of a
// stroke; while the pen hovers with the button held, the eraser circle shows what will go.
// Samsung tablets (S Pen in Chrome / the Android WebView) do not report the side button like
// that. While the pen hovers with the button held, there is no pointerdown, only pointermoves
// with buttons=1 alternating with buttons=0, always at pressure 0 (a real contact never has
// pressure 0). When the tip touches the screen with the button held, the browser gets no events
// at all, so erasing with the button held is impossible there. Instead, a short click of the
// button while hovering switches between the current tool and the eraser (hooks.onToggleEraser).

import { uid } from './model.js'
import { simplify, eraseStrokePartially, itemHit, textCorners } from './geometry.js'
import { drawItem } from './render.js'
import { t } from '../l10n.js'

export const TOOLS = {
	pen: { label: () => t('Pen'), key: 'p' },
	marker: { label: () => t('Highlighter'), key: 'm' },
	shape: { label: () => t('Shapes'), key: 's' },
	eraser: { label: () => t('Eraser'), key: 'e' },
	text: { label: () => t('Text'), key: 't' },
}

export const SHAPES = {
	rect: () => t('Rectangle'),
	ellipse: () => t('Ellipse'),
	triangle: () => t('Triangle'),
	line: () => t('Line'),
	arrow: () => t('Arrow'),
	doubleArrow: () => t('Double arrow'),
}

const TAP_SLOP = 8 // px a tap may move before it counts as a drag
const HOLD_MS = 1000 // holding still this long while drawing a shape makes it "perfect"
const HOLD_SLOP = 6 // px the pointer may wobble while holding still
const PEN_ERASE_BUTTONS = 2 | 32 // barrel button, eraser end
const SBTN_GAP_MS = 300 // Samsung side button: released when no "pressed" hover event came for this long
const SBTN_CLICK_MS = 1000 // a press shorter than this is a click; longer holds do nothing
// A second finger starts a pinch only while the first one has just begun. Later on it is a palm or
// a stray contact, and must not throw away the stroke that is being drawn.
const PINCH_MS = 350
const PINCH_SLOP = 24
const PALM_MS = 1000 // a touch this soon after the pen was near the screen is probably the hand
const PEN_LOST_MS = 5000 // a pen that touches the screen sends something all the time

/** pen side button / eraser end pressed? (button 2 / 5 on down, bitmask 2 / 32 always) */
const penErases = (e) => e.pointerType === 'pen' && (e.button === 2 || e.button === 5 || (e.buttons & PEN_ERASE_BUTTONS) !== 0)

export class Tools {
	constructor(viewer, model, settings, hooks = {}) {
		this.v = viewer
		this.model = model
		this.s = settings
		this.hooks = hooks
		this.pointers = new Map()
		this.action = null
		this.spaceDown = false
		this.lastPen = -Infinity
		// circle that shows what the eraser removes: an element, moving it costs nothing
		this.eraser = document.createElement('div')
		this.eraser.className = 'zb-eraser'
		viewer.stage.append(this.eraser)
		const sc = viewer.scroller
		sc.addEventListener('pointerdown', (e) => this.onDown(e))
		sc.addEventListener('pointermove', (e) => this.onMove(e))
		sc.addEventListener('pointerup', (e) => this.onUp(e))
		sc.addEventListener('pointercancel', (e) => this.onUp(e))
		sc.addEventListener('pointerleave', () => this.showEraser(null))
		sc.addEventListener('wheel', (e) => this.onWheel(e), { passive: false })
		sc.addEventListener('contextmenu', (e) => e.preventDefault())
		viewer.liveDraw = (ctx) => this.drawLive(ctx)
		viewer.liveAppend = (ctx, view) => this.appendLive(ctx, view)
		viewer.drawingOn = () => this.action?.page
		viewer.liveMarker = () => this.action?.type === 'draw' && this.action.tool === 'marker'
		viewer.liveWanted = () => this.s.tool === 'text' || !!(this.sel && this.s.tool === 'shape')
			|| this.action?.type === 'draw' || this.action?.type === 'shape'
		// text frames and shape handles live on the live layer: redraw them when the drawing changes
		// (otherwise the handles of an erased or undone shape stay until the next pointer move)
		model.onChange(() => { if (this.s.tool === 'text' || this.sel) this.v.requestLive() })
		this.updateCursor()
	}

	destroy() {
		this.stopInertia()
		clearTimeout(this.sbtn?.timer)
		clearTimeout(this.action?.holdTimer)
		this.sbtn = this.action = null
	}

	setTool(tool) {
		this.finishAction()
		this.sel = null
		this.s.tool = tool
		this.showEraser(null)
		this.updateCursor()
		this.v.requestLive()
	}

	updateCursor() {
		this.v.scroller.style.cursor = this.spaceDown ? 'grab' : this.s.tool === 'eraser' ? 'none' : this.s.tool === 'text' ? 'text' : 'crosshair'
	}

	/** eraser circle at the pointer, or hidden */
	showEraser(e) {
		if (!e) {
			if (this.eraserShown) this.eraser.style.display = 'none'
			this.eraserShown = false
			return
		}
		const r = this.v.stageRect()
		const d = this.s.eraserSize
		if (!this.eraserShown || this.eraserSize !== d) Object.assign(this.eraser.style, { display: 'block', width: d + 'px', height: d + 'px' })
		this.eraserShown = true
		this.eraserSize = d
		this.eraser.style.transform = `translate(${e.clientX - r.left - d / 2}px, ${e.clientY - r.top - d / 2}px)`
	}

	/** length in document units for a length in screen pixels at the current zoom */
	docLen(px) { return px / this.v.scale }

	touches() { return [...this.pointers.values()].filter((p) => p.type === 'touch') }

	/** topmost text field under a document point (visible layers only) */
	findText(pt) {
		const r = this.docLen(6)
		for (let li = this.model.layers.length - 1; li >= 0; li--) {
			const layer = this.model.layers[li]
			if (!layer.visible) continue
			for (let k = layer.items.length - 1; k >= 0; k--) {
				const it = layer.items[k]
				if (it.type === 'text' && it.page === pt.page && itemHit(it, pt.x, pt.y, pt.x, pt.y, r)) return it
			}
		}
		return null
	}

	/** Does a single finger draw (true) or pan (false)? */
	fingerDraws() {
		if (this.s.fingerMode === 'draw') return true
		if (this.s.fingerMode === 'scroll') return false
		return !this.s.penSeen
	}

	stopInertia() {
		cancelAnimationFrame(this._inertia)
		this._inertia = 0
	}

	/** keep scrolling with the finger's release speed, slowing down smoothly */
	startInertia(samples) {
		const now = performance.now()
		const recent = samples.filter((s) => now - s.t < 100)
		if (recent.length < 2) return
		const a = recent[0]; const b = recent[recent.length - 1]
		const dt = b.t - a.t
		if (dt <= 0) return
		let vx = (b.x - a.x) / dt; let vy = (b.y - a.y) / dt // px per ms
		let last = now
		const step = (time) => {
			const ms = Math.min(32, Math.max(0, time - last))
			last = time
			this.v.scrollBy(-vx * ms, -vy * ms)
			const decay = Math.pow(0.995, ms)
			vx *= decay; vy *= decay
			if (Math.hypot(vx, vy) > 0.02) this._inertia = requestAnimationFrame(step)
			else this._inertia = 0
		}
		this._inertia = requestAnimationFrame(step)
	}

	onWheel(e) {
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault()
			// pinching on a trackpad arrives as many small steps, a mouse wheel as few large ones
			const k = e.deltaMode === 1 ? 0.05 : Math.abs(e.deltaY) < 40 ? 0.008 : 0.0025
			this.v.zoomBy(Math.exp(-e.deltaY * k), e.clientX, e.clientY)
		}
	}

	onDown(e) {
		const isPen = e.pointerType === 'pen'
		const isTouch = e.pointerType === 'touch'
		const penQuiet = performance.now() - this.lastPen > PEN_LOST_MS
		if (isPen) this.lastPen = performance.now()
		// the scrollbars belong to the browser
		const sc = this.v.scroller
		const box = sc.getBoundingClientRect()
		if (e.clientX - box.left >= sc.clientWidth || e.clientY - box.top >= sc.clientHeight) return
		if (this.sbtn) { clearTimeout(this.sbtn.timer); this.sbtn = null } // touching: not a button click
		this.stopInertia()
		if (isPen && !this.s.penSeen) {
			this.s.penSeen = true
			this.hooks.onPenDetected?.()
		}
		// palm rejection: while the pen is on the screen, ignore touches completely
		if (isTouch && this.action?.pointerType === 'pen' && !penQuiet) return
		// There is only one pen and one mouse. If they are pressed again (or the pen has not sent anything
		// for a long time), the end of their last action got lost.
		const before = this.action?.pointerType
		if (!isTouch && before === e.pointerType || before === 'pen' && penQuiet) {
			this.finishAction()
			for (const [id, p] of this.pointers) if (p.type !== 'touch') this.pointers.delete(id)
		}
		this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })
		try { sc.setPointerCapture(e.pointerId) } catch (er) { /* ignore */ }
		e.preventDefault()
		if (!this.action) this.hooks.onPointerDown?.()

		if (isTouch && this.touches().length >= 2) {
			const a = this.action
			if (a && a.type !== 'pinch' && a.type !== 'pan' && performance.now() - a.t0 > PINCH_MS && a.far > PINCH_SLOP) return
			// second finger: drop what the first finger has started, zoom / pan instead
			this.abortAction()
			this.action = { type: 'pinch', last: pinchInfo(this.touches()) }
			return
		}
		// the hand was down before the pen: the pen always wins
		if (isPen && this.action && this.action.pointerType !== 'pen') this.abortAction()
		if (this.action) return // one thing at a time

		const start = { id: e.pointerId, pointerType: e.pointerType, t0: performance.now(), cx: e.clientX, cy: e.clientY, far: 0 }
		// with the text tool a finger may also place text: tap vs. drag is decided on the way
		const palm = isTouch && performance.now() - this.lastPen < PALM_MS
		const grip = this.s.tool === 'shape' && !this.spaceDown && e.button <= 0 && !palm ? this.shapeHandleAt(e.clientX, e.clientY, e.pointerType) : null
		const fingerPans = isTouch && !this.fingerDraws() && this.s.tool !== 'text' && !grip
		if (e.button === 1 || (e.button === 2 && !isPen) || this.spaceDown || fingerPans) {
			this.action = { ...start, type: 'pan', x: e.clientX, y: e.clientY, samples: [] }
			sc.style.cursor = 'grabbing'
			return
		}
		this.v.interacting(300) // hold back page rendering, the first strokes must not stutter
		// Pen side (barrel) button or eraser end (Surface Pen, Lenovo/Wacom pens, S Pen):
		// browsers report them as button 2 / 5 or only in the `buttons` bitmask (2 / 32).
		const penEraser = penErases(e)
		if (e.button !== 0 && !penEraser) return

		const pt = this.v.toDoc(e.clientX, e.clientY)
		if (this.s.tool === 'text' && !penEraser) {
			this.hooks.beforeTextPointer?.()
			const hit = this.findText(pt)
			const handle = this.textHandleAt(e.clientX, e.clientY, e.pointerType)
			// the reach of the handle covers all of a short text: inside the text only its very corner resizes
			if (handle && (handle.item !== hit || handle.dist <= 10)) {
				const it = handle.item
				this.model.beginGesture()
				this.action = { ...start, type: 'textResize', item: it, layer: handle.layer, page: it.page, p0: this.alongDiagonal(it, this.v.toDoc(e.clientX, e.clientY, it.page)) }
				return
			}
			this.action = { ...start, type: 'text', x: e.clientX, y: e.clientY, pt, hit, page: hit ? hit.page : pt.page, samples: [] }
			if (hit) {
				const [hx, hy] = this.v.docToClient(hit.page, hit.x, hit.y)
				this.action.grab = [hx - e.clientX, hy - e.clientY]
			}
			return
		}
		if (penEraser || this.s.tool === 'eraser') {
			if (this.v.ready(pt.page)) this.startErasing(e, pt, start)
			return
		}
		if (grip) {
			// drag a handle of the selected shape: move or resize it (after a small movement, and
			// without jumping to the pointer if it was not hit exactly)
			this.model.beginGesture()
			this.action = { ...start, type: 'shapeEdit', item: grip.item, layer: grip.layer, kind: grip.kind, page: grip.item.page, grab: [grip.c[0] - e.clientX, grip.c[1] - e.clientY] }
			return
		}
		if (!pt.inside) {
			if (this.s.tool === 'shape' && this.sel) { this.sel = null; this.v.requestLive() }
			return
		}
		if (this.s.tool === 'shape') {
			// a drag always draws a new shape; a tap selects the shape under it (see onUp)
			this.action = { ...start, type: 'shape', page: pt.page, shape: this.s.shape, a: [pt.x, pt.y], b: [pt.x, pt.y], shift: e.shiftKey }
			this.armHold(this.action, e.clientX, e.clientY)
			return
		}
		this.action = { ...start, type: 'draw', page: pt.page, tool: this.s.tool, pts: [pt.x, pt.y], shift: e.shiftKey }
		this.v.requestLive()
	}

	startErasing(e, pt, start) {
		this.model.beginGesture()
		this.action = { ...start, type: 'erase', page: pt.page, lx: pt.x, ly: pt.y }
		this.eraseTo(pt.x, pt.y)
	}

	onMove(e) {
		if (e.pointerType === 'pen') this.lastPen = performance.now()
		if (this.action && this.action.type !== 'pan') this.v.interacting()
		const p = this.pointers.get(e.pointerId)
		if (p) { p.x = e.clientX; p.y = e.clientY }
		// The button or pen was released without a pointerup (e.g. while a browser dialog was open)
		if (this.action?.id === e.pointerId && e.buttons === 0 && e.pointerType !== 'touch') this.onUp(e)
		// Samsung side button (see the top of this file): "pressed" while hovering, without a pointerdown
		if (e.pointerType === 'pen' && (e.buttons & 1) && e.pressure === 0 && !this.pointers.has(e.pointerId) && !this.action) {
			const now = performance.now()
			const b = this.sbtn || (this.sbtn = { start: now })
			b.last = now
			clearTimeout(b.timer)
			b.timer = setTimeout(() => {
				if (this.sbtn !== b) return
				this.sbtn = null
				if (b.last - b.start < SBTN_CLICK_MS) this.hooks.onToggleEraser?.()
			}, SBTN_GAP_MS)
		}
		// eraser circle: eraser tool, or the pen with its side button held (also while hovering)
		const penErase = penErases(e)
		if (e.pointerType !== 'touch' && (this.s.tool === 'eraser' || penErase || (this.action?.type === 'erase' && this.action.id === e.pointerId))) {
			this.showEraser(e)
		} else if (e.pointerType !== 'touch') this.showEraser(null)
		let a = this.action
		if (!a && this.s.tool === 'text' && e.pointerType === 'mouse' && !this.spaceDown) {
			this.v.scroller.style.cursor = this.textHandleAt(e.clientX, e.clientY, 'mouse') ? 'nwse-resize' : 'text'
		}
		if (!a && this.s.tool === 'shape' && e.pointerType === 'mouse' && !this.spaceDown) {
			const h = this.shapeHandleAt(e.clientX, e.clientY, 'mouse')
			this.v.scroller.style.cursor = !h ? 'crosshair' : h.kind === 'move' ? 'move' : 'grab'
		}
		if (!a) return
		if (a.type === 'pinch') {
			const two = this.touches()
			if (two.length < 2) return
			const now = pinchInfo(two)
			this.v.zoomBy(a.last.d > 0 && now.d > 0 ? now.d / a.last.d : 1, now.x, now.y, now.x - a.last.x, now.y - a.last.y)
			a.last = now
			return
		}
		if (a.id !== e.pointerId) return
		a.far = Math.max(a.far, Math.hypot(e.clientX - a.cx, e.clientY - a.cy))
		// side button pressed in the middle of a stroke / shape: drop it and erase from here on
		if (penErase && (a.type === 'draw' || a.type === 'shape')) {
			this.abortAction()
			this.startErasing(e, this.v.toDoc(e.clientX, e.clientY, a.page), a)
			a = this.action
		}
		if (a.type === 'pan') {
			this.v.scrollBy(a.x - e.clientX, a.y - e.clientY)
			this.sample(a, e)
			return
		}
		if (a.type === 'textResize') {
			if (a.far < TAP_SLOP) return
			// scale with the corner handle, the top-left corner stays put
			const it = a.item
			const now = this.alongDiagonal(it, this.v.toDoc(e.clientX, e.clientY, a.page))
			const f = a.p0 > 0 ? now / a.p0 : 1
			const size = Math.min(Math.max(it.size * f, Math.min(it.size, this.docLen(6))), it.size * 20)
			const k = size / it.size
			this.changeItem(a, { ...it, size, w: it.w * k, h: it.h * k })
			return
		}
		if (a.type === 'text') {
			if (a.far < TAP_SLOP) return
			if (!a.moved) {
				a.moved = true
				if (a.hit) {
					a.layer = this.model.layerOf(a.hit.id)
					this.model.beginGesture()
				}
			}
			if (a.hit && a.layer) {
				this.changeItem(a, this.movedText(a.hit, e.clientX, e.clientY, a.grab))
			} else {
				// drag on empty space: scroll
				this.v.scrollBy(a.x - e.clientX, a.y - e.clientY)
			}
			this.sample(a, e)
			this.v.requestLive()
			return
		}
		if (a.type === 'shapeEdit') {
			if (a.far < (a.pointerType === 'touch' ? TAP_SLOP : 3)) return
			const it = a.item
			const x = e.clientX + a.grab[0]; const y = e.clientY + a.grab[1]
			if (a.kind === 'move') this.changeItem(a, this.movedShape(it, x, y))
			else this.changeItem(a, shapeItem(it.shape, this.editGeom(it, it.geom, a.kind, this.v.toDoc(x, y, a.page)), it))
			return
		}
		if (a.type === 'shape') {
			const pt = this.v.toDoc(e.clientX, e.clientY, a.page)
			a.b = [pt.x, pt.y]
			if (a.far >= TAP_SLOP && this.sel) this.sel = null // drawing a new shape: drop the selection
			a.shift = e.shiftKey
			if (!a.perfect && Math.hypot(e.clientX - a.hx, e.clientY - a.hy) > HOLD_SLOP) this.armHold(a, e.clientX, e.clientY)
			this.v.requestLive()
			return
		}
		if (a.type === 'erase') {
			// erasing continues on the next page
			const over = this.v.toDoc(e.clientX, e.clientY)
			if (over.inside && over.page !== a.page) { a.page = over.page; a.lx = over.x; a.ly = over.y }
		}
		const evs = e.getCoalescedEvents?.() || []
		const toDoc = this.v.docMapper(a.page)
		for (const ev of (evs.length ? evs : [e])) {
			const [x, y] = toDoc(ev.clientX, ev.clientY)
			if (a.type === 'erase') {
				this.eraseTo(x, y)
			} else {
				a.shift = ev.shiftKey
				const n = a.pts.length
				if (Math.hypot(x - a.pts[n - 2], y - a.pts[n - 1]) >= this.docLen(0.75)) a.pts.push(x, y)
				a.end = [x, y]
			}
		}
		this.v.requestLive()
	}

	sample(a, e) {
		a.x = e.clientX; a.y = e.clientY
		a.samples.push({ t: performance.now(), x: e.clientX, y: e.clientY })
		if (a.samples.length > 8) a.samples.shift()
	}

	/** show the changed version of the item an action works on */
	changeItem(a, next) {
		this.model.gestureSetItems(a.layer, a.layer.items.map((x) => (x.id === next.id ? next : x)))
		this.v.requestLive()
	}

	/** text field with its corner at client point (x, y) + grab; it can be moved to another page */
	movedText(it, x, y, grab) {
		const over = this.v.toDoc(x, y)
		const page = over.inside ? over.page : it.page
		// the point under the pointer stays on the page, so a text field can never get lost
		const [cx, cy] = this.v.clampToPage(page, x, y)
		const p = this.v.toDoc(cx + grab[0], cy + grab[1], page)
		return { ...it, page, x: p.x, y: p.y, ...(page === it.page ? {} : this.v.screenAxes(page)) }
	}

	/** shape with its move grip at client point (x, y); it can be moved to another page */
	movedShape(it, x, y) {
		const g = it.geom
		const old = this.shapeHandles(it).pop().c
		const a = this.v.docToClient(it.page, ...g.a); const b = this.v.docToClient(it.page, ...g.b)
		const mid = [(a[0] + b[0]) / 2 + x - old[0], (a[1] + b[1]) / 2 + y - old[1]]
		const over = this.v.toDoc(...mid)
		const page = over.inside ? over.page : it.page
		const [cx, cy] = this.v.clampToPage(page, ...mid) // the middle stays on the page
		const dx = x - old[0] + cx - mid[0]; const dy = y - old[1] + cy - mid[1]
		const p = this.v.toDoc(a[0] + dx, a[1] + dy, page); const q = this.v.toDoc(b[0] + dx, b[1] + dy, page)
		const geom = { ...g, a: [p.x, p.y], b: [q.x, q.y], axes: page === it.page ? g.axes : this.v.screenAxes(page) }
		return shapeItem(it.shape, geom, { ...it, page })
	}

	onUp(e) {
		this.pointers.delete(e.pointerId)
		const a = this.action
		if (!a) return
		if (a.type === 'pinch') {
			const left = this.touches()
			if (left.length < 2) this.action = null
			else a.last = pinchInfo(left) // one of three fingers: go on with the other two
			return
		}
		if (a.id !== e.pointerId) return
		const cancelled = e.type === 'pointercancel'
		// The browser cancels a touch when it recognises a palm. A pen stroke that gets interrupted by
		// the system is worth keeping, undo is one tap away.
		if (cancelled && a.pointerType !== 'pen') { this.abortAction(); return }
		if (a.type === 'pan') {
			this.action = null
			this.updateCursor()
			if (a.pointerType === 'touch') this.startInertia(a.samples)
			return
		}
		if (cancelled && (a.type === 'text' || a.type === 'shape') && a.far < TAP_SLOP) { this.abortAction(); return }
		if (a.type === 'text' && !a.moved) {
			// tap: edit the tapped text field, or create a new one (only on a page)
			this.action = null
			if (a.hit) this.hooks.onTextTap?.(a.hit, null)
			else if (a.pt.inside) this.hooks.onTextTap?.(null, a.pt)
		} else if (a.type === 'textResize' && a.far < TAP_SLOP) {
			this.abortAction()
			this.hooks.onTextTap?.(a.item, null)
		} else if (a.type === 'shape' && a.far < TAP_SLOP) {
			// tap: select the shape under it (or nothing)
			this.abortAction()
			this.sel = this.shapeAt(this.v.toDoc(e.clientX, e.clientY, a.page), a.pointerType)?.id || null
		} else {
			this.finishAction()
			if (a.type === 'text' && !a.hit && a.pointerType === 'touch') this.startInertia(a.samples)
		}
		this.v.requestLive()
	}

	/** end the running action and keep its result */
	finishAction() {
		const a = this.action
		if (!a) return
		this.action = null
		clearTimeout(a.holdTimer)
		if (a.type === 'draw') {
			const it = this.buildItem(a)
			if (it) this.model.addItem(it)
		} else if (a.type === 'shape') {
			const it = a.far >= TAP_SLOP ? this.buildShape(a) : null
			if (it) { this.model.addItem(it); this.sel = it.id }
		} else if (a.type === 'pan') this.updateCursor()
		else if (['erase', 'textResize', 'shapeEdit', 'text'].includes(a.type)) this.model.endGesture()
		this.v.requestLive()
	}

	/** end the running action as if it had never happened */
	abortAction() {
		const a = this.action
		if (!a) return
		this.action = null
		clearTimeout(a.holdTimer)
		if (['erase', 'textResize', 'shapeEdit', 'text'].includes(a.type)) this.model.abortGesture()
		if (a.type === 'pan') this.updateCursor()
		this.v.requestLive()
	}

	buildItem(a) {
		const marker = a.tool === 'marker'
		let pts
		if (a.shift && a.end) {
			pts = [a.pts[0], a.pts[1], ...snapLine(a.pts[0], a.pts[1], a.end[0], a.end[1])]
		} else {
			pts = a.pts.slice()
			if (pts.length === 2) {
				if (marker) return null // flat ends: a tap would only leave a hairline
				pts.push(pts[0] + this.docLen(0.01), pts[1]) // a dot
			}
			pts = simplify(pts, this.docLen(0.35))
		}
		return { id: uid(), type: 'stroke', page: a.page, tool: a.tool, paths: [pts], ...this.strokeStyle(a.tool) }
	}

	strokeStyle(tool) {
		return tool === 'marker'
			? { color: this.s.color, width: this.docLen(this.s.markerWidth), opacity: 0.4, blend: 'multiply', cap: 'butt' }
			: { color: this.s.color, width: this.docLen(this.s.width), opacity: 1, cap: 'round' }
	}

	/** text frame with a little padding (document units) */
	textFrame(it) {
		const pad = this.docLen(3)
		return textCorners({ ...it, x: it.x - (it.ux + it.vx) * pad, y: it.y - (it.uy + it.vy) * pad, w: it.w + 2 * pad, h: it.h + 2 * pad })
	}

	/** resize handle (bottom-right corner of the text frame) near a client point */
	textHandleAt(clientX, clientY, pointerType) {
		const reach = pointerType === 'touch' ? 22 : 12
		let best = null
		for (const i of this.v.visibleRange(0)) {
			for (let li = this.model.layers.length - 1; li >= 0; li--) {
				const layer = this.model.layers[li]
				if (!layer.visible) continue
				for (const it of this.v.itemsOnPage(layer, i)) {
					if (it.type !== 'text' || it.id === this.v.hiddenItemId) continue
					const [hx, hy] = this.textFrame(it)[2]
					const [cx, cy] = this.v.docToClient(i, hx, hy)
					const dist = Math.hypot(cx - clientX, cy - clientY)
					if (dist <= reach && (!best || dist < best.dist)) best = { item: it, layer, dist }
				}
			}
		}
		return best
	}

	/** position of a document point along the text's diagonal (top-left = 0) */
	alongDiagonal(it, p) {
		const dx = it.ux * it.w + it.vx * it.h
		const dy = it.uy * it.w + it.vy * it.h
		return ((p.x - it.x) * dx + (p.y - it.y) * dy) / Math.hypot(dx, dy)
	}

	/** (re)start the "hold still" timer of a shape gesture at client point (x, y) */
	armHold(a, x, y) {
		clearTimeout(a.holdTimer)
		a.hx = x; a.hy = y
		a.holdTimer = setTimeout(() => {
			if (this.action !== a || a.perfect) return
			// only once the shape has a size: holding at the start point does nothing
			if (Math.hypot(a.b[0] - a.a[0], a.b[1] - a.a[1]) < this.docLen(10)) return
			a.perfect = true
			try { navigator.vibrate?.(15) } catch (e) { /* not allowed */ }
			this.v.requestLive()
		}, HOLD_MS)
	}

	/**
	 * Shape item from a shape gesture. Shapes are ordinary strokes (one or more paths), so the
	 * eraser, undo, saving and the PDF export need nothing special. `geom` keeps what is needed
	 * to move / resize the shape later; the eraser drops it (a cut shape is just a stroke).
	 * Shapes are built in screen orientation, so a rectangle stays upright on rotated PDF pages.
	 */
	buildShape(a) {
		const axes = this.v.screenAxes(a.page)
		const f = frame(a.a, axes)
		let [dx, dy] = f.toS(a.b)
		if (Math.hypot(dx, dy) < this.docLen(2)) return null
		const perfect = !!(a.perfect || a.shift)
		if (perfect) [dx, dy] = perfectDelta(a.shape, dx, dy)
		const geom = { a: a.a.slice(), b: f.toD(dx, dy), perfect, axes, head: this.docLen(14) }
		return shapeItem(a.shape, geom, { id: a.itemId || (a.itemId = uid()), page: a.page, color: this.s.color, width: this.docLen(this.s.width) })
	}

	// ------------------------------------------------- selected shape (shape tool only)
	selectedShape() {
		if (!this.sel) return null
		for (const layer of this.model.layers) {
			const it = layer.items.find((x) => x.id === this.sel)
			if (it?.geom && layer.visible) return { item: it, layer }
		}
		this.sel = null // erased, undone or hidden
		return null
	}

	/** handles of a shape in client coordinates: corners / end points, plus the move grip */
	shapeHandles(it) {
		const g = it.geom
		const f = frame(g.a, g.axes)
		const [bx, by] = f.toS(g.b)
		const pts = LINES.has(it.shape)
			? [['a', g.a], ['b', g.b]]
			: [[0, f.toD(0, 0)], [1, f.toD(bx, 0)], [2, f.toD(bx, by)], [3, f.toD(0, by)]]
		const out = pts.map(([kind, [x, y]]) => ({ kind, c: this.v.docToClient(it.page, x, y) }))
		const xs = out.map((h) => h.c[0]); const ys = out.map((h) => h.c[1])
		// the move grip sits above the shape, never on or inside it
		out.push({ kind: 'move', c: [(Math.min(...xs) + Math.max(...xs)) / 2, Math.min(...ys) - 30] })
		return out
	}

	/** handle of the selected shape under a client point */
	shapeHandleAt(clientX, clientY, pointerType) {
		const s = this.selectedShape()
		if (!s) return null
		const reach = pointerType === 'touch' ? 22 : 12
		let best = null
		for (const h of this.shapeHandles(s.item)) {
			const d = Math.hypot(h.c[0] - clientX, h.c[1] - clientY)
			if (d <= reach && (!best || d < best.d)) best = { ...s, kind: h.kind, c: h.c, d }
		}
		return best
	}

	/** topmost editable shape whose outline is near a document point */
	shapeAt(pt, pointerType) {
		const r = this.docLen(pointerType === 'touch' ? 16 : 8)
		for (let li = this.model.layers.length - 1; li >= 0; li--) {
			const layer = this.model.layers[li]
			if (!layer.visible) continue
			for (let k = layer.items.length - 1; k >= 0; k--) {
				const it = layer.items[k]
				if (it.geom && it.page === pt.page && itemHit(it, pt.x, pt.y, pt.x, pt.y, r)) return it
			}
		}
		return null
	}

	/** new geometry while an end point or corner is dragged to document point p */
	editGeom(it, g0, kind, p) {
		const g = { ...g0 }
		if (kind === 'a' || kind === 'b') {
			// line end point; a "perfect" line keeps snapping to 15° steps
			const fixed = kind === 'a' ? g0.b : g0.a
			const f = frame(fixed, g0.axes)
			let [dx, dy] = f.toS([p.x, p.y])
			if (g0.perfect) [dx, dy] = perfectDelta(it.shape, dx, dy)
			g[kind] = f.toD(dx, dy)
			return g
		}
		// box corner k: the opposite corner stays put, a perfect shape keeps its proportions
		const f = frame(g0.a, g0.axes)
		const [bx, by] = f.toS(g0.b)
		const corners = [[0, 0], [bx, 0], [bx, by], [0, by]]
		const F = corners[(kind + 2) % 4]
		const [px, py] = f.toS([p.x, p.y])
		let qx = px - F[0]; let qy = py - F[1]
		if (g0.perfect) [qx, qy] = perfectDelta(it.shape, qx, qy)
		g.a = f.toD(F[0], F[1])
		g.b = f.toD(F[0] + qx, F[1] + qy)
		return g
	}

	/**
	 * Change color / width of the selected shape (toolbar). One undo step, or with `live` one step for
	 * all changes until model.endGesture(), for dragging around in the color picker.
	 */
	restyleSelection(patch, live = false) {
		const s = this.selectedShape()
		if (!s) return false
		const it = s.item
		if (Object.entries(patch).every(([k, v]) => it[k] === v)) return true
		const next = shapeItem(it.shape, it.geom, { ...it, ...patch })
		if (live) {
			if (!this.model.gesture) this.model.beginGesture()
			this.model.gestureSetItems(s.layer, s.layer.items.map((x) => (x.id === it.id ? next : x)))
		} else this.model.replaceItem(s.layer, it, next)
		return true
	}

	deleteSelection() {
		const s = this.selectedShape()
		if (!s) return false
		this.model.removeItem(s.layer, s.item)
		this.sel = null
		return true
	}

	drawSelection(ctx) {
		const s = this.selectedShape()
		if (!s) return
		const d = this.v.dpr
		const r = this.v.stageRect()
		const hs = this.shapeHandles(s.item).map((h) => ({ ...h, x: (h.c[0] - r.left) * d, y: (h.c[1] - r.top) * d }))
		const blue = 'rgba(0, 103, 158, 1)'
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		const move = hs.pop()
		if (!LINES.has(s.item.shape)) {
			ctx.beginPath()
			hs.forEach((h, k) => { if (k) ctx.lineTo(h.x, h.y); else ctx.moveTo(h.x, h.y) })
			ctx.closePath()
			ctx.lineWidth = d
			ctx.setLineDash([4 * d, 3 * d])
			ctx.strokeStyle = blue
			ctx.stroke()
			ctx.setLineDash([])
		}
		// connector to the move grip
		const top = hs.reduce((m, h) => (h.y < m.y ? h : m))
		ctx.beginPath()
		ctx.moveTo(move.x, move.y + 9 * d)
		ctx.lineTo(move.x, top.y)
		ctx.lineWidth = d
		ctx.strokeStyle = blue
		ctx.stroke()
		for (const h of hs) {
			ctx.beginPath()
			ctx.arc(h.x, h.y, 6 * d, 0, Math.PI * 2)
			ctx.fillStyle = '#fff'
			ctx.fill()
			ctx.lineWidth = 2 * d
			ctx.strokeStyle = blue
			ctx.stroke()
		}
		// move grip: blue dot with a four-way arrow
		ctx.beginPath()
		ctx.arc(move.x, move.y, 10 * d, 0, Math.PI * 2)
		ctx.fillStyle = blue
		ctx.fill()
		ctx.beginPath()
		const a = 6 * d; const w = 2.5 * d
		for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
			ctx.moveTo(move.x, move.y)
			ctx.lineTo(move.x + ux * a, move.y + uy * a)
			ctx.moveTo(move.x + ux * a - uy * w - ux * w, move.y + uy * a + ux * w - uy * w)
			ctx.lineTo(move.x + ux * a, move.y + uy * a)
			ctx.lineTo(move.x + ux * a + uy * w - ux * w, move.y + uy * a - ux * w - uy * w)
		}
		ctx.lineWidth = 1.5 * d
		ctx.strokeStyle = '#fff'
		ctx.stroke()
	}

	/** erase from the last position to document point (x, y) */
	eraseTo(x, y) {
		const a = this.action
		const r = this.docLen(this.s.eraserSize / 2)
		for (const layer of this.model.layers) {
			if (!layer.visible) continue
			let out = null // copied only when something is touched
			let width = 0
			let whole = false
			layer.items.forEach((it, i) => {
				let keep = null
				if (it.page === a.page) {
					if (it.type === 'stroke') {
						keep = eraseStrokePartially(it, a.lx, a.ly, x, y, r)
						if (keep) width = Math.max(width, it.width)
					} else if (itemHit(it, a.lx, a.ly, x, y, r)) { keep = []; whole = true } // text fields are removed as a whole
				}
				if (keep && !out) out = layer.items.slice(0, i)
				if (!out) return
				if (keep) out.push(...keep)
				else out.push(it)
			})
			if (!out) continue
			// cut ink reaches at most this far from the way of the eraser
			const reach = r * 1.5 + width * 2
			this.model.gestureSetItems(layer, out, whole ? null : {
				page: a.page, box: [Math.min(a.lx, x) - reach, Math.min(a.ly, y) - reach, Math.max(a.lx, x) + reach, Math.max(a.ly, y) + reach],
			})
		}
		a.lx = x; a.ly = y
	}

	// ---------------------------------------------------------------- live layer
	/**
	 * Draw only the new part of a running pen stroke, so that a long stroke costs as little as a short
	 * one. Returns false if everything has to be redrawn: the view has changed, or it is not a plain
	 * pen stroke (with transparent ink, overlapping pieces would show).
	 */
	appendLive(ctx, view) {
		const a = this.action
		if (a?.type !== 'draw' || a.tool !== 'pen' || a.shift || a.view !== view) return false
		const n = a.pts.length
		if (n <= a.drawn) return true
		ctx.save()
		this.v.clipToPage(ctx, a.page)
		this.strokeLive(ctx, a, a.pts.slice(Math.max(0, a.drawn - 2)))
		ctx.restore()
		a.drawn = n
		return true
	}

	strokeLive(ctx, a, pts) {
		drawItem(ctx, { type: 'stroke', paths: [pts], ...this.strokeStyle(a.tool) }, this.v.deviceMatrix(a.page))
	}

	drawLive(ctx) {
		const a = this.action
		if (a?.type === 'draw') {
			this.v.clipToPage(ctx, a.page)
			if (a.shift) {
				const it = this.buildItem(a)
				if (it) drawItem(ctx, it, this.v.deviceMatrix(a.page))
				a.view = null
			} else {
				// the points as they are: thinning them out on every frame made long strokes slow
				this.strokeLive(ctx, a, a.pts.slice())
				a.view = this.v.liveView
				a.drawn = a.pts.length
			}
		} else if (a?.type === 'shape' && a.far >= TAP_SLOP) {
			const it = this.buildShape(a)
			if (it) {
				this.v.clipToPage(ctx, a.page)
				drawItem(ctx, it, this.v.deviceMatrix(a.page))
			}
		}
		if (this.s.tool === 'text') this.drawTextFrames(ctx)
		if (this.s.tool === 'shape' && a?.type !== 'shape') this.drawSelection(ctx)
	}
}

Tools.prototype.drawTextFrames = function (ctx) {
	// dashed frames show which text fields can be tapped / dragged
	const d = this.v.dpr
	for (const i of this.v.visibleRange(0)) {
		const m = this.v.deviceMatrix(i)
		for (const layer of this.model.layers) {
			if (!layer.visible) continue
			for (const it of this.v.itemsOnPage(layer, i)) {
				if (it.type !== 'text' || it.id === this.v.hiddenItemId) continue
				const c = this.textFrame(it).map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]])
				ctx.setTransform(1, 0, 0, 1, 0, 0)
				ctx.beginPath()
				c.forEach(([px, py], k) => { if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py) })
				ctx.closePath()
				ctx.lineWidth = d
				ctx.setLineDash([4 * d, 3 * d])
				ctx.strokeStyle = 'rgba(0, 103, 158, 0.9)'
				ctx.stroke()
				ctx.setLineDash([])
				// resize handle
				ctx.beginPath()
				ctx.arc(c[2][0], c[2][1], 6 * d, 0, Math.PI * 2)
				ctx.fillStyle = '#fff'
				ctx.fill()
				ctx.lineWidth = 2 * d
				ctx.strokeStyle = 'rgba(0, 103, 158, 1)'
				ctx.stroke()
			}
		}
	}
}

const LINES = new Set(['line', 'arrow', 'doubleArrow'])

/** screen-aligned frame at document point o: toS = document -> (right, down), toD = back */
function frame(o, { ux, uy, vx, vy }) {
	return {
		toS: ([x, y]) => [(x - o[0]) * ux + (y - o[1]) * uy, (x - o[0]) * vx + (y - o[1]) * vy],
		toD: (sx, sy) => [o[0] + sx * ux + sy * vx, o[1] + sx * uy + sy * vy],
	}
}

/** square / circle, equilateral triangle, or a line in 15° steps */
function perfectDelta(shape, dx, dy) {
	const sgn = (v) => (v < 0 ? -1 : 1)
	if (LINES.has(shape)) return snapLine(0, 0, dx, dy)
	if (shape === 'triangle') return [dx, sgn(dy) * Math.abs(dx) * Math.sqrt(3) / 2]
	const m = Math.max(Math.abs(dx), Math.abs(dy))
	return [sgn(dx) * m, sgn(dy) * m]
}

/** stroke paths of a shape from its geometry */
function shapePaths(shape, g, width) {
	const f = frame(g.a, g.axes)
	const [dx, dy] = f.toS(g.b)
	const path = (pts) => pts.flatMap(([sx, sy]) => f.toD(sx, sy))
	// closed outline: run over the first corner once more so the joint looks like the others
	const closed = (pts) => path([...pts, pts[0], pts[1]])
	const head = (tx, ty, fx, fy) => {
		const len = Math.hypot(tx - fx, ty - fy)
		const hl = Math.min(len * 0.45, Math.max(width * 4, g.head || 0))
		const ang = Math.atan2(ty - fy, tx - fx)
		const w = Math.PI / 7
		return path([
			[tx - hl * Math.cos(ang - w), ty - hl * Math.sin(ang - w)],
			[tx, ty],
			[tx - hl * Math.cos(ang + w), ty - hl * Math.sin(ang + w)],
		])
	}
	switch (shape) {
	case 'rect':
		return [closed([[0, 0], [dx, 0], [dx, dy], [0, dy]])]
	case 'ellipse': {
		const cx = dx / 2; const cy = dy / 2; const rx = Math.abs(dx) / 2; const ry = Math.abs(dy) / 2
		const n = 96
		const pts = []
		for (let i = 0; i < n; i++) pts.push([cx + rx * Math.cos(i / n * 2 * Math.PI), cy + ry * Math.sin(i / n * 2 * Math.PI)])
		return [closed(pts)]
	}
	case 'triangle': {
		// the tip always points up on the screen
		const l = Math.min(0, dx); const r = Math.max(0, dx); const top = Math.min(0, dy); const bottom = Math.max(0, dy)
		return [closed([[(l + r) / 2, top], [r, bottom], [l, bottom]])]
	}
	default: { // line, arrow, doubleArrow
		const paths = [path([[0, 0], [dx, dy]])]
		if (shape === 'arrow' || shape === 'doubleArrow') paths.push(head(dx, dy, 0, 0))
		if (shape === 'doubleArrow') paths.push(head(0, 0, dx, dy))
		return paths
	}
	}
}

function shapeItem(shape, geom, { id, page, color, width }) {
	return { id, type: 'stroke', page, tool: 'pen', shape, geom, paths: shapePaths(shape, geom, width), color, width, opacity: 1, cap: 'round' }
}

/** middle and distance of the first two fingers */
function pinchInfo(t) {
	return { x: (t[0].x + t[1].x) / 2, y: (t[0].y + t[1].y) / 2, d: Math.hypot(t[0].x - t[1].x, t[0].y - t[1].y) }
}

/** straight line, snapped to 15° steps */
function snapLine(x0, y0, x1, y1) {
	const len = Math.hypot(x1 - x0, y1 - y0)
	const step = Math.PI / 12
	const ang = Math.round(Math.atan2(y1 - y0, x1 - x0) / step) * step
	return [x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len]
}
