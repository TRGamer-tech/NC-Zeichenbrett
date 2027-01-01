// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// The eraser removes exactly what it touches: compared with a brute force calculation.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eraseStrokePartially } from '../src/editor/geometry.js'

/** distance of a point from the line a-b */
function distance(px, py, ax, ay, bx, by) {
	const dx = bx - ax; const dy = by - ay; const l = dx * dx + dy * dy
	const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0
	return Math.hypot(ax + t * dx - px, ay + t * dy - py)
}
const nearest = (x, y, paths) => Math.min(Infinity, ...paths.flatMap((p) => Array.from({ length: Math.max(0, p.length / 2 - 1) }, (_, i) => distance(x, y, p[i * 2], p[i * 2 + 1], p[i * 2 + 2], p[i * 2 + 3]))))

test('random strokes: the part under the eraser is gone, the rest stays', () => {
	let seed = 5
	const rnd = (max = 1, min = 0) => { seed = (seed * 48271) % 2147483647; return min + (max - min) * seed / 2147483647 }
	for (let n = 0; n < 4000; n++) {
		const p = [rnd(200), rnd(200)]
		const len = rnd() < 0.5 ? 5 : 60
		for (let i = 0; i < 1 + Math.floor(rnd(14)); i++) p.push(p.at(-2) + rnd(len, -len), p.at(-1) + rnd(len, -len))
		const stroke = { id: 'a', type: 'stroke', page: 0, width: rnd(30, 0.5), cap: 'round', paths: [p] }
		const a = [rnd(220, -20), rnd(220, -20)]
		const b = rnd() < 0.3 ? a : [a[0] + rnd(40, -40), a[1] + rnd(40, -40)]
		const r = rnd(35, 1)
		const result = eraseStrokePartially(stroke, ...a, ...b, r)
		const left = result === null ? [p] : result.length ? result[0].paths : []
		const reach = r + stroke.width / 2
		const speck = Math.min(r / 6, stroke.width) // remains smaller than this are dropped
		for (let i = 0; i + 3 < p.length; i += 2) {
			for (let q = 0; q <= 1; q += 0.1) {
				const x = p[i] + (p[i + 2] - p[i]) * q; const y = p[i + 1] + (p[i + 3] - p[i + 1]) * q
				const d = distance(x, y, ...a, ...b)
				const m = nearest(x, y, left)
				if (d < reach - 1e-6) assert.ok(m > 1e-9 || reach - d < 1e-3 || nearest(x, y, [p.slice(0, i + 2), p.slice(i + 2)]) < 1e-9, `stroke ${n}: something is left under the eraser`)
				if (d > reach + speck + 1e-6) assert.ok(m <= speck + 1e-6, `stroke ${n}: too much was removed`)
			}
		}
	}
})

test('a stroke that is not touched is not changed', () => {
	assert.equal(eraseStrokePartially({ id: 'a', type: 'stroke', page: 0, width: 4, cap: 'round', paths: [[0, 0, 100, 0]] }, 50, 30, 60, 30, 10), null)
})
