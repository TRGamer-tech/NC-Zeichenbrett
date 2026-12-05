// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Admin + personal settings: changes are saved with the "Save" button.
import { t } from './l10n.js'

function valueOf(el) {
	return el.type === 'checkbox' ? el.checked : el.value
}

function init(root) {
	const scope = root.dataset.scope
	const status = root.querySelector('.zeichenbrett-status')
	const button = root.querySelector('.zeichenbrett-save')
	const fields = [...root.querySelectorAll('[data-type]')]
	let saved = new Map(fields.map((f) => [f, valueOf(f)]))

	const changed = () => fields.filter((f) => valueOf(f) !== saved.get(f))
	const show = (text, kind) => {
		status.textContent = text
		status.classList.toggle('success', kind === 'ok')
		status.classList.toggle('error', kind === 'error')
	}
	const update = () => {
		const dirty = changed().length > 0
		button.disabled = !dirty
		if (dirty) show(t('Unsaved changes'), '')
		else if (status.textContent === t('Unsaved changes')) show('', '')
	}

	root.addEventListener('change', update)
	button.addEventListener('click', async () => {
		button.disabled = true
		try {
			for (const el of changed()) {
				const type = el.dataset.type
				const data = scope === 'admin' ? { type, enabled: el.checked } : { type, value: el.value }
				const res = await fetch(window.OC.generateUrl('/apps/zeichenbrett/settings/' + scope), {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						requesttoken: window.OC.requestToken || document.head.dataset.requesttoken || '',
					},
					body: JSON.stringify(data),
				})
				if (!res.ok) throw new Error('HTTP ' + res.status)
				saved.set(el, valueOf(el))
			}
			show(t('Saved'), 'ok')
		} catch (err) {
			console.error('[zeichenbrett]', err)
			show(t('Could not save the setting'), 'error')
		}
		update()
	})
	window.addEventListener('beforeunload', (e) => {
		if (changed().length) e.preventDefault()
	})
	saved = new Map(fields.map((f) => [f, valueOf(f)]))
}

// Pen test: shows what the browser reports for pen, side button and eraser end
function initPenTest(root) {
	const box = root.querySelector('.zeichenbrett-pentest-box')
	const result = root.querySelector('.zeichenbrett-pentest-result')
	const log = root.querySelector('.zeichenbrett-pentest-log')
	const lines = []
	let pen = false
	let button = false
	let last = ''
	const kind = { pen: t('Pen'), touch: t('Finger'), mouse: t('Mouse') }
	const render = () => {
		result.textContent = !pen
			? t('No pen detected yet.')
			: button === 'standard' ? t('Pen and side button detected: the side button erases in Zeichenbrett.')
				: button === 'samsung' ? t('Pen and side button detected (Samsung): click the side button while the pen hovers to switch between pen and eraser.') : t('Pen detected, but no side button so far. Hold the side button while touching or hovering.')
		result.classList.toggle('success', pen && button)
	}
	const down = new Set()
	const show = (e) => {
		if (e.type === 'pointerdown') down.add(e.pointerId)
		if (e.type === 'pointerup' || e.type === 'pointercancel') down.delete(e.pointerId)
		if (e.pointerType === 'pen') pen = true
		// standard: button 2 / 5, buttons 2 / 32. Samsung S Pen: buttons=1 on moves without a pointerdown
		// (only while hovering; touching the screen with the button held sends nothing at all)
		const samsung = e.pointerType === 'pen' && e.type === 'pointermove' && (e.buttons & 1) && !down.has(e.pointerId)
		const standard = e.pointerType === 'pen' && (e.button === 2 || e.button === 5 || (e.buttons & (2 | 32)))
		if (standard) button = 'standard'
		else if (samsung && !button) button = 'samsung'
		const side = standard || samsung
		const line = `${e.type.padEnd(12)} ${(kind[e.pointerType] || e.pointerType || '-').padEnd(7)} button=${e.button} buttons=${e.buttons}` + (e.pressure !== undefined ? ` pressure=${e.pressure.toFixed(2)}` : '') + (side ? '  <' : '')
		// moves only when something changed, so the log stays readable
		if (e.type === 'pointermove' && line.replace('pointermove', '') === last) return
		last = line.replace(e.type, '')
		lines.push(line)
		if (lines.length > 20) lines.shift()
		log.textContent = lines.join('\n')
		render()
	}
	for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'contextmenu', 'auxclick']) {
		box.addEventListener(type, (e) => {
			if (type === 'contextmenu' || type === 'pointerdown') e.preventDefault()
			show(e)
		})
	}
	render()
}

function start() {
	document.querySelectorAll('.zeichenbrett-settings').forEach(init)
	const pt = document.getElementById('zeichenbrett-pentest')
	if (pt) initPenTest(pt)
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
else start()
