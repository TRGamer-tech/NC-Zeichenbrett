// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Saving drawings in PDFs: both ways, and the way back to the original
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { Model } from '../src/editor/model.js'
import { needsFont, parseFont } from '../src/editor/pdffont.js'
import { exportPdf, stripBytes } from '../src/editor/pdfsave.js'
import { buildUpdate, checkUpdate, splitUpdate } from '../src/editor/pdfupdate.js'

const stroke = (page, id = 'a') => ({ id, type: 'stroke', page, tool: 'pen', paths: [[100, 100, 200, 120, 300, 100]], color: '#ff0000', width: 3, opacity: 1, cap: 'round' })
const label = (page, text) => ({ id: 't', type: 'text', page, x: 50, y: 300, ux: 1, uy: 0, vx: 0, vy: -1, size: 14, color: '#0000ff', opacity: 1, text, w: 100, h: 17 })
function drawing(...items) { const m = new Model(); for (const it of items) m.addItem(it); return m }

async function sample(useObjectStreams) {
	const doc = await PDFDocument.create()
	const font = await doc.embedFont(StandardFonts.Helvetica)
	for (let i = 0; i < 3; i++) {
		const page = doc.addPage(i === 1 ? [842, 595] : [595, 842])
		page.drawText(`Original page ${i + 1}`, { x: 50, y: 500, font })
		if (i === 2) page.setRotation(degrees(90))
	}
	return doc.save({ useObjectStreams })
}
async function read(bytes) {
	const pdf = await getDocument({ data: bytes.slice(), verbosity: 0, standardFontDataUrl: new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url).pathname }).promise
	const pages = []
	for (let i = 1; i <= pdf.numPages; i++) {
		const page = await pdf.getPage(i)
		pages.push({ ref: page.ref, view: page.view, text: (await page.getTextContent()).items.map((x) => x.str).join(''), ops: (await page.getOperatorList()).fnArray.length })
	}
	const layers = [...await pdf.getOptionalContentConfig()].map(([, group]) => group.name)
	return { pages, layers, close: () => pdf.loadingTask.destroy() }
}
const append = async (bytes, model, font, missing) => {
	const pdf = await read(bytes)
	const update = await buildUpdate(bytes, model, pdf.pages.length, async (i) => pdf.pages[i], font, missing)
	await pdf.close()
	return new Uint8Array(Buffer.concat([bytes, update]))
}

for (const streams of [false, true]) {
	test(`appending to a PDF with ${streams ? 'compressed objects' : 'a classic table'}`, async () => {
		const original = await sample(streams)
		const before = await read(original)
		const saved = await append(original, drawing(stroke(0), label(2, 'Grüezi')))
		assert.deepEqual(saved.subarray(0, original.length), original, 'the original is not touched')
		const after = await read(saved)
		assert.equal(after.pages.length, 3)
		assert.ok(after.pages[0].ops > before.pages[0].ops && after.pages[1].ops === before.pages[1].ops)
		assert.match(after.pages[2].text, /Original page 3.*Grüezi/)
		assert.deepEqual(after.layers, ['Zeichenbrett'])

		const back = await splitUpdate(saved)
		assert.equal(back.base, original.length)
		const again = new Model(); again.load(back.json)
		assert.equal(again.layers[0].items.length, 2)
		again.addItem(stroke(1, 'b'))
		const twice = await append(saved.subarray(0, back.base), again)
		assert.equal((await splitUpdate(twice)).base, original.length, 'nothing piles up')
		await before.close(); await after.close()
	})

	test(`another program rewrites the file (${streams ? 'compressed objects' : 'classic'}): the drawing is still found`, async () => {
		const original = await sample(streams)
		const saved = await append(original, drawing(stroke(0), label(0, 'Hallo')))
		const other = await (await PDFDocument.load(saved)).save({ useObjectStreams: streams })
		assert.equal(await splitUpdate(other), null)
		const { clean, json } = await stripBytes(other)
		assert.equal(json.layers[0].items.length, 2)
		const pdf = await read(clean)
		assert.equal(pdf.pages[0].text.trim(), 'Original page 1')
		await pdf.close()
	})
}

test('rewriting with pdf-lib, for damaged files', async () => {
	const original = await sample(false)
	const saved = await exportPdf(original, drawing(stroke(0), label(1, 'Text')), 3)
	const pdf = await read(saved)
	assert.match(pdf.pages[1].text, /Original page 2.*Text/)
	const { clean, json } = await stripBytes(saved)
	assert.equal(json.layers[0].items.length, 2)
	const back = await read(clean)
	assert.equal(back.pages[1].text.trim(), 'Original page 2')
	await pdf.close(); await back.close()
})

test('what cannot be appended to is refused', async () => {
	const original = await sample(false)
	await assert.rejects(checkUpdate(original.subarray(0, original.length - 200)))
	await assert.rejects(checkUpdate(new TextEncoder().encode('no PDF')))
	const text = Buffer.from(original).toString('latin1')
	await assert.rejects(checkUpdate(new Uint8Array(Buffer.from(text.replace(/\/Root/, '/Encrypt 1 0 R/Root'), 'latin1'))), /encrypted/)
})

test('text with letters that Helvetica does not have', async () => {
	assert.ok(!needsFont('Grüezi 5 €')); assert.ok(needsFont('Петров')); assert.ok(needsFont('Łódź'))
	const font = parseFont(new Uint8Array(readFileSync(new URL('../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf', import.meta.url))))
	const missing = new Set()
	const pdf = await read(await append(await sample(false), drawing(label(0, 'Łódź Петров 漢')), font, missing))
	assert.match(pdf.pages[0].text, /Łódź Петров \?$/)
	assert.deepEqual([...missing], ['漢'])
	await pdf.close()
})
