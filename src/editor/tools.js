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
// Samsung tablets (S Pen in Chrome / the Android WebView) do not report the side button at all:
// with the button held there is no pointerdown, only pointermoves with buttons=1 alternating
// with buttons=0, always at pressure 0. A real contact never has pressure 0 (the spec says 0.5
// without pressure support), so that pattern starts a "ghost" erase gesture. When the tip then
// touches the screen, Samsung sends an ordinary pointerdown (the button is invisible again), so a
// pen pointerdown during a ghost gesture continues it as a normal erase until the pen lifts.
// Samsung S Pen (Chrome / WebView on Galaxy tablets) does not follow the standard: the held side
// button is reported as buttons=1 ("pressed") on plain pointermoves, without any pointerdown,
// both while hovering (pressure 0) and on the screen (pressure > 0). A pen that is "pressed"
// without ever having gone down can only be that button, so it is treated as the eraser.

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
const GHOST_END_MS = 300 // Samsung side button: erasing ends this long after the last contact event
// a pen pointerdown this soon after the last "button held" hover event continues the erase
const GHOST_DOWN_MS = 200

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
		this.hover = null
		this.spaceDown = false
		const sc = viewer.scroller
		sc.addEventListener('pointerdown', (e) => this.onDown(e))
		sc.addEventListener('pointermove', (e) => this.onMove(e))
		sc.addEventListener('pointerup', (e) => this.onUp(e))
		sc.addEventListener('pointercancel', (e) => this.onUp(e))
		sc.addEventListener('pointerleave', () => { this.hover = null; this.v.requestLive() })
		sc.addEventListener('wheel', (e) => this.onWheel(e), { passive: false })
		sc.addEventListener('contextmenu', (e) => e.preventDefault())
		viewer.liveDraw = (ctx) => this.drawLive(ctx)
		// text frames and their resize handles live on the live layer: keep them in sync
		model.onChange(() => { if (this.s.tool === 'text') this.v.requestLive() })
		this.updateCursor()
	}

	setTool(t) {
		this.cancelAction()
		this.sel = null
		this.s.tool = t
		this.updateCursor()
	}

	updateCursor() {
		this.v.scroller.style.cursor = this.spaceDown ? 'grab' : this.s.tool === 'eraser' ? 'none' : this.s.tool === 'text' ? 'text' : 'crosshair'
	}

	/** length in document units for a length in screen pixels at the current zoom */
	docLen(px) { return px / this.v.scale }

	touches() { return [...this.pointers.values()].filter((p) => p.type === 'touch') }

	/** topmost text field under a document point (visible, unlocked layers only) */
	findText(pt) {
		const r = this.docLen(6)
		for (let li = this.model.layers.length - 1; li >= 0; li--) {
			const layer = this.model.layers[li]
			if (!layer.visible || layer.locked) continue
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
		const step = (t) => {
			const ms = Math.min(32, t - last)
			last = t
			this.v.scroller.scrollLeft -= vx * ms
			this.v.scroller.scrollTop -= vy * ms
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
			this.v.zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025)), e.clientX, e.clientY)
		}
	}

	onDown(e) {
		this.v.interacting(300)
		const g = this.action?.ghost ? this.action : null
		if (g && e.pointerType === 'pen' && performance.now() - g.lastBtn < GHOST_DOWN_MS) {
			// Samsung: the tip touches the screen while the side button is held. That arrives as a
			// plain pointerdown without any trace of the button, so keep erasing until the pen lifts.
			clearTimeout(g.ghostTimer)
			g.ghost = false
			g.id = e.pointerId
			this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })
			try { this.v.scroller.setPointerCapture(e.pointerId) } catch (er) { /* ignore */ }
			e.preventDefault()
			this.hover = { x: e.clientX, y: e.clientY }
			this.v.requestLive()
			return
		}
		if (g) this.cancelAction()
		this.stopInertia()
		if (e.pointerType === 'pen' && !this.s.penSeen) {
			this.s.penSeen = true
			this.hooks.onPenDetected?.()
		}
		// palm rejection: while the pen is on the screen, ignore touches completely
		if (e.pointerType === 'touch' && this.action?.pointerType === 'pen') return
		this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })
		try { this.v.scroller.setPointerCapture(e.pointerId) } catch (er) { /* ignore */ }
		e.preventDefault()

		if (e.pointerType === 'touch' && this.touches().length >= 2) {
			// second finger: drop the stroke the first finger started, zoom/pan instead
			this.cancelAction()
			const two = this.touches().slice(0, 2)
			this.action = { type: 'pinch', last: pinchInfo(two) }
			return
		}
		if (this.action?.type === 'pinch') return

		const isPen = e.pointerType === 'pen'
		// with the text tool a finger may also place text: tap vs. drag is decided on the way
		const grip = this.s.tool === 'shape' && !this.spaceDown && e.button <= 0 ? this.shapeHandleAt(e.clientX, e.clientY, e.pointerType) : null
		const fingerPans = e.pointerType === 'touch' && !this.fingerDraws() && this.s.tool !== 'text' && !grip
		if (e.button === 1 || (e.button === 2 && !isPen) || this.spaceDown || fingerPans) {
			this.action = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, pointerType: e.pointerType, samples: [] }
			this.v.scroller.style.cursor = 'grabbing'
			return
		}
		// Pen side (barrel) button or eraser end (Surface Pen, Lenovo/Wacom pens, S Pen):
		// browsers report them as button 2 / 5 or only in the `buttons` bitmask (2 / 32).
		const penEraser = penErases(e)
		if (e.button !== 0 && !penEraser) return

		const pt = this.v.toDoc(e.clientX, e.clientY)
		if (this.s.tool === 'text' && !penEraser) {
			this.hooks.beforeTextPointer?.()
			const grip = this.textHandleAt(e.clientX, e.clientY, e.pointerType)
			if (grip) {
				const it = grip.item
				const p0 = this.v.toDoc(e.clientX, e.clientY, it.page)
				this.model.beginGesture()
				this.action = { type: 'textResize', id: e.pointerId, pointerType: e.pointerType, item: it, layer: grip.layer, page: it.page, p0: this.alongDiagonal(it, p0) }
				return
			}
			const hit = this.findText(pt)
			this.action = { type: 'text', id: e.pointerId, pointerType: e.pointerType, cx: e.clientX, cy: e.clientY, x: e.clientX, y: e.clientY, pt, hit, page: hit ? hit.page : pt.page, samples: [] }
			return
		}
		if (penEraser || this.s.tool === 'eraser') {
			this.model.beginGesture()
			this.action = { type: 'erase', id: e.pointerId, page: pt.page, lx: pt.x, ly: pt.y, pointerType: e.pointerType }
			this.eraseTo(pt.x, pt.y)
			return
		}
		if (grip && !penEraser) {
			// drag a handle of the selected shape: move or resize it
			const it = grip.item
			this.model.beginGesture()
			this.action = { type: 'shapeEdit', id: e.pointerId, pointerType: e.pointerType, item: it, layer: grip.layer, kind: grip.kind, page: it.page, p0: this.v.toDoc(e.clientX, e.clientY, it.page) }
			return
		}
		if (!pt.inside) {
			if (this.s.tool === 'shape' && this.sel) { this.sel = null; this.v.requestLive() }
			return
		}
		if (this.s.tool === 'shape') {
			// a drag always draws a new shape; a tap selects the shape under it (see onUp)
			this.action = { type: 'shape', id: e.pointerId, page: pt.page, shape: this.s.shape, a: [pt.x, pt.y], b: [pt.x, pt.y], shift: e.shiftKey, pointerType: e.pointerType, cx: e.clientX, cy: e.clientY, far: 0 }
			this.armHold(this.action, e.clientX, e.clientY)
			return
		}
		this.action = { type: 'draw', id: e.pointerId, page: pt.page, tool: this.s.tool, pts: [pt.x, pt.y], shift: e.shiftKey, pointerType: e.pointerType }
		this.v.requestLive()
	}

	onMove(e) {
		if (this.action) this.v.interacting()
		const p = this.pointers.get(e.pointerId)
		if (p) { p.x = e.clientX; p.y = e.clientY }
		// Samsung side button (see the top of this file): "pressed" without a pointerdown
		const samsungButton = e.pointerType === 'pen' && e.type === 'pointermove' && (e.buttons & 1) !== 0 && !this.pointers.has(e.pointerId)
		const sa = this.action
		if (sa?.samsung && sa.id === e.pointerId && (!samsungButton || !(e.pressure > 0))) {
			// pen lifted or button released: this eraser gesture is over
			this.model.endGesture()
			this.action = null
		} else if (samsungButton && e.pressure > 0 && !sa) {
			const pt = this.v.toDoc(e.clientX, e.clientY)
			this.model.beginGesture()
			this.action = { type: 'erase', id: e.pointerId, page: pt.page, lx: pt.x, ly: pt.y, pointerType: 'pen', samsung: true }
		}
		// eraser circle: eraser tool, or the pen with its side button held (also while hovering)
		const penErase = penErases(e) || samsungButton
		if (e.pointerType !== 'touch' && (this.s.tool === 'eraser' || penErase || (this.action?.type === 'erase' && this.action.id === e.pointerId))) {
			this.hover = { x: e.clientX, y: e.clientY }
			this.v.requestLive()
		} else if (this.hover && e.pointerType !== 'touch') {
			this.hover = null
			this.v.requestLive()
		}
		let a = this.action
		// Samsung S Pen with the side button held: contact without pointerdown, pressure 0
		if (e.pointerType === 'pen' && e.pressure === 0 && (e.buttons & 1) && (!a || a.ghost)) {
			if (!a) {
				const pt = this.v.toDoc(e.clientX, e.clientY)
				this.model.beginGesture()
				a = this.action = { type: 'erase', ghost: true, id: e.pointerId, page: pt.page, lx: pt.x, ly: pt.y, pointerType: 'pen' }
				this.hover = { x: e.clientX, y: e.clientY }
			}
			a.lastBtn = performance.now()
			clearTimeout(a.ghostTimer)
			a.ghostTimer = setTimeout(() => { if (this.action === a) { this.model.endGesture(); this.action = null; this.hover = null; this.v.requestLive() } }, GHOST_END_MS)
			this.hover = { x: e.clientX, y: e.clientY }
		} else if (a?.ghost && e.pointerId === a.id) {
			// the buttons=0 events in between: keep the gesture, just follow the pen
			this.hover = { x: e.clientX, y: e.clientY }
			this.v.requestLive()
			return
		}
		if (!a && this.s.tool === 'text' && e.pointerType === 'mouse' && !this.spaceDown) {
			this.v.scroller.style.cursor = this.textHandleAt(e.clientX, e.clientY, 'mouse') ? 'nwse-resize' : 'text'
		}
		if (!a && this.s.tool === 'shape' && e.pointerType === 'mouse' && !this.spaceDown) {
			const h = this.shapeHandleAt(e.clientX, e.clientY, 'mouse')
			this.v.scroller.style.cursor = !h ? 'crosshair' : h.kind === 'move' ? 'move' : 'grab'
		}
		if (!a) return
		// side button pressed in the middle of a stroke / shape: drop it and erase from here on
		if (penErase && a.id === e.pointerId && (a.type === 'draw' || a.type === 'shape')) {
			this.cancelAction()
			const pt = this.v.toDoc(e.clientX, e.clientY, a.page)
			this.model.beginGesture()
			a = this.action = { type: 'erase', id: e.pointerId, page: a.page, lx: pt.x, ly: pt.y, pointerType: e.pointerType }
		}
		if (a.type === 'pinch') {
			const two = this.touches().slice(0, 2)
			if (two.length < 2) return
			const now = pinchInfo(two)
			if (a.last.d > 0) this.v.zoomBy(now.d / a.last.d, now.x, now.y)
			this.v.scroller.scrollLeft -= now.x - a.last.x
			this.v.scroller.scrollTop -= now.y - a.last.y
			a.last = now
			return
		}
		if (a.id !== e.pointerId) return
		if (a.type === 'pan') {
			this.v.scroller.scrollLeft -= e.clientX - a.x
			this.v.scroller.scrollTop -= e.clientY - a.y
			a.x = e.clientX; a.y = e.clientY
			a.samples.push({ t: performance.now(), x: e.clientX, y: e.clientY })
			if (a.samples.length > 8) a.samples.shift()
			return
		}
		if (a.type === 'textResize') {
			// scale with the corner handle, the top-left corner stays put
			const it = a.item
			const now = this.alongDiagonal(it, this.v.toDoc(e.clientX, e.clientY, a.page))
			const f = a.p0 > 0 ? now / a.p0 : 1
			const size = Math.min(Math.max(it.size * f, this.docLen(6)), it.size * 20)
			const k = size / it.size
			const next = { ...it, size, w: it.w * k, h: it.h * k }
			this.model.gestureSetItems(a.layer, a.layer.items.map((x) => (x.id === it.id ? next : x)))
			this.v.requestLive()
			return
		}
		if (a.type === 'text') {
			if (!a.moved && Math.hypot(e.clientX - a.cx, e.clientY - a.cy) < TAP_SLOP) return
			if (!a.moved) {
				a.moved = true
				if (a.hit) {
					a.layer = this.model.layerOf(a.hit.id)
					this.model.beginGesture()
				}
			}
			if (a.hit && a.layer) {
				// move the text field with the pointer
				const now = this.v.toDoc(e.clientX, e.clientY, a.page)
				const moved = { ...a.hit, x: a.hit.x + now.x - a.pt.x, y: a.hit.y + now.y - a.pt.y }
				this.model.gestureSetItems(a.layer, a.layer.items.map((it) => (it.id === a.hit.id ? moved : it)))
			} else {
				// drag on empty space: scroll
				this.v.scroller.scrollLeft -= e.clientX - a.x
				this.v.scroller.scrollTop -= e.clientY - a.y
				a.samples.push({ t: performance.now(), x: e.clientX, y: e.clientY })
				if (a.samples.length > 8) a.samples.shift()
			}
			a.x = e.clientX; a.y = e.clientY
			this.v.requestLive()
			return
		}
		if (a.type === 'shapeEdit') {
			const it = a.item
			const g = this.editGeom(it, it.geom, a.kind, a.p0, this.v.toDoc(e.clientX, e.clientY, a.page))
			const next = shapeItem(it.shape, g, it)
			this.model.gestureSetItems(a.layer, a.layer.items.map((x) => (x.id === it.id ? next : x)))
			this.v.requestLive()
			return
		}
		if (a.type === 'shape') {
			const pt = this.v.toDoc(e.clientX, e.clientY, a.page)
			a.b = [pt.x, pt.y]
			a.far = Math.max(a.far, Math.hypot(e.clientX - a.cx, e.clientY - a.cy))
			if (a.far >= TAP_SLOP && this.sel) this.sel = null // drawing a new shape: drop the selection
			a.shift = e.shiftKey
			if (!a.perfect && Math.hypot(e.clientX - a.hx, e.clientY - a.hy) > HOLD_SLOP) this.armHold(a, e.clientX, e.clientY)
			this.v.requestLive()
			return
		}
		const evs = e.getCoalescedEvents?.() || []
		for (const ev of (evs.length ? evs : [e])) {
			const pt = this.v.toDoc(ev.clientX, ev.clientY, a.page)
			if (a.type === 'erase') {
				this.eraseTo(pt.x, pt.y)
			} else {
				a.shift = ev.shiftKey
				const n = a.pts.length
				if (Math.hypot(pt.x - a.pts[n - 2], pt.y - a.pts[n - 1]) >= this.docLen(0.75)) a.pts.push(pt.x, pt.y)
				a.end = [pt.x, pt.y]
			}
		}
		this.v.requestLive()
	}

	onUp(e) {
		this.pointers.delete(e.pointerId)
		const a = this.action
		if (!a) return
		if (a.type === 'pinch') {
			if (this.touches().length < 2) this.action = null
			return
		}
		if (a.id !== e.pointerId) return
		this.action = null
		if (a.type === 'pan') {
			this.updateCursor()
			if (a.pointerType === 'touch' && e.type !== 'pointercancel') this.startInertia(a.samples)
		}
		else if (a.type === 'erase' || a.type === 'textResize') { clearTimeout(a.ghostTimer); this.model.endGesture() }
		else if (a.type === 'text') {
			if (a.moved && a.hit && a.layer) this.model.endGesture()
			else if (a.moved && a.pointerType === 'touch' && e.type !== 'pointercancel') this.startInertia(a.samples)
			else if (!a.moved && e.type !== 'pointercancel') {
				// tap: edit the tapped text field, or create a new one (only on a page)
				if (a.hit) this.hooks.onTextTap?.(a.hit, null)
				else if (a.pt.inside) this.hooks.onTextTap?.(null, a.pt)
			}
		}
		else if (a.type === 'shape') {
			clearTimeout(a.holdTimer)
			if (e.type === 'pointercancel') { /* nothing */ } else if (a.far < TAP_SLOP) {
				// tap: select the shape under it (or nothing)
				this.sel = this.shapeAt(this.v.toDoc(e.clientX, e.clientY, a.page), a.pointerType)?.id || null
			} else {
				const it = this.buildShape(a)
				if (it) { this.model.addItem(it); this.sel = it.id }
			}
		}
		else if (a.type === 'shapeEdit') this.model.endGesture()
		else if (a.type === 'draw' && e.type !== 'pointercancel') {
			const it = this.buildItem(a)
			if (it) this.model.addItem(it)
		}
		this.v.requestLive()
	}

	cancelAction() {
		clearTimeout(this.action?.holdTimer)
		clearTimeout(this.action?.ghostTimer)
		if (['erase', 'textResize', 'shapeEdit'].includes(this.action?.type)) this.model.endGesture()
		if (this.action?.type === 'text' && this.action.moved && this.action.layer) this.model.endGesture()
		this.action = null
		this.v.requestLive()
	}

	buildItem(a) {
		const marker = a.tool === 'marker'
		let pts
		if (a.shift && a.end) {
			pts = [a.pts[0], a.pts[1], ...snapLine(a.pts[0], a.pts[1], a.end[0], a.end[1])]
		} else {
			pts = a.pts.slice()
			if (pts.length === 2) pts.push(pts[0] + this.docLen(0.01), pts[1]) // a dot
			pts = simplify(pts, this.docLen(0.35))
		}
		return {
			id: uid(), type: 'stroke', page: a.page, tool: a.tool, paths: [pts],
			color: this.s.color,
			width: this.docLen(marker ? this.s.markerWidth : this.s.width),
			opacity: marker ? 0.4 : 1,
			blend: marker ? 'multiply' : undefined,
			cap: marker ? 'butt' : 'round',
		}
	}

	/** text frame with a little padding (document units) */
	textFrame(it) {
		const pad = this.docLen(3)
		return textCorners({ ...it, x: it.x - (it.ux + it.vx) * pad, y: it.y - (it.uy + it.vy) * pad, w: it.w + 2 * pad, h: it.h + 2 * pad })
	}

	/** resize handle (bottom-right corner of the text frame) under a client point */
	textHandleAt(clientX, clientY, pointerType) {
		const reach = pointerType === 'touch' ? 22 : 12
		for (const i of this.v.visibleRange(0)) {
			for (let li = this.model.layers.length - 1; li >= 0; li--) {
				const layer = this.model.layers[li]
				if (!layer.visible || layer.locked) continue
				for (const it of this.v.itemsOnPage(layer, i)) {
					if (it.type !== 'text' || it.id === this.v.hiddenItemId) continue
					const [hx, hy] = this.textFrame(it)[2]
					const [cx, cy] = this.v.docToClient(i, hx, hy)
					if (Math.hypot(cx - clientX, cy - clientY) <= reach) return { item: it, layer }
				}
			}
		}
		return null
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
			if (it?.geom && layer.visible && !layer.locked) return { item: it, layer }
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
			if (d <= reach && (!best || d < best.d)) best = { ...s, kind: h.kind, d }
		}
		return best
	}

	/** topmost editable shape whose outline is near a document point */
	shapeAt(pt, pointerType) {
		const r = this.docLen(pointerType === 'touch' ? 16 : 8)
		for (let li = this.model.layers.length - 1; li >= 0; li--) {
			const layer = this.model.layers[li]
			if (!layer.visible || layer.locked) continue
			for (let k = layer.items.length - 1; k >= 0; k--) {
				const it = layer.items[k]
				if (it.geom && it.page === pt.page && itemHit(it, pt.x, pt.y, pt.x, pt.y, r)) return it
			}
		}
		return null
	}

	/** new geometry while a handle is dragged from document point p0 to p */
	editGeom(it, g0, kind, p0, p) {
		const g = { ...g0 }
		if (kind === 'move') {
			const dx = p.x - p0.x; const dy = p.y - p0.y
			g.a = [g0.a[0] + dx, g0.a[1] + dy]
			g.b = [g0.b[0] + dx, g0.b[1] + dy]
			return g
		}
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

	/** change color / width of the selected shape (toolbar), one undo step */
	restyleSelection(patch) {
		const s = this.selectedShape()
		if (!s) return false
		const it = s.item
		this.model.replaceItem(s.layer, it, shapeItem(it.shape, it.geom, { id: it.id, page: it.page, color: it.color, width: it.width, ...patch }))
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
		const r = this.v.overlay.getBoundingClientRect()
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

	eraseTo(x, y) {
		const a = this.action
		const r = this.docLen(this.s.eraserSize / 2)
		for (const layer of this.model.layers) {
			if (!layer.visible || layer.locked) continue
			let changed = false
			const out = []
			for (const it of layer.items) {
				if (it.page !== a.page) { out.push(it); continue }
				if (it.type === 'stroke') {
					const res = eraseStrokePartially(it, a.lx, a.ly, x, y, r)
					if (res === null) out.push(it)
					else { changed = true; out.push(...res) }
				} else if (itemHit(it, a.lx, a.ly, x, y, r)) {
					changed = true // text fields are removed as a whole
				} else {
					out.push(it)
				}
			}
			if (changed) this.model.gestureSetItems(layer, out)
		}
		a.lx = x; a.ly = y
	}

	drawLive(ctx) {
		const a = this.action
		if (a?.type === 'draw' || (a?.type === 'shape' && a.far >= TAP_SLOP)) {
			const it = a.type === 'draw' ? this.buildItem(a) : this.buildShape(a)
			if (it) {
				this.v.clipToPage(ctx, a.page)
				drawItem(ctx, it, this.v.deviceMatrix(a.page))
			}
		}
		if (this.s.tool === 'text') this.drawTextFrames(ctx)
		if (this.s.tool === 'shape' && a?.type !== 'shape') this.drawSelection(ctx)
		if (this.hover) {
			const r = this.v.overlay.getBoundingClientRect()
			const d = this.v.dpr
			ctx.setTransform(1, 0, 0, 1, 0, 0)
			ctx.beginPath()
			ctx.arc((this.hover.x - r.left) * d, (this.hover.y - r.top) * d, this.s.eraserSize / 2 * d, 0, Math.PI * 2)
			ctx.lineWidth = d
			ctx.strokeStyle = 'rgba(0,0,0,0.8)'
			ctx.stroke()
			ctx.setLineDash([3 * d, 3 * d])
			ctx.strokeStyle = 'rgba(255,255,255,0.9)'
			ctx.stroke()
		}
	}
}

Tools.prototype.drawTextFrames = function (ctx) {
	// dashed frames show which text fields can be tapped / dragged
	const d = this.v.dpr
	for (const i of this.v.visibleRange(0)) {
		const m = this.v.deviceMatrix(i)
		for (const layer of this.model.layers) {
			if (!layer.visible || layer.locked) continue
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
