// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Downloads that break off, and parts that are needed before the rest has arrived
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Download } from '../src/editor/download.js'

globalThis.window ??= {} // for the translations
console.info = () => {}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const file = (size) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255)
const partsOf = (data) => async (ranges) => Uint8Array.from(ranges.flatMap(([b, e]) => [...data.subarray(b, e)]))

/** answer of a server that sends `data` in pieces and breaks off after `stop` bytes */
function answer(data, { stop = Infinity, piece = 5000, ms = 0, length = true } = {}) {
	let at = 0
	const body = new ReadableStream({ async pull(c) {
		await wait(ms)
		if (at >= Math.min(stop, data.length)) { if (stop < data.length) c.error(new TypeError('network error')); else c.close(); return }
		c.enqueue(data.slice(at, at + piece)); at += piece
	} })
	return new Response(body, { headers: length ? { 'content-length': String(data.length) } : {} })
}

test('the whole file', async () => {
	const data = file(123456)
	assert.deepEqual(await new Download(answer(data)).done, data)
	assert.deepEqual(await new Download(answer(data, { length: false })).done, data)
	assert.deepEqual(await new Download(answer(data, { length: false }), { size: 1000 }).done, data, 'longer than expected')
})

test('a broken connection: continued if possible, an error if not', async () => {
	const data = file(200000)
	let tries = 0
	const unreliable = async (ranges) => { if (tries++ % 2) throw new TypeError('network error'); return partsOf(data)(ranges) }
	assert.deepEqual(await new Download(answer(data, { stop: 50000 }), { getParts: unreliable }).done, data)
	await assert.rejects(new Download(answer(data, { stop: 50000 })).done)
	const changed = Object.assign(new Error('HTTP 412'), { status: 412, final: true })
	await assert.rejects(new Download(answer(data, { stop: 50000 }), { getParts: async () => { throw changed } }).done, changed)
})

test('parts from the end arrive long before the rest', async () => {
	const data = file(3e6)
	const asked = []
	const d = new Download(answer(data, { piece: 10000, ms: 2 }), { getParts: (r) => { asked.push(r); return partsOf(data)(r) } })
	const parts = await Promise.all([[2999000, 3e6], [2500000, 2500100], [2000000, 2000100], [10, 20]].map(([b, e]) => d.range(b, e)))
	assert.ok(d.got < 1e6, `only ${d.got} bytes had arrived in order`)
	assert.deepEqual(parts[0], data.subarray(2999000)); assert.deepEqual(parts[3], data.subarray(10, 20))
	assert.equal(asked.length, 1, 'one request for all of them')
	assert.deepEqual(await d.done, data)
})

test('nobody waits forever', async () => {
	const data = file(1e6)
	const d = new Download(answer(data, { stop: 20000 }))
	await assert.rejects(d.range(500000, 500100))
	await assert.rejects(d.range(600000, 600100))
})

test('storages that need very long for every request are left alone', async () => {
	const data = file(3e6)
	let requests = 0
	const d = new Download(answer(data, { piece: 10000, ms: 2 }), { getParts: async (r) => { requests++; await wait(30); return partsOf(data)(r) } })
	const now = performance.now.bind(performance)
	performance.now = () => (requests ? now() + 1e6 : now()) // as if the answer had taken 1000 seconds
	try {
		await d.range(2999000, 3e6)
	} finally {
		performance.now = now
	}
	assert.equal(requests, 1)
	d.range(2500000, 2500100)
	await wait(50)
	assert.equal(requests, 1, 'no further requests')
	assert.deepEqual(await d.done, data, 'the download brings the rest')
})

test('a part that comes late does not overwrite what has arrived already', async () => {
	const data = file(100000)
	const d = new Download(answer(data))
	await d.done
	d.keep(1000, new Uint8Array(5000))
	d.keep(99000, new Uint8Array(1000))
	assert.deepEqual(d.bytes, data)
})
