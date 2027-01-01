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
