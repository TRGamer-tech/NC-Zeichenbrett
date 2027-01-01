// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Geometry helpers: bounding boxes, hit tests, vector eraser, simplification, affine matrices.

import { uid } from './model.js'

const bboxCache = new WeakMap()

/** [minX, minY, maxX, maxY] including half the stroke width */
export function itemBBox(it) {
	let b = bboxCache.get(it)
	if (b) return b
	if (it.type === 'stroke') {
		let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity
		for (const p of it.paths) {
			for (let i = 0; i < p.length; i += 2) {
				const x = p[i]; const y = p[i + 1]
				if (x < x0) x0 = x
				if (x > x1) x1 = x
				if (y < y0) y0 = y
				if (y > y1) y1 = y
			}
		}
		const h = it.width / 2
		b = [x0 - h, y0 - h, x1 + h, y1 + h]
	} else {
		const c = textCorners(it)
		b = [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))]
	}
	bboxCache.set(it, b)
	return b
}

export function textCorners(t) {
	const { x, y, ux, uy, vx, vy, w, h } = t
	return [[x, y], [x + ux * w, y + uy * w], [x + ux * w + vx * h, y + uy * w + vy * h], [x + vx * h, y + vy * h]]
}

function distToSeg2(px, py, ax, ay, bx, by) {
	const dx = bx - ax; const dy = by - ay
	const len2 = dx * dx + dy * dy
	let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
	t = t < 0 ? 0 : t > 1 ? 1 : t
	const qx = ax + t * dx - px; const qy = ay + t * dy - py
	return qx * qx + qy * qy
}

function bboxNear(b, ex0, ey0, ex1, ey1, r) {
	return !(b[2] < Math.min(ex0, ex1) - r || b[0] > Math.max(ex0, ex1) + r || b[3] < Math.min(ey0, ey1) - r || b[1] > Math.max(ey0, ey1) + r)
}

function textHit(t, ax, ay, bx, by, r) {
	// sample the eraser segment and test in the text's local frame
	const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(r, 1e-6)))
	for (let i = 0; i <= n; i++) {
		const px = ax + (bx - ax) * i / n - t.x
		const py = ay + (by - ay) * i / n - t.y
		const lx = px * t.ux + py * t.uy
		const ly = px * t.vx + py * t.vy
		if (lx >= -r && lx <= t.w + r && ly >= -r && ly <= t.h + r) return true
	}
	return false
}

function strokeHit(it, ax, ay, bx, by, r) {
	const rr = r + it.width / 2
	const rr2 = rr * rr
	for (const p of it.paths) {
		if (p.length === 2) {
			if (distToSeg2(p[0], p[1], ax, ay, bx, by) <= rr2) return true
			continue
		}
		for (let i = 0; i + 3 < p.length; i += 2) {
			if (segSegDist2(p[i], p[i + 1], p[i + 2], p[i + 3], ax, ay, bx, by) <= rr2) return true
		}
	}
	return false
}

function segSegDist2(ax, ay, bx, by, cx, cy, dx, dy) {
	if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0
	return Math.min(
		distToSeg2(ax, ay, cx, cy, dx, dy), distToSeg2(bx, by, cx, cy, dx, dy),
		distToSeg2(cx, cy, ax, ay, bx, by), distToSeg2(dx, dy, ax, ay, bx, by),
	)
}

function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
	const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)
	const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx)
	const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
	const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax)
	return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/** Returns true if the eraser segment (a->b, radius r) touches the item. */
export function itemHit(it, ax, ay, bx, by, r) {
	if (!bboxNear(itemBBox(it), ax, ay, bx, by, r)) return false
	return it.type === 'text' ? textHit(it, ax, ay, bx, by, r) : strokeHit(it, ax, ay, bx, by, r)
}

/**
 * Part of a stroke segment that an eraser touches. In the segment's own frame (x along the segment,
 * y across it) the eraser moves from (x0, y0) to (x1, y1) and has the radius r. Returns the range of
 * x for which some ink within |y| <= h is touched, or null.
 * The area an eraser covers is convex, so this is always one single range.
 */
function touchedRange(x0, y0, x1, y1, r, h) {
	const left = x0 <= x1 ? y0 : y1
	const right = x0 <= x1 ? y1 : y0
	const a = Math.max(-h, Math.min(h, left))
	const b = Math.max(-h, Math.min(h, right))
	let lo; let hi
	if (a === left) lo = Math.min(x0, x1) - r
	else { const c = lineInCapsule(a, x0, y0, x1, y1, r); if (!c) return null; lo = c[0] }
	if (b === right) hi = Math.max(x0, x1) + r
	else { const c = lineInCapsule(b, x0, y0, x1, y1, r); if (!c) return null; hi = c[1] }
	return [lo, hi]
}

/** the horizontal line at height y inside the capsule (x0,y0)-(x1,y1) with radius r: [from, to] or null */
function lineInCapsule(y, x0, y0, x1, y1, r) {
	let lo = Infinity; let hi = -Infinity
	const d0 = r * r - (y - y0) * (y - y0)
	if (d0 >= 0) { const q = Math.sqrt(d0); lo = x0 - q; hi = x0 + q }
	const d1 = r * r - (y - y1) * (y - y1)
	if (d1 >= 0) { const q = Math.sqrt(d1); lo = Math.min(lo, x1 - q); hi = Math.max(hi, x1 + q) }
	const len = Math.hypot(x1 - x0, y1 - y0)
	if (len > 0) {
		// between the two circles: 0 <= along <= len and |across| <= r, both linear in x
		const ex = (x1 - x0) / len; const ey = (y1 - y0) / len
		let s = -Infinity; let e = Infinity
		const limit = (k, c, min, max) => { // min <= k * (x - x0) + c <= max
			if (Math.abs(k) < 1e-12) { if (c < min || c > max) e = -Infinity; return }
			const p = x0 + (min - c) / k; const q = x0 + (max - c) / k
			s = Math.max(s, Math.min(p, q)); e = Math.min(e, Math.max(p, q))
		}
		limit(ex, (y - y0) * ey, 0, len)
		limit(-ey, (y - y0) * ex, -r, r)
		if (s <= e) { lo = Math.min(lo, s); hi = Math.max(hi, e) }
	}
	return lo <= hi ? [lo, hi] : null
}

/**
 * Vector eraser: cuts exactly the part of a stroke that the eraser touches while it moves from
 * a to b with radius r. All other points stay as they are. Returns null if untouched, [] if nothing
 * is left, otherwise an array with one new stroke item.
 */
export function eraseStrokePartially(it, ax, ay, bx, by, r) {
	if (!bboxNear(itemBBox(it), ax, ay, bx, by, r)) return null
	// Ink with round caps is a chain of circles, so its centre line must keep the distance r + half
	// the width. With flat ends (highlighter) the cut is exactly as wide as the eraser.
	const half = it.width / 2
	const flat = it.cap === 'butt'
	const rr = flat ? r : r + half
	const h = flat ? half : 0
	const reach = r + half
	const x0 = Math.min(ax, bx) - reach; const x1 = Math.max(ax, bx) + reach
	const y0 = Math.min(ay, by) - reach; const y1 = Math.max(ay, by) + reach
	// what is left between two cuts, but too short to be seen as more than a speck
	const speck = Math.min(r / 6, it.width)
	const out = []
	let touched = false
	for (const p of it.paths) {
		let run = [] // remaining piece that is being collected (only once the path has been cut)
		let cut = false
		let length = 0 // of that piece
		const pieces = []
		const flush = () => { if (run.length >= 4 && length > speck) pieces.push(run); run = []; length = 0 }
		const single = p.length === 2 || isDot(p)
		if (single) {
			if (distToSeg2(p[0], p[1], ax, ay, bx, by) <= reach * reach) touched = true
			else out.push(p)
			continue
		}
		for (let i = 0; i + 3 < p.length; i += 2) {
			const px = p[i]; const py = p[i + 1]; const qx = p[i + 2]; const qy = p[i + 3]
			const dx = qx - px; const dy = qy - py
			const len = Math.hypot(dx, dy)
			let range = null
			if (len > 0 && !(Math.max(px, qx) < x0 || Math.min(px, qx) > x1 || Math.max(py, qy) < y0 || Math.min(py, qy) > y1)) {
				const ux = dx / len; const uy = dy / len
				range = touchedRange((ax - px) * ux + (ay - py) * uy, (ay - py) * ux - (ax - px) * uy, (bx - px) * ux + (by - py) * uy, (by - py) * ux - (bx - px) * uy, rr, h)
				if (range && (range[1] < 0 || range[0] > len)) range = null
			}
			if (!range) {
				if (cut) {
					if (!run.length) run.push(px, py)
					run.push(qx, qy)
				}
				length += len
				continue
			}
			if (!cut) {
				// first cut in this path: everything before it stays
				cut = touched = true
				run = p.slice(0, i + 2)
			}
			if (range[0] > 0) {
				if (!run.length) run.push(px, py)
				run.push(px + dx * range[0] / len, py + dy * range[0] / len)
				length += range[0]
			}
			flush()
			if (range[1] < len) {
				run.push(px + dx * range[1] / len, py + dy * range[1] / len, qx, qy)
				length = len - range[1]
			}
		}
		if (cut) { flush(); out.push(...pieces) } else out.push(p)
	}
	if (!touched) return null
	if (!out.length) return []
	const { shape, geom, ...rest } = it // a cut shape is a plain stroke, no longer editable as a shape
	return [{ ...rest, id: uid(), paths: out }]
}

/** all points of a path at the same place */
export function isDot(p) {
	for (let i = 2; i < p.length; i += 2) if (p[i] !== p[0] || p[i + 1] !== p[1]) return false
	return true
}

/** Ramer–Douglas–Peucker on a flat [x,y,...] array. */
export function simplify(p, eps) {
	const n = p.length / 2
	if (n < 3) return p.slice()
	const keep = new Uint8Array(n)
	keep[0] = keep[n - 1] = 1
	const eps2 = eps * eps
	const stack = [[0, n - 1]]
	while (stack.length) {
		const [s, e] = stack.pop()
		let maxD = -1; let idx = -1
		for (let i = s + 1; i < e; i++) {
			const d = distToSeg2(p[2 * i], p[2 * i + 1], p[2 * s], p[2 * s + 1], p[2 * e], p[2 * e + 1])
			if (d > maxD) { maxD = d; idx = i }
		}
		if (maxD > eps2) {
			keep[idx] = 1
			stack.push([s, idx], [idx, e])
		}
	}
	const out = []
	for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1])
	return out
}

export function invert([a, b, c, d, e, f]) {
	const det = a * d - b * c
	return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]
}

export function apply(m, x, y) {
	return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

export function multiply(m, n) { // m ∘ n  (apply n first, then m)
	return [
		m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
		m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
		m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
	]
}
