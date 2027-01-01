// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// The drawing of one page as PDF content stream operators. Used by both ways of writing a PDF
// (pdfupdate.js and pdfsave.js), so they always look the same.

import { TEXT_ASCENT, LINE_HEIGHT } from './render.js'
import { textRuns } from './pdffont.js'

/** number with at most 3 decimals, never in exponential notation */
export function num(v) {
	if (!Number.isFinite(v)) return '0'
	const s = String(Math.round(v * 1000) / 1000)
	return s === '-0' ? '0' : s.includes('e') ? v.toFixed(0) : s
}

function rgb(hex) {
	const n = parseInt(/^#?([0-9a-f]{6})$/i.exec(hex || '')?.[1] || '000000', 16)
	return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255].map(num).join(' ')
}

/** layers that have to be written, and what they contain per page: Map<page, items[][]> */
export function drawingsByPage(model, pageCount) {
	const layers = model.layers.filter((l) => l.items.length > 0)
	const pages = new Map()
	layers.forEach((l, li) => {
		for (const it of l.items) {
			if (it.page < 0 || it.page >= pageCount) continue
			let perLayer = pages.get(it.page)
			if (!perLayer) pages.set(it.page, perLayer = layers.map(() => []))
			perLayer[li].push(it)
		}
	})
	return { layers, pages: new Map([...pages].sort((a, b) => a[0] - b[0])) }
}

/**
 * Content stream for the items of one page.
 * @param {object[]} layers  layers from drawingsByPage()
 * @param {object[][]} perLayer  items per layer
 * @param {object|null} font  result of parseFont(), for characters that Helvetica does not have
 * @param {Set<string>} missing  collects characters that no font has
 * @return {{ content: string, states: {name,alpha,blend}[], layers: number[], fonts: Set<string>, glyphs: Map<number,number> }}
 *   states = graphics states /G0.. to define, layers = indexes used as /L<index>,
 *   fonts = names used (F1 Helvetica, F2 the embedded font, F3 ZapfDingbats), glyphs = used ones of F2
 */
export function pageContent(layers, perLayer, font = null, missing = null) {
	const states = new Map()
	const state = (alpha, blend) => {
		const key = num(alpha) + blend
		if (!states.has(key)) states.set(key, { name: 'G' + states.size, alpha: num(alpha), blend })
		return states.get(key).name
	}
	const out = []
	const used = []
	const fonts = new Set()
	const glyphs = new Map()
	perLayer.forEach((items, li) => {
		if (!items.length) return
		used.push(li)
		out.push(`/OC /L${li} BDC\n`)
		for (const it of items) {
			const alpha = Math.max(0, Math.min(1, (it.opacity ?? 1) * layers[li].opacity))
			const g = state(alpha, it.blend === 'multiply' ? 'Multiply' : 'Normal')
			if (it.type === 'stroke') {
				out.push(`q /${g} gs ${rgb(it.color)} RG ${num(it.width)} w ${it.cap === 'butt' ? 0 : 1} J 1 j\n`)
				for (const p of it.paths) {
					if (p.length < 2) continue
					out.push(num(p[0]), ' ', num(p[1]), ' m\n')
					if (p.length === 2) out.push(num(p[0] + 0.001), ' ', num(p[1]), ' l\n')
					for (let i = 2; i < p.length; i += 2) out.push(num(p[i]), ' ', num(p[i + 1]), ' l\n')
				}
				out.push('S Q\n')
			} else if (it.type === 'text') {
				out.push(`q /${g} gs ${rgb(it.color)} rg BT\n`)
				if (font) for (const ch of it.text.normalize('NFKC') + it.text) { const id = font.gid(ch.codePointAt(0)); if (id) glyphs.set(id, ch.codePointAt(0)) }
				it.text.split('\n').forEach((line, i) => {
					const d = it.size * (TEXT_ASCENT + i * LINE_HEIGHT)
					// text space is y-up, our "down" vector points the other way
					out.push(`${num(it.ux)} ${num(it.uy)} ${num(-it.vx)} ${num(-it.vy)} ${num(it.x + it.vx * d)} ${num(it.y + it.vy * d)} Tm\n`)
					for (const [name, codes] of textRuns(line, font, missing)) {
						fonts.add(name)
						out.push(`/${name} ${num(it.size)} Tf <${codes}> Tj\n`)
					}
				})
				out.push('ET Q\n')
			}
		}
		out.push('EMC\n')
	})
	return { content: out.join(''), states: [...states.values()], layers: used, fonts, glyphs }
}

/**
 * How often a page's content leaves the graphics state changed: q (save) without Q (restore) or the
 * other way round. Returns how many q to put before and how many Q to put after the content, so that
 * the drawing starts with a clean state. Without that it would be shifted or scaled on such pages.
 */
export function stateBalance(b) {
	const WS = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0
	const DELIM = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37
	let depth = 0; let low = 0; let p = 0
	const n = b.length
	while (p < n) {
		const c = b[p]
		if (WS(c)) { p++; continue }
		if (c === 0x25) { while (p < n && b[p] !== 10 && b[p] !== 13) p++; continue } // comment
		if (c === 0x28) { // (string)
			let level = 0
			for (; p < n; p++) {
				if (b[p] === 0x5c) p++
				else if (b[p] === 0x28) level++
				else if (b[p] === 0x29 && --level === 0) break
			}
			p++
			continue
		}
		if (c === 0x3c && b[p + 1] !== 0x3c) { const e = b.indexOf(0x3e, p); p = e < 0 ? n : e + 1; continue } // <hex>
		if (c === 0x2f) { p++; while (p < n && !WS(b[p]) && !DELIM(b[p])) p++; continue } // /name
		if (DELIM(c)) { p++; continue }
		const s = p
		while (p < n && !WS(b[p]) && !DELIM(b[p])) p++
		if (p - s === 1) {
			if (b[s] === 0x71) depth++
			else if (b[s] === 0x51) low = Math.min(low, --depth)
		} else if (p - s === 2 && b[s] === 0x49 && b[s + 1] === 0x44) { // ID: data of an inline image up to EI
			let e = p
			do e = b.indexOf(0x45, e + 1)
			while (e > 0 && !(b[e + 1] === 0x49 && WS(b[e - 1]) && (e + 2 >= n || WS(b[e + 2]))))
			p = e < 0 ? n : e + 2
		}
	}
	return { before: -low, after: depth - low }
}

/** zlib data as PDF's FlateDecode expects it, with the browser's own (fast) compressor */
export async function deflate(bytes) {
	const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))
	return new Uint8Array(await new Response(s).arrayBuffer())
}

export async function inflate(bytes) {
	const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))
	return new Uint8Array(await new Response(s).arrayBuffer())
}
