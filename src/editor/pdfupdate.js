// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fast PDF saving: the drawing is appended to the original file as an "incremental update"
// (ISO 32000-1, 7.5.6) instead of parsing and rewriting the whole document. The original bytes
// stay exactly as they were, so saving takes the same time for a small and a huge file, a digital
// signature of the original revision stays intact, and reopening only has to cut the appended part
// off again (splitUpdate).
//
// Only the cross-reference data, the catalog and the pages that were drawn on are read. Anything
// unusual (damaged or encrypted files and the like) throws; pdfsave.js then rewrites the file with
// pdf-lib as a fallback.
//
// What is added: per page one Form XObject with the drawing, bound to an Optional Content Group
// per layer (a real PDF layer), and a private catalog entry /ZeichenbrettData that lists every added
// object and holds the drawing as JSON. The page content is wrapped in q/Q so that its graphics
// state cannot leak into the drawing.

import { drawingsByPage, pageContent, stateBalance, deflate, inflate } from './pdfcontent.js'
import { fontObjects } from './pdffont.js'

export const MARKER = 'ZeichenbrettData'
const TAIL = '%' + MARKER + ' 2 '

const fail = (why) => { throw new Error('unsupported PDF structure: ' + why) }

// ------------------------------------------------------------------ bytes <-> text
const enc = (s) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b }
function dec(b, s = 0, e = b.length) {
	let out = ''
	for (let i = s; i < e; i += 8192) out += String.fromCharCode.apply(null, b.subarray(i, Math.min(e, i + 8192)))
	return out
}
const utf16Hex = (s) => '<FEFF' + Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('').toUpperCase() + '>'

// ------------------------------------------------------------------ PDF syntax
// A value is { b, s, e }: the raw bytes b[s..e) of one PDF object. New objects are put together from
// these raw pieces, so everything that is not changed is copied exactly.
const WS = new Uint8Array(256)
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1
const DELIM = new Uint8Array(256)
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1
const digit = (c) => c >= 48 && c <= 57

function skipWs(b, p) {
	for (;;) {
		while (p < b.length && WS[b[p]]) p++
		if (b[p] !== 0x25) return p
		while (p < b.length && b[p] !== 10 && b[p] !== 13) p++
	}
}
function skipToken(b, p) {
	while (p < b.length && !WS[b[p]] && !DELIM[b[p]]) p++
	return p
}
function skipInt(b, p) {
	while (digit(b[p])) p++
	return p
}
function intAt(b, p) {
	const e = skipInt(b, p)
	if (e === p || e - p > 15) fail('number expected')
	return [Number(dec(b, p, e)), e]
}
const startsWith = (b, p, word) => { for (let i = 0; i < word.length; i++) if (b[p + i] !== word.charCodeAt(i)) return false; return true }

/** position after the PDF object that starts at p */
function skipValue(b, p, depth = 0) {
	if (depth > 200) fail('nesting')
	p = skipWs(b, p)
	const c = b[p]
	if (c === 0x28) { // (string)
		let level = 0
		for (; p < b.length; p++) {
			if (b[p] === 0x5c) p++
			else if (b[p] === 0x28) level++
			else if (b[p] === 0x29 && --level === 0) return p + 1
		}
		return fail('string')
	}
	if (c === 0x3c && b[p + 1] === 0x3c) { // <<dictionary>>
		p = skipWs(b, p + 2)
		while (!(b[p] === 0x3e && b[p + 1] === 0x3e)) {
			if (b[p] !== 0x2f) fail('dictionary')
			p = skipWs(b, skipValue(b, skipToken(b, p + 1), depth + 1))
		}
		return p + 2
	}
	if (c === 0x3c) { // <hex string>
		p = b.indexOf(0x3e, p)
		return p < 0 ? fail('hex string') : p + 1
	}
	if (c === 0x5b) { // [array]
		p = skipWs(b, p + 1)
		while (b[p] !== 0x5d) p = skipWs(b, skipValue(b, p, depth + 1))
		return p + 1
	}
	if (c === 0x2f) return skipToken(b, p + 1)
	const e = skipToken(b, p)
	if (e === p) fail('value')
	if (digit(c) && skipInt(b, p) === e) { // "12 0 R" ?
		const g = skipWs(b, e)
		const ge = skipInt(b, g)
		if (ge > g) {
			const r = skipWs(b, ge)
			if (b[r] === 0x52 && skipToken(b, r) === r + 1) return r + 1
		}
	}
	return e
}
function valueAt(b, p) {
	const s = skipWs(b, p)
	return { b, s, e: skipValue(b, s) }
}
const raw = (v) => dec(v.b, v.s, v.e)
const isDict = (v) => !!v && v.b[v.s] === 0x3c && v.b[v.s + 1] === 0x3c
const isArray = (v) => !!v && v.b[v.s] === 0x5b

/** entries of a dictionary: Map<name, { key: raw name, val }> */
function dict(v) {
	if (!isDict(v)) fail('dictionary expected')
	const out = new Map()
	let p = skipWs(v.b, v.s + 2)
	while (v.b[p] !== 0x3e) {
		const e = skipToken(v.b, p + 1)
		const key = dec(v.b, p, e)
		const val = valueAt(v.b, e)
		out.set(key.slice(1).replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), { key, val })
		p = skipWs(v.b, val.e)
	}
	return out
}
function array(v) {
	if (!isArray(v)) fail('array expected')
	const out = []
	let p = skipWs(v.b, v.s + 1)
	while (v.b[p] !== 0x5d) {
		const val = valueAt(v.b, p)
		out.push(val)
		p = skipWs(v.b, val.e)
	}
	return out
}
/** text of a dictionary with some entries replaced / added (a null value removes the entry) */
function withEntries(v, changes) {
	const left = new Map(Object.entries(changes))
	let out = '<<'
	if (v) {
		for (const [name, { key, val }] of dict(v)) {
			const text = left.has(name) ? left.get(name) : raw(val)
			left.delete(name)
			if (text !== null) out += `${key} ${text}\n`
		}
	}
	for (const [name, text] of left) if (text !== null) out += `/${name} ${text}\n`
	return out + '>>'
}
const items = (v) => array(v).map(raw).join(' ')
const refOf = (v) => { const m = v && /^(\d+)\s+(\d+)\s+R$/.exec(raw(v)); return m ? [Number(m[1]), Number(m[2])] : null }
const intOf = (v) => { const t = v && raw(v); return t && /^\+?\d{1,15}$/.test(t) ? Number(t) : null }

// ------------------------------------------------------------------ reading
/** undo the PNG predictors of cross-reference streams */
function unpredict(data, columns) {
	const row = columns + 1
	const n = Math.floor(data.length / row)
	const out = new Uint8Array(n * columns)
	for (let r = 0; r < n; r++) {
		const type = data[r * row]
		for (let i = 0; i < columns; i++) {
			const x = data[r * row + 1 + i]
			const up = r ? out[(r - 1) * columns + i] : 0
			const left = i ? out[r * columns + i - 1] : 0
			const diag = r && i ? out[(r - 1) * columns + i - 1] : 0
			let add = 0
			if (type === 1) add = left
			else if (type === 2) add = up
			else if (type === 3) add = (left + up) >> 1
			else if (type === 4) {
				const q = left + up - diag
				const a = Math.abs(q - left); const b = Math.abs(q - up); const c = Math.abs(q - diag)
				add = a <= b && a <= c ? left : b <= c ? up : diag
			} else if (type !== 0) fail('predictor')
			out[r * columns + i] = x + add
		}
	}
	return out
}

/** Random access to the objects of a PDF through its cross-reference data */
class Reader {
	constructor(bytes) {
		this.bytes = bytes
		this.sections = [] // newest first
		this.cache = new Map()
	}

	async open() {
		const b = this.bytes
		if (!startsWith(b, 0, '%PDF-')) fail('header')
		const from = Math.max(0, b.length - 2048)
		const at = dec(b, from).lastIndexOf('startxref')
		if (at < 0) fail('startxref')
		this.startxref = intAt(b, skipWs(b, from + at + 9))[0]
		const seen = new Set()
		for (let pos = this.startxref; pos !== null; ) {
			if (seen.has(pos) || pos >= b.length) fail('cross-reference chain')
			seen.add(pos)
			const section = await this.section(pos)
			this.sections.push(section)
			if (section.xrefStm !== null) {
				// hybrid file: objects that old readers do not know about
				if (seen.has(section.xrefStm)) fail('cross-reference chain')
				seen.add(section.xrefStm)
				section.extra = await this.section(section.xrefStm)
			}
			pos = section.prev
		}
		this.trailer = dict(this.sections[0].trailer)
		if (this.sections.some((s) => dict(s.trailer).has('Encrypt'))) throw new Error('encrypted')
		this.size = Math.max(...this.sections.flatMap((s) => [s.max + 1, s.extra ? s.extra.max + 1 : 0, intOf(dict(s.trailer).get('Size')?.val) || 0]))
		if (this.size > 8000000) fail('too many objects')
		return this
	}

	async section(pos) {
		const b = this.bytes
		let p = skipWs(b, pos)
		if (!startsWith(b, p, 'xref')) return this.streamSection(p)
		p = skipWs(b, p + 4)
		const parts = []
		let max = 0
		while (digit(b[p])) {
			let first; let count
			;[first, p] = intAt(b, p)
			;[count, p] = intAt(b, skipWs(b, p))
			p = skipWs(b, p)
			if (!count) continue
			// entries have 20 bytes, but 19 ("\n" only) also exists
			let len = 18
			while (WS[b[p + len]] && len < 22) len++
			const last = p + (count - 1) * len
			if (!/^\d{10} \d{5} [nf]$/.test(dec(b, last, last + 18))) fail('cross-reference table')
			parts.push({ first, count, at: p, len })
			max = Math.max(max, first + count - 1)
			p = skipWs(b, last + 18)
		}
		if (!startsWith(b, p, 'trailer')) fail('trailer')
		const trailer = valueAt(b, p + 7)
		const d = dict(trailer)
		return { stream: false, parts, max, trailer, prev: this.offset(d.get('Prev')?.val), xrefStm: this.offset(d.get('XRefStm')?.val), extra: null }
	}

	offset(v) {
		if (!v) return null
		const n = intOf(v)
		return n === null ? fail('offset') : n
	}

	async streamSection(p) {
		const o = this.objectAt(p)
		if (!o.data) fail('cross-reference stream')
		const d = dict(o.val)
		const data = await this.decode(o, d)
		const W = array(d.get('W')?.val).map(intOf)
		if (W.length !== 3 || W.some((w) => w === null || w > 8)) fail('cross-reference widths')
		const size = intOf(d.get('Size')?.val) || 0
		const index = d.has('Index') ? array(d.get('Index').val).map(intOf) : [0, size]
		const parts = []
		let at = 0; let max = 0
		for (let i = 0; i + 1 < index.length; i += 2) {
			if (index[i] === null || index[i + 1] === null) fail('cross-reference index')
			parts.push({ first: index[i], count: index[i + 1], at })
			at += index[i + 1] * (W[0] + W[1] + W[2])
			if (index[i + 1]) max = Math.max(max, index[i] + index[i + 1] - 1)
		}
		if (at > data.length) fail('cross-reference data')
		return { stream: true, parts, max, data, W, trailer: o.val, prev: this.offset(d.get('Prev')?.val), xrefStm: null, extra: null }
	}

	/** entry of an object number in one section: undefined = not listed, null = free */
	entry(sec, num) {
		for (const { first, count, at, len } of sec.parts) {
			if (num < first || num >= first + count) continue
			if (!sec.stream) {
				const m = /^(\d{10}) (\d{5}) ([nf])$/.exec(dec(this.bytes, at + (num - first) * len, at + (num - first) * len + 18))
				if (!m) fail('cross-reference entry')
				return m[3] === 'n' ? { type: 1, a: Number(m[1]), b: Number(m[2]) } : null
			}
			const { W, data } = sec
			let p = at + (num - first) * (W[0] + W[1] + W[2])
			const field = (w) => { let v = 0; for (let i = 0; i < w; i++) v = v * 256 + data[p++]; return v }
			const type = W[0] ? field(W[0]) : 1
			const a = field(W[1]); const b = field(W[2])
			return type === 1 || type === 2 ? { type, a, b } : null
		}
		return undefined
	}

	/** object with this number: { val, data? } or null (free / missing) */
	async object(num) {
		if (this.cache.has(num)) return this.cache.get(num)
		let e
		for (const sec of this.sections) {
			e = this.entry(sec, num)
			if (!e && sec.extra) e = this.entry(sec.extra, num) ?? e
			if (e !== undefined) break
		}
		let o = null
		if (e?.type === 1) {
			o = this.objectAt(e.a)
			if (o.num !== num || o.gen !== e.b) fail('object ' + num)
		} else if (e?.type === 2) {
			o = { num, gen: 0, val: await this.compressed(e.a, num) }
		}
		this.cache.set(num, o)
		return o
	}

	objectAt(p) {
		const b = this.bytes
		let num; let gen
		;[num, p] = intAt(b, skipWs(b, p))
		;[gen, p] = intAt(b, skipWs(b, p))
		p = skipWs(b, p)
		if (!startsWith(b, p, 'obj')) fail('object header')
		const val = valueAt(b, p + 3)
		const o = { num, gen, val, data: 0 }
		p = skipWs(b, val.e)
		if (startsWith(b, p, 'stream')) {
			p += 6
			if (b[p] === 13) p++
			if (b[p] === 10) p++
			o.data = p
		}
		return o
	}

	/** decoded data of a stream object (only what cross-reference and object streams use) */
	async decode(o, d) {
		const len = intOf(await this.resolve(d.get('Length')?.val))
		if (len === null || !startsWith(this.bytes, skipWs(this.bytes, o.data + len), 'endstream')) fail('stream length')
		let data = this.bytes.subarray(o.data, o.data + len)
		let filter = d.get('Filter')?.val
		let parms = d.get('DecodeParms')?.val
		if (isArray(filter)) {
			const list = array(filter)
			if (list.length > 1) fail('filter')
			filter = list[0]
			if (isArray(parms)) parms = array(parms)[0]
		}
		if (!filter) return data
		if (raw(filter) !== '/FlateDecode') fail('filter')
		data = await inflate(data)
		const pd = isDict(parms) ? dict(parms) : new Map()
		const predictor = intOf(pd.get('Predictor')?.val) ?? 1
		if (predictor === 1) return data
		if (predictor < 10 || (intOf(pd.get('Colors')?.val) ?? 1) !== 1 || (intOf(pd.get('BitsPerComponent')?.val) ?? 8) !== 8) fail('predictor')
		return unpredict(data, intOf(pd.get('Columns')?.val) ?? 1)
	}

	/** object `num` inside the object stream `container` */
	async compressed(container, num) {
		const o = await this.object(container)
		if (!o?.data) fail('object stream')
		if (!o.index) {
			const d = dict(o.val)
			const data = await this.decode(o, d)
			const n = intOf(d.get('N')?.val); const first = intOf(d.get('First')?.val)
			if (n === null || first === null) fail('object stream')
			o.index = new Map()
			let p = 0
			for (let i = 0; i < n; i++) {
				let k; let off
				;[k, p] = intAt(data, skipWs(data, p))
				;[off, p] = intAt(data, skipWs(data, p))
				o.index.set(k, off + first)
			}
			o.decoded = data
		}
		if (!o.index.has(num)) fail('object ' + num)
		return valueAt(o.decoded, o.index.get(num))
	}

	/** follow references; null for missing objects and null */
	async resolve(v) {
		for (let i = 0; i < 32; i++) {
			if (!v) return null
			const ref = refOf(v)
			if (!ref) return raw(v) === 'null' ? null : v
			v = (await this.object(ref[0]))?.val
		}
		return fail('reference loop')
	}

	/** decoded content of a page (a list of streams), or null if it uses an unusual filter */
	async content(refs) {
		const parts = []
		for (const v of refs) {
			const ref = refOf(v)
			const o = ref && await this.object(ref[0])
			if (!o?.data) continue
			try {
				parts.push(await this.decode(o, dict(o.val)))
			} catch (e) {
				return null
			}
		}
		const out = new Uint8Array(parts.reduce((n, x) => n + x.length + 1, 0)).fill(10)
		let at = 0
		for (const x of parts) { out.set(x, at); at += x.length + 1 }
		return out
	}

	/** value of an inheritable page attribute */
	async inherited(page, name) {
		let node = page
		for (let i = 0; node && i < 64; i++) {
			const d = dict(node)
			if (d.has(name)) return d.get(name).val
			node = await this.resolve(d.get('Parent')?.val)
		}
		return null
	}
}

// ------------------------------------------------------------------ writing
const pad = (n, w) => String(n).padStart(w, '0')

async function openForUpdate(bytes) {
	const pdf = await new Reader(bytes).open()
	const root = refOf(pdf.trailer.get('Root')?.val)
	const catalog = root && await pdf.object(root[0])
	if (!catalog || !isDict(catalog.val)) fail('catalog')
	if (dict(catalog.val).has(MARKER)) fail('contains a drawing')
	return { pdf, root, catalog }
}

/** Can buildUpdate() be used for this file? Throws the reason if not ('encrypted' = not at all). */
export const checkUpdate = async (bytes) => { await openForUpdate(bytes) }

/**
 * Append the drawing to a PDF.
 * @param {Uint8Array} bytes original PDF without Zeichenbrett data
 * @param {import('./model.js').Model} model
 * @param {number} pageCount
 * @param {(i: number) => Promise<{ ref: {num:number,gen:number}, view: number[] }|null>} pageInfo  object
 *        number and visible box of a page, as pdf.js reports them; asked for pages with drawings only
 * @param {object|null} font  result of parseFont() if a text needs it
 * @param {Set<string>} missing  collects characters that cannot be written
 * @param {Map<number, object>} balances  cache for stateBalance() of the original pages
 * @return {Promise<Uint8Array>} the bytes to append
 */
export async function buildUpdate(bytes, model, pageCount, pageInfo, font = null, missing = null, balances = new Map()) {
	const { pdf, root, catalog } = await openForUpdate(bytes)

	const chunks = []
	let pos = bytes.length
	const write = (x) => { const b = typeof x === 'string' ? enc(x) : x; chunks.push(b); pos += b.length }
	const offsets = new Map() // object number -> { gen, pos }
	let next = pdf.size
	const begin = (num, gen) => { offsets.set(num, { gen, pos }); write(`${num} ${gen} obj\n`) }
	const object = (text, num = next++, gen = 0) => { begin(num, gen); write(text + '\nendobj\n'); return `${num} ${gen} R` }
	const stream = (dictText, data) => {
		const num = next++
		begin(num, 0)
		write(`<<${dictText}/Length ${data.length}>>\nstream\n`)
		const at = pos
		write(data); write('\nendstream\nendobj\n')
		return { ref: `${num} 0 R`, at }
	}
	if (bytes[bytes.length - 1] !== 10) write('\n')

	const { layers, pages: drawings } = drawingsByPage(model, pageCount)
	const created = [] // every added object, so that another program's copy of the file can be cleaned too
	const contents = new Map([...drawings].map(([i, perLayer]) => [i, pageContent(layers, perLayer, font, missing)]))
	const uses = (name) => [...contents.values()].some((c) => c.fonts.has(name))
	const own = (ref) => { created.push(ref); return ref }
	const fonts = {}
	if (uses('F1')) fonts.F1 = own(object('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'))
	if (uses('F2')) {
		const glyphs = new Map([...contents.values()].flatMap((c) => [...c.glyphs]))
		fonts.F2 = await fontObjects(font, glyphs, { stream: async (d, data) => own(stream(d + '/Filter/FlateDecode', await deflate(data)).ref), object: (text) => own(object(text)) })
	}
	if (uses('F3')) fonts.F3 = own(object('<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>'))
	const ocgs = layers.map((l) => object(`<</Type/OCG/Name ${utf16Hex(l.name)}>>`))
	created.push(...ocgs)

	const entries = []
	for (const [i, c] of contents) {
		const info = await pageInfo(i)
		if (!info) continue // damaged page: the drawing is only kept in the data
		const { ref, view } = info
		if (!ref) fail('page without object number')
		const page = await pdf.object(ref.num)
		if (!page || page.gen !== ref.gen || !isDict(page.val)) fail('page')
		const d = dict(page.val)
		const name = `ZB${i}_${Math.random().toString(36).slice(2, 7)}`
		const resources = '/ExtGState<<' + c.states.map((s) => `/${s.name}<</Type/ExtGState/CA ${s.alpha}/ca ${s.alpha}/BM/${s.blend}>>`).join('')
			+ '>>/Properties<<' + c.layers.map((li) => `/L${li} ${ocgs[li]}`).join('') + '>>' + `/Font<<${[...c.fonts].map((f) => `/${f} ${fonts[f]}`).join('')}>>`
		const form = stream(`/Type/XObject/Subtype/Form/BBox[${view.join(' ')}]/Resources<<${resources}>>/Filter/FlateDecode`, await deflate(enc(c.content))).ref
		// the page keeps its own content and resources, plus ours
		const old = d.get('Contents')?.val
		const oldValue = await pdf.resolve(old)
		if (!balances.has(i)) {
			const data = await pdf.content(isArray(oldValue) ? array(oldValue) : old ? [old] : [])
			balances.set(i, data ? stateBalance(data) : { before: 0, after: 0 })
		}
		const { before, after } = balances.get(i)
		const push = stream('', enc('q\n'.repeat(1 + before))).ref
		// new line first: the page content may end in the middle of a comment
		const pop = stream('', enc(`\n${'Q '.repeat(1 + after)}q /${name} Do Q\n`)).ref
		created.push(form, push, pop)
		const inner = !oldValue ? '' : isArray(oldValue) ? items(oldValue) : refOf(old) ? raw(old) : fail('page content')
		const res = await pdf.resolve(await pdf.inherited(page.val, 'Resources'))
		const xobjects = res && await pdf.resolve(dict(res).get('XObject')?.val)
		object(withEntries(page.val, {
			Contents: `[${push} ${inner} ${pop}]`,
			Resources: withEntries(res, { XObject: withEntries(xobjects, { [name]: form }) }),
		}), page.num, page.gen)
		entries.push(`[${ref.num} ${ref.gen} R ${push} ${pop} /${name}]`)
	}

	// layers: our groups in addition to those of the document
	const oldOcp = await pdf.resolve(dict(catalog.val).get('OCProperties')?.val)
	let ocp = null
	if (ocgs.length) {
		const o = oldOcp ? dict(oldOcp) : new Map()
		const D = await pdf.resolve(o.get('D')?.val)
		const dd = D ? dict(D) : new Map()
		const add = async (from, refs) => { const a = await pdf.resolve(from?.val); return `[${a ? items(a) : ''} ${refs.join(' ')}]` }
		// top layer first, like in a layer panel
		const order = ocgs.slice().reverse()
		ocp = withEntries(oldOcp, {
			OCGs: await add(o.get('OCGs'), ocgs),
			D: withEntries(D, {
				Order: await add(dd.get('Order'), order),
				ON: await add(dd.get('ON'), ocgs.filter((_, i) => layers[i].visible)),
				OFF: await add(dd.get('OFF'), ocgs.filter((_, i) => !layers[i].visible)),
			}),
		})
	}

	const json = await deflate(new TextEncoder().encode(JSON.stringify(model.toJSON())))
	// Type: a program that rewrites the file can hide all dictionaries in compressed object streams, but
	// never the one of a stream. That way the drawing is still found.
	const data = stream(`/Type/${MARKER}/Filter/FlateDecode`, json)
	const marker = object(`<</V 2/Generator ${utf16Hex('Zeichenbrett for Nextcloud')}/Data ${data.ref}/Pages[${entries.join('\n')}]`
		+ `/OCGs[${ocgs.join(' ')}]/Objects[${created.join(' ')}]/CreatedOCP ${!oldOcp && ocgs.length > 0}>>`)
	const version = { [MARKER]: marker }
	if (ocp) version.OCProperties = ocp
	// layers need PDF 1.5
	if (/^%PDF-1\.[0-4]/.test(dec(bytes, 0, 8)) && !/^\/1\.[5-9]$/.test(raw(dict(catalog.val).get('Version')?.val || valueAt(enc('null '), 0)))) version.Version = '/1.7'
	object(withEntries(catalog.val, version), catalog.num, catalog.gen)

	// cross-reference section of the same kind as in the original file
	const xref = pos
	const useStream = pdf.sections[0].stream
	if (useStream) offsets.set(next++, { gen: 0, pos: xref })
	const nums = [...offsets.keys()].sort((a, b) => a - b)
	const groups = []
	for (const n of nums) {
		const g = groups[groups.length - 1]
		if (g && g[0] + g[1] === n) g[1]++
		else groups.push([n, 1])
	}
	const oldId = await pdf.resolve(pdf.trailer.get('ID')?.val)
	const id = isArray(oldId) ? array(oldId) : []
	const newId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('')
	const info = pdf.trailer.get('Info')?.val
	const trailer = `/Size ${next}/Root ${root.join(' ')} R${info ? '/Info ' + raw(info) : ''}`
		+ `${id.length ? `/ID[${raw(id[0])}<${newId}>]` : ''}/Prev ${pdf.startxref}`
	if (useStream) {
		const rows = new Uint8Array(nums.length * 7)
		const dv = new DataView(rows.buffer)
		nums.forEach((n, i) => {
			const { gen, pos: at } = offsets.get(n)
			rows[i * 7] = 1
			dv.setUint32(i * 7 + 1, at)
			dv.setUint16(i * 7 + 5, gen)
		})
		write(`${next - 1} 0 obj\n<</Type/XRef/W[1 4 2]/Index[${groups.map((g) => g.join(' ')).join(' ')}]${trailer}/Length ${rows.length}>>\nstream\n`)
		write(rows); write('\nendstream\nendobj\n')
	} else {
		write('xref\n0 1\n0000000000 65535 f \n' + groups.map(([first, count]) => `${first} ${count}\n`
			+ Array.from({ length: count }, (_, i) => { const o = offsets.get(first + i); return `${pad(o.pos, 10)} ${pad(o.gen, 5)} n \n` }).join('')).join('')
			+ `trailer\n<<${trailer}>>\n`)
	}
	if (pos > 0xffffffff) fail('file size')
	// a comment with fixed width numbers: where the original ends, the total size, where the drawing data is
	const end = (total) => `${TAIL}${[bytes.length, total, data.at, json.length].map((n) => pad(n, 12)).join(' ')}\nstartxref\n${xref}\n%%EOF\n`
	write(end(pos + end(0).length))

	const out = new Uint8Array(pos - bytes.length)
	let o = 0
	for (const c of chunks) { out.set(c, o); o += c.length }
	return out
}

/**
 * Does the file end with an update written by buildUpdate()? Then the original is simply everything
 * before it. Not if another program has added something after our update.
 * @param {Uint8Array} tail  the end of the file
 * @param {number} size  length of the whole file
 * @return {{ base: number, at: number, length: number }|null}  length of the original, position and
 *   length of the drawing data
 */
export function findUpdate(tail, size) {
	const end = dec(tail, Math.max(0, tail.length - 160))
	const m = new RegExp(TAIL + '(\\d{12}) (\\d{12}) (\\d{12}) (\\d{12})\\nstartxref\\n\\d+\\n%%EOF\\n$').exec(end)
	if (!m) return null
	const [base, total, at, length] = m.slice(1).map(Number)
	return total !== size || base >= total || at < base || at + length > total ? null : { base, at, length }
}

/** the drawing (as in Model.toJSON()), null if the data is damaged */
export async function readDrawing(data) {
	try {
		return JSON.parse(new TextDecoder().decode(await inflate(data)))
	} catch (e) {
		return null
	}
}

/** findUpdate() and readDrawing() for a complete file: { base, json } or null */
export async function splitUpdate(bytes) {
	const own = findUpdate(bytes.subarray(-160), bytes.length)
	const json = own && await readDrawing(bytes.subarray(own.at, own.at + own.length))
	return json ? { base: own.base, json } : null
}
