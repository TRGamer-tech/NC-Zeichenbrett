// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// A file on its way from the server. It can be used before it is complete: one buffer is filled from
// two sides, by the download of the whole file from beginning to end, and by requests for the parts
// that are needed earlier, see range(). A download that breaks off continues where it stopped.

import { t } from '../l10n.js'

const BATCH_MS = 5 // parts that are asked for within this time are fetched with one request
const LATENCY_MS = 150 // a request of its own takes about so long at least
const SLOW_MS = 3000 // requests that take longer do more harm than good
const READ_AHEAD = 128 * 1024
const PIECE = 4 * 1024 * 1024 // larger parts are split
const MAX_BYTES = 8 * 1024 * 1024 // per request, see FileParts.php
const MAX_PARTS = 500 // per request
const MAX_REQUESTS = 80 // per file, after that everything waits for the download

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class Download {
	/**
	 * @param {Response} res  answer to the request for the whole file
	 * @param {{ size?: number, getParts?: Function|null, signal?: AbortSignal }} o
	 *   size = length of the file, in case the answer does not tell it;
	 *   getParts = (ranges: [begin, end][]) => Promise<Uint8Array>, parts of the same version of the
	 *   file one after another. An error with `final` set means that it is no use to try again.
	 */
	constructor(res, { size = 0, getParts = null, signal } = {}) {
		// with a Content-Encoding the length is that of the compressed data
		this.size = (!res.headers.get('content-encoding') && Number(res.headers.get('content-length'))) || size
		this.getParts = getParts
		this.signal = signal
		this.onProgress = null // function(0..1)
		this.patient = false // never give up when the connection is lost
		this.bytes = null
		this.got = 0 // length of the beginning that has arrived
		this.islands = [] // [begin, end) of the parts beyond that, sorted
		this.flying = [] // the same for parts that have been asked for
		this.waiting = [] // { begin, end, resolve, reject, asked }
		this.requests = 0
		this.running = 0
		this.failed = 0
		this.error = null
		this.ahead = READ_AHEAD
		this.started = performance.now()
		/** the whole file */
		this.done = this.receive(res)
		this.done.catch((e) => {
			this.error = e
			for (const w of this.waiting.splice(0)) w.reject(e)
		})
	}

	async receive(res) {
		if (!res.body || !this.size) {
			this.bytes = new Uint8Array(await res.arrayBuffer())
			this.size = this.got = this.bytes.length
			return this.bytes
		}
		this.bytes = new Uint8Array(this.size)
		const reader = res.body.getReader()
		try {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) break
				this.append(value)
			}
		} catch (e) {
			if (this.signal?.aborted || !this.getParts) throw e
			console.info('[zeichenbrett] the download broke off and is continued', e)
		}
		if (this.got < this.size) await this.resume()
		if (this.got < this.bytes.length) this.bytes = this.bytes.slice(0, this.got)
		return this.bytes
	}

	append(data) {
		if (this.got + data.length > this.bytes.length) { // longer than announced
			const more = new Uint8Array(Math.max(this.bytes.length * 2, this.got + data.length))
			more.set(this.bytes.subarray(0, this.got))
			this.bytes = more
		}
		this.bytes.set(data, this.got)
		this.got += data.length
		this.size = Math.max(this.size, this.got)
		this.onProgress?.(this.got / this.size)
		this.serve()
	}

	async resume() {
		const incomplete = () => new Error(t('The download was incomplete.'))
		if (!this.getParts) throw incomplete()
		for (let failed = 0; this.got < this.size;) {
			const known = this.islands.find(([begin, end]) => begin <= this.got && end > this.got)
			if (known) { this.append(this.bytes.slice(this.got, known[1])); continue }
			try {
				this.append(await this.getParts([[this.got, Math.min(this.size, this.got + PIECE)]]))
				failed = 0
			} catch (e) {
				if (this.signal?.aborted) throw e
				if (e.final || (++failed > 5 && !this.patient)) throw e.status ? e : incomplete()
				await pause(Math.min(10000, 250 * 2 ** failed))
				if (this.signal?.aborted) throw e
			}
		}
	}

	/** bytes per millisecond so far */
	get rate() { return this.got / Math.max(1, performance.now() - this.started) }

	/** Will it take long enough to be worth showing something before the file is complete? */
	async isSlow() {
		if (!this.getParts || this.size < 400000) return false
		const arrived = this.done.catch(() => {})
		// wait for the first data, then measure for a moment: it may come from the browser's cache
		for (let i = 0; i < 20 && !this.got; i++) await Promise.race([arrived, pause(20)])
		await Promise.race([arrived, pause(120)])
		return this.got < this.size && (this.size - this.got) / this.rate > 700
	}

	/** The bytes from `begin` to `end` (exclusive) as soon as possible. They belong to the caller. */
	async range(begin, end) {
		await this.need(begin, end)
		return this.bytes.slice(begin, end)
	}

	/** Get the bytes from `begin` to `end` as soon as possible, resolves when they are in this.bytes */
	async need(begin, end) {
		const pieces = []
		for (let b = begin; b < end; b += PIECE) pieces.push(this.wait(b, Math.min(end, b + PIECE)))
		await Promise.all(pieces)
	}

	/** up to where everything after `pos` has arrived */
	knownUntil(pos) {
		return Math.max(pos, this.got, this.islands.find(([b, e]) => b <= pos && e >= pos)?.[1] || 0)
	}

	has(begin, end) {
		begin = Math.max(begin, this.got)
		return begin >= end || this.islands.some(([b, e]) => b <= begin && e >= end)
	}

	wait(begin, end) {
		if (this.has(begin, end)) return null
		if (this.error) return Promise.reject(this.error)
		return new Promise((resolve, reject) => {
			this.waiting.push({ begin, end, resolve, reject, asked: false })
			this.plan(BATCH_MS)
		})
	}

	/** hand out what has arrived */
	serve() {
		if (!this.waiting.length) return
		const ready = this.waiting.filter((w) => this.has(w.begin, w.end))
		if (!ready.length) return
		this.waiting = this.waiting.filter((w) => !ready.includes(w))
		for (const w of ready) w.resolve()
	}

	plan(ms) {
		this._timer ??= setTimeout(() => { this._timer = null; this.ask() }, ms)
	}

	/** fetch the parts somebody is waiting for, where that is faster than waiting for the download */
	ask() {
		const open = this.waiting.filter((w) => !w.asked).sort((a, b) => a.begin - b.begin)
		if (!open.length || !this.getParts || this.requests >= MAX_REQUESTS || this.running >= 3 || this.signal?.aborted) return
		const blocks = []
		for (const w of open) {
			const last = blocks.at(-1)
			if (last && w.begin <= last.end + 4096) { last.end = Math.max(last.end, w.end); last.list.push(w) } else blocks.push({ begin: w.begin, end: w.end, list: [w] })
		}
		for (const b of blocks) {
			// not again what is there or on its way
			for (const [x, y] of [...this.islands, ...this.flying]) {
				if (x <= b.begin && y > b.begin) b.begin = Math.min(b.end, y)
				if (x < b.end && y >= b.end) b.end = Math.max(b.begin, x)
			}
		}
		// A request of its own shares the connection with the download, which brings the same data once
		// more later. So it has to be far ahead. (the farthest first)
		let cost = this.rate * LATENCY_MS
		const late = []
		for (const b of blocks.reverse()) {
			if (b.begin === b.end || b.begin - this.got <= cost + b.end - b.begin) continue
			cost += b.end - b.begin
			late.unshift(b)
		}
		if (late.length < blocks.length) this.plan(LATENCY_MS) // look again, the connection may have become slower
		if (!late.length) return
		// The next part is often right behind this one. Somebody reading on and on gets more and more.
		this.ahead = late[0].begin === this.lastEnd ? Math.min(PIECE, this.ahead * 2) : READ_AHEAD
		const ranges = []
		const asked = []
		let total = 0
		for (const block of late) {
			let end = Math.min(this.size, Math.max(block.end, late.length > 4 ? 0 : block.begin + this.ahead))
			for (const [x] of [...this.islands, ...this.flying]) if (x >= block.end && x < end) end = x
			if (ranges.length && (total + end - block.begin > MAX_BYTES || ranges.length === MAX_PARTS)) break
			for (const w of block.list) {
				if (w.end - block.begin > MAX_BYTES) break // the rest of a very large block follows with the next request
				w.asked = true
				asked.push(w)
			}
			ranges.push([block.begin, Math.min(end, block.begin + MAX_BYTES)])
			total += ranges.at(-1)[1] - block.begin
		}
		this.lastEnd = ranges.at(-1)[1]
		this.flying.push(...ranges)
		this.requests++
		this.running++
		const asking = performance.now()
		this.getParts(ranges).then((data) => {
			// Some external storages (FTP) copy the whole file for every request: that is not worth it
			if (performance.now() - asking > SLOW_MS + 3 * total / this.rate) this.requests = Infinity
			let at = 0
			for (const [begin, end] of ranges) {
				this.keep(begin, data.subarray(at, at + end - begin))
				at += end - begin
			}
			this.serve()
		}).catch((e) => {
			for (const w of asked) w.asked = false
			if (e.final || ++this.failed > 2) this.requests = Infinity // the download brings them, only later
		}).finally(() => {
			this.flying = this.flying.filter((r) => !ranges.includes(r))
			this.running--
			this.plan(0)
		})
		if (asked.length < open.length) this.plan(BATCH_MS)
	}

	keep(begin, data) {
		if (begin + data.length > this.bytes.length) return // the file has grown in the meantime
		if (begin < this.got) { // that part has arrived already
			data = data.subarray(this.got - begin)
			begin = this.got
			if (!data.length) return
		}
		this.bytes.set(data, begin)
		const merged = []
		for (const [b, e] of [...this.islands, [begin, begin + data.length]].sort((x, y) => x[0] - y[0])) {
			const last = merged.at(-1)
			if (last && b <= last[1]) last[1] = Math.max(last[1], e)
			else merged.push([b, e])
		}
		this.islands = merged
	}
}
