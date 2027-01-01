// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Editing one text field: a textarea placed exactly over the text on the page, plus a
// small bar with "Done" and "Delete". While it is open, the canvas hides that item.

import { uid } from './model.js'
import { measureText, htmlBaseline, FONT_FAMILY, LINE_HEIGHT, TEXT_ASCENT } from './render.js'
import { ICONS } from './icons.js'
import { h } from './dom.js'
import { t } from '../l10n.js'

export class TextField {
	/**
	 * @param {object} o
	 * @param {import('./viewer.js').Viewer} o.viewer
	 * @param {import('./model.js').Model} o.model
	 * @param {HTMLElement} o.stage
	 * @param {object|null} o.item   existing text item, or null for a new one
	 * @param {{page:number,x:number,y:number}} o.at  document point for a new text
	 * @param {string} o.color
	 * @param {number} o.size  font size in document units (new text)
	 * @param {Function} o.onInput
	 * @param {Function} o.onClose
	 */
	constructor({ viewer, model, stage, item, at, color, size, onInput, onClose }) {
		this.v = viewer
		this.model = model
		this.stage = stage
		this.item = item
		this.onInput = onInput
		this.onClose = onClose
		this.page = item ? item.page : at.page
		this.color = item ? item.color : color
		this.size = item ? item.size : size
		if (item) {
			this.origin = { x: item.x, y: item.y }
			this.axes = { ux: item.ux, uy: item.uy, vx: item.vx, vy: item.vy }
		} else {
			// the tap marks the middle of the first line
			this.axes = viewer.screenAxes(this.page)
			const up = this.size * LINE_HEIGHT / 2
			this.origin = { x: at.x - this.axes.vx * up, y: at.y - this.axes.vy * up }
		}

		this.ta = h('textarea', { class: 'zb-textedit', rows: 1, placeholder: t('Type here …'), 'aria-label': t('Text'), spellcheck: 'false' })
		this.ta.value = item ? item.text : ''
		this.ta.addEventListener('input', () => { this.autosize(); this.onInput?.() })
		this.ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); this.close(false) } })

		const btn = (icon, label, cls, fn) => h('button', { type: 'button', class: 'zb-btn ' + cls, html: ICONS[icon], onclick: fn })
			.appendChild(h('span', { class: 'zb-keep' }, label)).parentElement
		this.bar = h('div', { class: 'zb-textbar' },
			btn('check', t('Done'), 'zb-primary', () => this.close(true)),
			item ? btn('trash', t('Delete'), '', () => this.remove()) : btn('close', t('Cancel'), '', () => this.close(false)))
		// keep the page from scrolling / drawing when the field itself is used
		for (const e of [this.ta, this.bar]) e.addEventListener('pointerdown', (ev) => ev.stopPropagation())
		stage.append(this.ta, this.bar)
		if (item) viewer.hiddenItemId = item.id
		viewer.requestOverlay()
		viewer.requestLive()
		this.position()
		this.ta.focus({ preventScroll: true })
		this.ta.setSelectionRange(this.ta.value.length, this.ta.value.length)
	}

	/** Is there anything that would be lost? */
	changed() {
		const text = this.ta.value.replace(/\s+$/, '')
		return this.item ? text !== this.item.text || this.color !== this.item.color || this.size !== this.item.size : text !== ''
	}

	/** keep the field over the text when the page is scrolled or zoomed */
	position() {
		const stage = this.v.stageRect()
		const [cx, cy] = this.v.docToClient(this.page, this.origin.x, this.origin.y)
		const px = this.size * this.v.scale
		Object.assign(this.ta.style, {
			left: (cx - stage.left) + 'px',
			// so that the letters are exactly where they will be drawn
			top: (cy - stage.top - (htmlBaseline() - TEXT_ASCENT) * px) + 'px',
			font: `${px}px/${LINE_HEIGHT} ${FONT_FAMILY}`,
			color: this.color,
		})
		this.ta.classList.toggle('zb-light', isLight(this.color))
		this.autosize()
	}

	autosize() {
		const { ta, bar } = this
		ta.style.height = 'auto'
		ta.style.height = ta.scrollHeight + 'px'
		ta.style.width = 'auto'
		ta.style.width = Math.max(this.size * this.v.scale * 2, ta.scrollWidth + 4) + 'px'
		// the buttons sit below the text, above it at the bottom of the screen, and never outside
		const W = this.v.width; const H = this.v.height
		const top = parseFloat(ta.style.top) || 0; const left = parseFloat(ta.style.left) || 0
		const bw = bar.offsetWidth; const bh = bar.offsetHeight
		let y = top + ta.offsetHeight + 6
		if (y + bh > H - 4 && top - bh - 6 >= 4) y = top - bh - 6
		Object.assign(bar.style, { left: Math.max(4, Math.min(W - bw - 4, left)) + 'px', top: Math.max(4, Math.min(H - bh - 4, y)) + 'px' })
	}

	setColor(c, focus = true) {
		this.color = c
		this.ta.style.color = c
		this.ta.classList.toggle('zb-light', isLight(c))
		this.onInput?.()
		if (focus) this.refocus()
	}

	setSize(sizeDoc) {
		this.size = sizeDoc
		this.position()
		this.onInput?.()
		this.refocus()
	}

	refocus() {
		// toolbar clicks take the focus away (and close the keyboard on tablets)
		setTimeout(() => { if (!this.closed) this.ta.focus({ preventScroll: true }) }, 0)
	}

	/** Save (true) or discard (false) and close. */
	close(save = true) {
		if (this.closed) return
		this.closed = true
		const text = this.ta.value.replace(/\s+$/, '')
		if (save && this.changed()) {
			const { w, h: height } = measureText(text, this.size)
			if (this.item) {
				const layer = this.model.layerOf(this.item.id)
				if (layer && !text) this.model.removeItem(layer, this.item)
				else if (layer) this.model.replaceItem(layer, this.item, { ...this.item, text, color: this.color, size: this.size, w, h: height })
			} else {
				this.model.addItem({
					id: uid(), type: 'text', page: this.page, text, color: this.color, size: this.size, opacity: 1, w, h: height,
					x: this.origin.x, y: this.origin.y, ...this.axes,
				})
			}
		}
		this.end()
	}

	remove() {
		if (this.closed) return
		this.closed = true
		const layer = this.item && this.model.layerOf(this.item.id)
		if (layer) this.model.removeItem(layer, this.item)
		this.end()
	}

	end() {
		this.ta.remove()
		this.bar.remove()
		this.v.hiddenItemId = null
		this.v.requestOverlay()
		this.v.requestLive()
		this.onClose?.()
	}
}

/** white or yellow text needs a dark background while typing */
function isLight(hex) {
	const n = parseInt(hex.slice(1), 16)
	return (n >> 16 & 255) * 0.299 + (n >> 8 & 255) * 0.587 + (n & 255) * 0.114 > 170
}
