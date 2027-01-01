// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Create an element: h('button', { class: 'x', onclick: fn }, 'text', child, ...) */
export function h(tag, attrs = {}, ...children) {
	const e = document.createElement(tag)
	for (const [k, v] of Object.entries(attrs || {})) {
		if (v === undefined || v === null || v === false) continue
		if (k === 'class') e.className = v
		else if (k === 'html') e.innerHTML = v // only used with the app's own icons
		else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
		else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v)
		else e.setAttribute(k, v === true ? '' : v)
	}
	for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c)
	return e
}

// The editor lives in a shadow root. Seen from outside of it, events and the focus belong to its host.

/** the element an event happened on */
export const targetOf = (e) => e.composedPath()[0]

/** the element that has the focus */
export function focused() {
	let e = document.activeElement
	while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement
	return e
}
