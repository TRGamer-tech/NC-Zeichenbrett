// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// PDF reading and writing with pdf-lib. This is the slow path that parses and rewrites the whole
// file; it is only loaded for
// * PDFs that pdfupdate.js cannot extend (e.g. with damaged cross-reference data), and
// * reopening drawings that were saved by version 1.7 or older, or whose file was changed by
//   another program afterwards.
//
// The result has the same structure as described in pdfupdate.js. Re-opening removes exactly the
// objects listed in /ZeichenbrettData, so the drawings stay editable and are never burnt in twice.

import {
	PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFHexString, PDFRawStream, PDFStream,
	PDFObjectParser, decodePDFRawStream,
} from 'pdf-lib'
import { drawingsByPage, pageContent, stateBalance, deflate } from './pdfcontent.js'
import { fontObjects } from './pdffont.js'
import { MARKER } from './pdfupdate.js'

const N = (name) => PDFName.of(name)

/**
 * pdf-lib waits for a timer after every 100 (loading) or 50 (saving) objects by default, which
 * added many seconds for files with tens of thousands of objects.
 */
async function load(bytes) {
	const doc = await PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: Infinity })
	// Object numbers that were used again have a new generation. pdf-lib keeps both and then writes a
	// damaged cross-reference table, so drop the outdated ones.
	const newest = new Map()
	for (const [ref] of doc.context.enumerateIndirectObjects()) {
		const other = newest.get(ref.objectNumber)
		if (!other) { newest.set(ref.objectNumber, ref); continue }
		const [old, now] = other.generationNumber > ref.generationNumber ? [ref, other] : [other, ref]
		doc.context.delete(old)
		newest.set(ref.objectNumber, now)
	}
	return doc
}

// no object streams: keeps the marker greppable so opening un-annotated PDFs stays fast
const save = (doc) => doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: Infinity })

/** Load a PDF, remove previous Zeichenbrett data. Returns { clean bytes | null, json } */
export async function stripBytes(bytes) {
	const doc = await load(bytes)
	const json = strip(doc)
	return json ? { clean: await save(doc), json } : { clean: null, json: null }
}

/** Would exportPdf() work? Throws if not. */
export async function checkRewrite(bytes, pageCount) {
	pagesOf(await load(bytes), pageCount)
}

function pagesOf(doc, pageCount) {
	const pages = doc.getPages()
	// pdf-lib skips pages without a type, the drawings would end up on the wrong page
	if (pages.length !== pageCount) throw new Error(`the document has ${pageCount} pages, but ${pages.length} were found`)
	return pages
}

function lookupInherited(ctx, dict, key) {
	let d = dict
	for (let depth = 0; d instanceof PDFDict && depth < 64; depth++) {
		const v = d.get(N(key))
		if (v !== undefined) return v
		const parent = d.get(N('Parent'))
		d = parent ? ctx.lookup(parent) : null
	}
	return undefined
}

/** remove references from an array, returns those that were found */
function removeRefs(arr, refs) {
	const found = []
	if (!(arr instanceof PDFArray)) return found
	for (let i = arr.size() - 1; i >= 0; i--) {
		const o = arr.get(i)
		if (o instanceof PDFRef && refs.has(o.toString())) { found.push(o.toString()); arr.remove(i) }
	}
	return found
}

/**
 * Remove everything a previous Zeichenbrett export added. Returns the drawing (JSON) or null if there
 * is none. If its data cannot be read, nothing is removed: the drawing stays visible, although it
 * cannot be edited any more.
 */
export function strip(doc) {
	const ctx = doc.context
	const cat = doc.catalog
	const entry = cat.lookupMaybe(N(MARKER), PDFDict)
	if (!entry) return null

	let json = null
	const dataRef = entry.get(N('Data'))
	try {
		const ds = dataRef && ctx.lookup(dataRef)
		if (ds instanceof PDFRawStream) json = JSON.parse(new TextDecoder().decode(decodePDFRawStream(ds).decode()))
	} catch (e) {
		console.warn('[zeichenbrett] the stored drawing is damaged', e)
	}
	if (!Array.isArray(json?.layers)) return null

	// What we have added to the pages: streams before / after the content, and the name of the drawing,
	// which contains the number the page had at that time (ZB<index>_...)
	const streams = new Set()
	const indexOf = new Map() // stream after the content -> old page index
	const names = new Map() // name of the drawing -> old page index
	const pageEntries = entry.lookupMaybe(N('Pages'), PDFArray)
	const recorded = [] // the pages as they were when saving: [old index, page]
	for (let i = 0; pageEntries && i < pageEntries.size(); i++) {
		const pe = pageEntries.lookupMaybe(i, PDFArray)
		if (!pe || pe.size() < 4) continue
		streams.add(String(pe.get(1))).add(String(pe.get(2)))
		const name = pe.get(3)
		if (!(name instanceof PDFName)) continue
		const old = /^\/?ZB(\d+)_/.exec(name.asString())
		if (!old) continue
		names.set(name, Number(old[1]))
		indexOf.set(String(pe.get(2)), Number(old[1]))
		recorded.push([Number(old[1]), ctx.lookup(pe.get(0))])
	}

	// Another program can have inserted, deleted, moved or copied pages: follow the drawings
	const now = new Map() // old page index -> current ones
	let pages
	try {
		pages = doc.getPages().map((page, i) => [i, page.node])
	} catch (e) {
		pages = recorded // damaged page tree
	}
	const put = (old, i) => { if (!now.get(old)?.includes(i)) now.set(old, [...(now.get(old) || []), i]) }
	const xobjects = (page) => {
		const res = ctx.lookup(lookupInherited(ctx, page, 'Resources'))
		const xo = res instanceof PDFDict && ctx.lookup(res.get(N('XObject')))
		return xo instanceof PDFDict ? xo : null
	}
	pages = pages.filter(([, page]) => page instanceof PDFDict)
	for (const [i, page] of pages) {
		for (const ref of removeRefs(page.lookup(N('Contents')), streams)) if (indexOf.has(ref)) put(indexOf.get(ref), i)
	}
	// Programs that "clean up" a file join the content streams, then only the name is left in there
	for (const [name, old] of names) {
		if (now.has(old)) continue
		for (const [i, page] of pages) if (xobjects(page)?.has(name) && uses(ctx, page, name)) put(old, i)
	}
	for (const [, page] of pages) {
		const xo = xobjects(page)
		if (xo) for (const name of names.keys()) xo.delete(name)
	}
	for (const layer of json.layers) {
		if (!Array.isArray(layer?.items)) continue
		layer.items = layer.items.flatMap((it) => (it ? (now.get(it.page) || []).map((page, k) => (k ? { ...it, page, id: undefined } : { ...it, page })) : []))
	}

	const ours = entry.lookupMaybe(N('OCGs'), PDFArray)
	const ocp = cat.lookupMaybe(N('OCProperties'), PDFDict)
	if (ours && ocp) {
		const set = new Set()
		for (let i = 0; i < ours.size(); i++) set.add(String(ours.get(i)))
		removeRefs(ocp.lookupMaybe(N('OCGs'), PDFArray), set)
		const d = ocp.lookupMaybe(N('D'), PDFDict)
		if (d) for (const k of ['Order', 'ON', 'OFF']) removeRefs(d.lookupMaybe(N(k), PDFArray), set)
		const remaining = ocp.lookupMaybe(N('OCGs'), PDFArray)
		if (entry.get(N('CreatedOCP'))?.asBoolean?.() && (!remaining || remaining.size() === 0)) {
			cat.delete(N('OCProperties'))
		}
	}

	const objs = entry.lookupMaybe(N('Objects'), PDFArray)
	if (objs) for (let i = 0; i < objs.size(); i++) { const r = objs.get(i); if (r instanceof PDFRef) ctx.delete(r) }
	if (dataRef instanceof PDFRef) ctx.delete(dataRef)
	const entryRef = cat.get(N(MARKER))
	cat.delete(N(MARKER))
	if (entryRef instanceof PDFRef) ctx.delete(entryRef)
	return json
}

/** Does the content of a page draw this XObject? Assumed if the content cannot be read. */
function uses(ctx, page, name) {
	const c = page.lookup(N('Contents'))
	const list = c instanceof PDFArray ? Array.from({ length: c.size() }, (_, i) => ctx.lookup(c.get(i))) : [c]
	try {
		return list.some((s) => s instanceof PDFRawStream && new TextDecoder('latin1').decode(decodePDFRawStream(s).decode()).includes(name.asString() + ' Do'))
	} catch (e) {
		return true
	}
}

/** the page's own content array: arrays can be shared between pages, so never change one in place */
function ownContents(ctx, page) {
	const raw = page.get(N('Contents'))
	const val = raw ? ctx.lookup(raw) : undefined
	const arr = ctx.obj([])
	if (val instanceof PDFArray) for (let i = 0; i < val.size(); i++) arr.push(val.get(i))
	else if (raw instanceof PDFRef && val) arr.push(raw)
	else if (val instanceof PDFStream) arr.push(ctx.register(val)) // direct stream (rare, not really allowed)
	page.set(N('Contents'), arr)
	return arr
}

/** unmatched q / Q in the original content, see stateBalance() */
function balanceOf(ctx, contents) {
	const parts = []
	try {
		for (let i = 0; i < contents.size(); i++) {
			const s = ctx.lookup(contents.get(i))
			if (s instanceof PDFRawStream) parts.push(decodePDFRawStream(s).decode(), new Uint8Array([10]))
		}
	} catch (e) {
		return { before: 0, after: 0 } // unusual filter
	}
	const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0))
	let at = 0
	for (const x of parts) { all.set(x, at); at += x.length }
	return stateBalance(all)
}

/** the page's own (shallow copies of) resources and XObject dictionary */
function ownXObjects(ctx, page) {
	const inherited = lookupInherited(ctx, page, 'Resources')
	const old = inherited ? ctx.lookup(inherited) : null
	const res = old instanceof PDFDict ? old.clone(ctx) : ctx.obj({})
	page.set(N('Resources'), res)
	const oldX = ctx.lookup(res.get(N('XObject')))
	const xo = oldX instanceof PDFDict ? oldX.clone(ctx) : ctx.obj({})
	res.set(N('XObject'), xo)
	return xo
}

/**
 * Build the annotated PDF by rewriting the whole document.
 * @param {Uint8Array} cleanBytes original PDF without previous Zeichenbrett data
 * @param {import('./model.js').Model} model
 * @param {number} pageCount
 * @param {object|null} font  see pageContent()
 * @param {Set<string>|null} missing
 */
export async function exportPdf(cleanBytes, model, pageCount, font = null, missing = null) {
	const doc = await load(cleanBytes)
	const ctx = doc.context
	const pages = pagesOf(doc, pageCount)
	const created = []
	const pageEntries = []
	const { layers, pages: drawings } = drawingsByPage(model, pages.length)
	const contents = [...drawings].map(([pi, perLayer]) => [pi, pageContent(layers, perLayer, font, missing)])

	const own = (ref) => { created.push(ref); return ref }
	const parse = (text) => PDFObjectParser.forBytes(new TextEncoder().encode(text), ctx).parseObject()
	const object = (text) => own(ctx.register(parse(text)))
	const uses = (name) => contents.some(([, c]) => c.fonts.has(name))
	const fonts = {}
	if (uses('F1')) fonts.F1 = object('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>')
	if (uses('F2')) {
		fonts.F2 = await fontObjects(font, new Map(contents.flatMap(([, c]) => [...c.glyphs])), {
			stream: async (dict, data) => own(ctx.register(PDFRawStream.of(parse(`<<${dict}/Filter/FlateDecode>>`), await deflate(data)))),
			object,
		})
	}
	if (uses('F3')) fonts.F3 = object('<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>')

	// Optional Content Groups = PDF layers
	const ocgRefs = layers.map((l) => own(ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(l.name) }))))
	let createdOCP = false
	if (ocgRefs.length) {
		let ocp = doc.catalog.lookupMaybe(N('OCProperties'), PDFDict)
		if (!ocp) {
			ocp = ctx.obj({ OCGs: [], D: { Order: [], ON: [], OFF: [] } })
			doc.catalog.set(N('OCProperties'), ocp)
			createdOCP = true
		}
		let ocgs = ocp.lookupMaybe(N('OCGs'), PDFArray)
		if (!ocgs) { ocgs = ctx.obj([]); ocp.set(N('OCGs'), ocgs) }
		let d = ocp.lookupMaybe(N('D'), PDFDict)
		if (!d) { d = ctx.obj({}); ocp.set(N('D'), d) }
		const arr = (k) => {
			let a = d.lookupMaybe(N(k), PDFArray)
			if (!a) { a = ctx.obj([]); d.set(N(k), a) }
			return a
		}
		const order = arr('Order')
		// Order lists top layer first, like a layer panel
		for (let i = ocgRefs.length - 1; i >= 0; i--) {
			ocgs.push(ocgRefs[i])
			order.push(ocgRefs[i])
			arr(layers[i].visible ? 'ON' : 'OFF').push(ocgRefs[i])
		}
	}

	for (const [pi, c] of contents) {
		const page = pages[pi]
		const extG = {}
		for (const { name, alpha, blend } of c.states) extG[name] = { Type: 'ExtGState', CA: Number(alpha), ca: Number(alpha), BM: blend }
		const props = {}
		for (const li of c.layers) props['L' + li] = ocgRefs[li]
		const font = {}
		for (const f of c.fonts) font[f] = fonts[f]
		let mb = { x: 0, y: 0, width: 612, height: 792 } // as pdf.js does if a page has no size
		try { mb = page.getMediaBox() } catch (e) { /* keep */ }
		const form = PDFRawStream.of(ctx.obj({
			Type: 'XObject',
			Subtype: 'Form',
			BBox: [mb.x, mb.y, mb.x + mb.width, mb.y + mb.height],
			Resources: { ExtGState: extG, Properties: props, Font: font },
			Filter: 'FlateDecode',
		}), await deflate(new TextEncoder().encode(c.content)))
		const formRef = own(ctx.register(form))
		const xnameStr = 'ZB' + pi + '_' + Math.random().toString(36).slice(2, 7)
		const content = ownContents(ctx, page.node)
		const { before, after } = balanceOf(ctx, content)
		const head = own(ctx.register(ctx.stream('q\n'.repeat(1 + before))))
		// new line first: the page content may end in the middle of a comment
		const tail = own(ctx.register(ctx.stream(`\n${'Q '.repeat(1 + after)}q /${xnameStr} Do Q\n`)))
		content.insert(0, head)
		content.push(tail)
		ownXObjects(ctx, page.node).set(N(xnameStr), formRef)
		pageEntries.push(ctx.obj([page.ref, head, tail, N(xnameStr)]))
	}

	const json = await deflate(new TextEncoder().encode(JSON.stringify(model.toJSON())))
	const dataRef = ctx.register(PDFRawStream.of(ctx.obj({ Type: MARKER, Filter: 'FlateDecode' }), json))
	doc.catalog.set(N(MARKER), ctx.register(ctx.obj({
		V: 1,
		Generator: PDFHexString.fromText('Zeichenbrett for Nextcloud'),
		Data: dataRef,
		Pages: pageEntries,
		OCGs: ocgRefs,
		Objects: created,
		CreatedOCP: createdOCP,
	})))
	return save(doc)
}
