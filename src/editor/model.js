// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Document model: layers containing immutable items, plus an undo history.
//
// Item types (all coordinates are in "document units": PDF user space for PDFs,
// image pixels for images):
//   stroke: { id, type:'stroke', page, tool, paths:[number[] (x0,y0,x1,y1,...)],
//             color, width, opacity, blend, cap }  shapes also have { shape, geom }
//   text:   { id, type:'text', page, x, y, ux, uy, vx, vy, size, color, opacity, text, w, h }
//           (x,y) = top-left corner, (ux,uy) = unit "right" vector, (vx,vy) = unit "down" vector
//
// Items and item arrays are never changed in place: every edit makes a new array. Snapshots for
// undo therefore only keep references, and render caches can use the array identity as key.

let idCounter = 0
export const uid = (p = 'i') => p + Date.now().toString(36) + (idCounter++).toString(36)

// shown as the layer name in other PDF programs
export function newLayer(name = 'Zeichenbrett') {
	return { id: uid('l'), name, visible: true, locked: false, opacity: 1, items: [] }
}

const MAX_UNDO = 200

export class Model {
	constructor() {
		this.layers = [newLayer()]
		this.activeId = this.layers[0].id
		this.extra = null // state of the image a drawing belongs to, JSON-serialisable
		this.undoStack = []
		this.redoStack = []
		this.listeners = new Set()
		// Every state of the document has its own number. Saving remembers the number of the state
		// that was written, so later changes (also ones made while the file is being uploaded) stay
		// "unsaved", and undoing back to the saved state counts as saved again.
		this.rev = 0
		this.savedRev = 0
		this.lastRev = 0
		this.gesture = null // 'started' | 'changed' while a multi-step edit is running
		// Edits whose visible effect is smaller than the items they change (erasing a part of a long line):
		// { from, to, page, box }, collected until the viewer has shown them
		this.areas = []
	}

	onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
	emit(kind = 'items') { for (const fn of this.listeners) fn(kind) }

	get active() { return this.layers.find((l) => l.id === this.activeId) || this.layers[this.layers.length - 1] }

	get dirty() { return this.rev !== this.savedRev }

	/** the state with this number has been written to the file */
	markSaved(rev = this.rev) {
		this.savedRev = rev
		this.emit('saved')
	}

	snapshot() {
		return { layers: this.layers.map((l) => ({ ...l })), activeId: this.activeId, rev: this.rev }
	}

	restore(s) {
		this.layers = s.layers.map((l) => ({ ...l }))
		this.activeId = s.activeId
		this.rev = s.rev
	}

	touch() { this.rev = ++this.lastRev }

	/** Call before every undoable mutation. */
	checkpoint() {
		this.gesture = null
		this.undoStack.push(this.snapshot())
		if (this.undoStack.length > MAX_UNDO) this.undoStack.shift()
		this.redoStack.length = 0
		this.touch()
	}

	undo() {
		this.gesture = null
		if (!this.undoStack.length) return false
		this.redoStack.push(this.snapshot())
		this.restore(this.undoStack.pop())
		this.emit('all')
		return true
	}

	redo() {
		this.gesture = null
		if (!this.redoStack.length) return false
		this.undoStack.push(this.snapshot())
		this.restore(this.redoStack.pop())
		this.emit('all')
		return true
	}

	addItem(item, layer = this.active) {
		this.checkpoint()
		layer.items = [...layer.items, item]
		this.emit('items')
	}

	replaceItem(layer, oldItem, newItem) {
		this.checkpoint()
		layer.items = layer.items.map((it) => (it.id === oldItem.id ? newItem : it))
		this.emit('items')
	}

	removeItem(layer, item) {
		this.checkpoint()
		layer.items = layer.items.filter((it) => it.id !== item.id)
		this.emit('items')
	}

	/** layer that contains the item with this id */
	layerOf(id) {
		return this.layers.find((l) => l.items.some((it) => it.id === id))
	}

	/**
	 * Multi-step edits (eraser drag, moving a shape) that become ONE undo step. The step is only
	 * created with the first real change, so a gesture that changes nothing leaves no trace.
	 */
	beginGesture() {
		this.gesture = 'started'
	}

	/** @param {{ page: number, box: number[] }} [area]  the only place where something looks different now */
	gestureSetItems(layer, items, area) {
		if (this.gesture !== 'changed') {
			this.redoBefore = this.redoStack.slice()
			this.checkpoint()
			this.gesture = 'changed'
		} else this.touch()
		if (this.areas.length > 200) this.areas = []
		if (area) this.areas.push({ from: layer.items, to: items, ...area })
		layer.items = items
		this.emit('items')
	}

	endGesture() {
		this.gesture = null
	}

	/** take back everything the running gesture has changed */
	abortGesture() {
		const changed = this.gesture === 'changed'
		this.gesture = null
		if (!changed) return
		this.restore(this.undoStack.pop())
		this.redoStack = this.redoBefore
		this.emit('all')
	}

	isEmpty() { return this.layers.every((l) => l.items.length === 0) }

	toJSON() {
		return {
			version: 1,
			activeId: this.activeId,
			extra: this.extra,
			layers: this.layers.map((l) => ({
				id: l.id, name: l.name, visible: l.visible, locked: l.locked, opacity: l.opacity,
				items: l.items.map(serializeItem),
			})),
		}
	}

	/** Load a stored drawing. The data comes from a file, so nothing in it is trusted. */
	load(json) {
		if (!json || !Array.isArray(json.layers) || !json.layers.length) return
		this.layers = json.layers.filter((l) => l && typeof l === 'object').map((l) => ({
			id: typeof l.id === 'string' && l.id ? l.id : uid('l'),
			name: String(l.name ?? 'Zeichenbrett'),
			visible: l.visible !== false,
			locked: false, // version 1.0 could lock layers, there is no way to unlock them any more
			opacity: finite(l.opacity) ? Math.min(1, Math.max(0, l.opacity)) : 1,
			items: (Array.isArray(l.items) ? l.items : []).map(deserializeItem).filter(Boolean),
		}))
		// New strokes go on top of everything. Files of version 1.0 can have a hidden or transparent
		// top layer, a stroke would vanish or turn pale in there.
		const top = this.layers[this.layers.length - 1]
		if (!top || !top.visible || top.opacity < 1) this.layers.push(newLayer())
		this.activeId = this.layers[this.layers.length - 1].id
		this.extra = json.extra && typeof json.extra === 'object' ? json.extra : null
		this.undoStack = []
		this.redoStack = []
		this.gesture = null
		this.touch()
		this.savedRev = this.rev
	}
}

const round = (v) => Math.round(v * 100) / 100
const finite = Number.isFinite

function serializeItem(it) {
	if (it.type === 'stroke') {
		return { ...it, paths: it.paths.map((p) => Array.from(p, round)) }
	}
	return { ...it }
}

const HEX = /^#[0-9a-f]{6}$/i
const point = (p) => Array.isArray(p) && p.length === 2 && p.every(finite)

function deserializeItem(it) {
	if (!it || !Number.isInteger(it.page) || it.page < 0) return null
	const out = {
		...it,
		id: typeof it.id === 'string' && it.id ? it.id : uid(),
		color: HEX.test(it.color) ? it.color : '#000000',
		opacity: finite(it.opacity) ? Math.min(1, Math.max(0, it.opacity)) : 1,
	}
	if (it.type === 'stroke' && Array.isArray(it.paths) && finite(it.width) && it.width > 0) {
		out.paths = it.paths.filter((p) => Array.isArray(p) && p.length >= 2 && p.length % 2 === 0 && p.every(finite))
		if (!out.paths.length) return null
		const g = it.geom
		if (g && !(typeof it.shape === 'string' && point(g.a) && point(g.b) && g.axes && ['ux', 'uy', 'vx', 'vy'].every((k) => finite(g.axes[k])))) {
			delete out.geom // without valid handles a shape is just a stroke
			delete out.shape
		}
		return out
	}
	if (it.type === 'text' && typeof it.text === 'string' && it.size > 0 && ['x', 'y', 'ux', 'uy', 'vx', 'vy', 'size', 'w', 'h'].every((k) => finite(it[k]))) return out
	return null
}
