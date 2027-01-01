// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Dialogs of the editor. The browser's own alert() and confirm() are not used: web views of mobile
// apps can suppress them, and then a failed save would go unnoticed.

import { focused, h, targetOf } from './dom.js'
import { t } from '../l10n.js'

const open = [] // from bottom to top
let parent = null

/** where dialogs are shown */
export const setDialogParent = (el) => { parent = el }

/** the dialog on top, or undefined */
export const topDialog = () => open[open.length - 1]

/** close everything without an answer (the editor is being closed) */
export function closeDialogs() {
	for (const d of open.slice().reverse()) d.close(null)
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select, textarea, a[href]'

/**
 * Minimal promise-based modal dialog.
 * @param {string} title
 * @param {(Node|string)[]} body
 * @param {{ label: string, value: any, primary?: boolean, check?: () => boolean|Promise<boolean> }[]} buttons
 *   check = return false to keep the dialog open (e.g. an invalid file name)
 * @param {(dialog: HTMLElement) => void} [onOpen]
 * @return {Promise<any>} value of the button; null for Escape or a click next to the dialog
 */
export function modal(title, body, buttons, onOpen) {
	if (!parent?.isConnected) return Promise.resolve(null) // the editor has been closed in the meantime
	return new Promise((resolve) => {
		const before = focused()
		let closed = false
		let checking = false
		const close = (value) => {
			if (closed) return
			closed = true
			open.splice(open.indexOf(self), 1)
			wrap.remove()
			if (before?.isConnected) before.focus?.({ preventScroll: true })
			resolve(value)
		}
		const choose = async (b) => {
			if (checking) return
			checking = true
			try {
				if (!b.check || await b.check()) close(b.value)
			} finally {
				checking = false
			}
		}
		const box = h('div', { class: 'zb-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' },
			h('h2', {}, title),
			h('div', { class: 'zb-dialog-body' }, body),
			h('div', { class: 'zb-dialog-buttons' }, buttons.map((b) => h('button', {
				type: 'button', class: 'zb-btn' + (b.primary ? ' zb-primary' : ''), onclick: () => choose(b),
			}, b.label))))
		const wrap = h('div', { class: 'zb-modal' }, box)
		let downOutside = false
		wrap.addEventListener('pointerdown', (e) => { downOutside = e.target === wrap })
		wrap.addEventListener('click', (e) => { if (e.target === wrap && downOutside) close(null) })
		const self = {
			box,
			close,
			/** keys are handed over by the editor, wherever the focus is */
			onKey(e) {
				const target = targetOf(e)
				const inside = box.contains(target)
				if (e.key === 'Escape') { e.preventDefault(); close(null) } else if (e.key === 'Tab') {
					const all = [...box.querySelectorAll(FOCUSABLE)]
					const at = all.indexOf(focused())
					const next = e.shiftKey ? (at <= 0 ? all.length - 1 : -1) : (at === -1 || at === all.length - 1 ? 0 : -1)
					if (next >= 0) { e.preventDefault(); all[next]?.focus() }
				} else if (e.key === 'Enter' && !(inside && target.tagName === 'BUTTON')) {
					const p = buttons.find((b) => b.primary)
					e.preventDefault()
					if (p) choose(p)
				} else if (!inside || (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
					e.preventDefault() // nothing outside the dialog reacts, and the browser does not save the page
					if (!inside) box.focus()
				}
			},
		}
		open.push(self)
		parent.append(wrap)
		;(box.querySelector('input') || box.querySelector('.zb-primary') || box).focus({ preventScroll: true })
		onOpen?.(box)
	})
}

/** message with a single button */
export const notice = (title, text) => modal(title, [h('p', {}, text)], [{ label: t('OK'), value: true, primary: true }])
