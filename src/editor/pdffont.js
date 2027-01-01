// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Text in PDFs. Helvetica (built into every PDF viewer) only has the characters of WinAnsiEncoding,
// that is Western European. For everything else (Petrović, Łódź, ≥, Cyrillic, ...) Liberation Sans is
// embedded; it has the same letter widths and is already shipped with the app for pdf.js.

// WinAnsiEncoding: Latin-1 plus these characters at 0x80 to 0x9f (0 = unused)
const WIN_80 = [
	0x20ac, 0, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0, 0x17d, 0,
	0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0, 0x17e, 0x178,
]
const WIN = new Map(WIN_80.map((u, i) => [u, 0x80 + i]).filter(([u]) => u))

/** code of a character in WinAnsiEncoding, or -1 */
function winAnsi(cp) {
	if ((cp >= 0x20 && cp < 0x7f) || (cp >= 0xa0 && cp <= 0xff && cp !== 0xad)) return cp
	return WIN.get(cp) ?? -1
}

// check marks: another font that every PDF viewer has
const DINGBATS = new Map([[0x2713, 0x33], [0x2714, 0x34], [0x2715, 0x35], [0x2716, 0x36], [0x2717, 0x37], [0x2718, 0x38], [0x2611, 0x33], [0x2612, 0x38]])
// same look, but in the font
const SAME = new Map([[0x2300, 'Ø'], [0x2205, 'Ø'], [0x2010, '-'], [0x2011, '-'], [0x2012, '–'], [0x2015, '–']])
const INVISIBLE = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufe00-\ufe0f\ufeff]/

const hex = (n, w) => n.toString(16).padStart(w, '0')

/**
 * Split a line of text into pieces of one font: [font name, hex string][].
 * F1 = Helvetica, F2 = the embedded font (needs `font`), F3 = ZapfDingbats.
 * Characters that none of them has become "?" and are added to `missing`.
 */
export function textRuns(line, font, missing) {
	const runs = []
	const add = (name, code) => {
		const last = runs[runs.length - 1]
		if (last && last[0] === name) last[1] += code
		else runs.push([name, code])
	}
	const one = (ch, again) => {
		const cp = ch.codePointAt(0)
		if (INVISIBLE.test(ch)) return true
		const c = winAnsi(cp)
		if (c >= 0) { add('F1', hex(c, 2)); return true }
		if (/\s/.test(ch)) { add('F1', '20'); return true }
		const g = font ? font.gid(cp) : 0
		if (g) { add('F2', hex(g, 4)); return true }
		if (DINGBATS.has(cp)) { add('F3', hex(DINGBATS.get(cp), 2)); return true }
		if (again) return false
		const other = SAME.get(cp) || ch.normalize('NFKC')
		return other !== ch && [...other].every((x) => one(x, true))
	}
	for (const ch of line.normalize('NFC')) {
		if (!one(ch)) { add('F1', '3f'); missing?.add(ch) }
	}
	return runs
}

/** does a text need the embedded font? */
export function needsFont(text) {
	const missing = new Set()
	text.split('\n').forEach((l) => textRuns(l, null, missing))
	return missing.size > 0
}

/** Read what PDF needs to know from a TrueType font file */
export function parseFont(bytes) {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	const tables = {}
	for (let i = 0, n = dv.getUint16(4); i < n; i++) {
		const p = 12 + i * 16
		tables[String.fromCharCode(...bytes.subarray(p, p + 4))] = dv.getUint32(p + 8)
	}
	const { head, hhea, hmtx, cmap, post } = tables
	const scale = 1000 / dv.getUint16(head + 18)
	const count = dv.getUint16(hhea + 34)
	// character map: format 4 (Unicode, basic plane)
	let at = 0
	for (let i = 0, n = dv.getUint16(cmap + 2); i < n; i++) {
		const o = cmap + dv.getUint32(cmap + 8 + i * 8)
		if (dv.getUint16(o) === 4) at = o
	}
	if (!at) throw new Error('no character map')
	const segs = dv.getUint16(at + 6) / 2
	const end = at + 14; const start = end + segs * 2 + 2; const delta = start + segs * 2; const range = delta + segs * 2
	const gid = (cp) => {
		if (cp > 0xffff) return 0
		for (let i = 0; i < segs; i++) {
			if (dv.getUint16(end + i * 2) < cp) continue
			const s = dv.getUint16(start + i * 2)
			if (s > cp) return 0
			const r = dv.getUint16(range + i * 2)
			if (!r) return (cp + dv.getUint16(delta + i * 2)) & 0xffff
			const g = dv.getUint16(range + i * 2 + r + (cp - s) * 2)
			return g && (g + dv.getUint16(delta + i * 2)) & 0xffff
		}
		return 0
	}
	const px = (o) => Math.round(dv.getInt16(o) * scale)
	return {
		bytes,
		gid,
		width: (g) => Math.round(dv.getUint16(hmtx + Math.min(g, count - 1) * 4) * scale),
		bbox: [36, 38, 40, 42].map((o) => px(head + o)),
		ascent: px(hhea + 4),
		descent: px(hhea + 6),
		italic: dv.getInt32(post + 4) / 65536,
	}
}

/**
 * The font as PDF objects.
 * @param {(dict: string, data: Uint8Array) => string|Promise<string>} stream  adds a stream (compressed), returns its reference
 * @param {(text: string) => string} object  adds an object, returns its reference
 * @param {Map<number, number>} used  glyph -> character, for copying and searching text
 */
export async function fontObjects(font, used, { stream, object }) {
	const file = await stream(`/Length1 ${font.bytes.length}`, font.bytes)
	const descriptor = object(`<</Type/FontDescriptor/FontName/LiberationSans/Flags 32/FontBBox[${font.bbox.join(' ')}]/ItalicAngle ${font.italic}`
		+ `/Ascent ${font.ascent}/Descent ${font.descent}/CapHeight 729/StemV 80/FontFile2 ${file}>>`)
	const glyphs = [...used].sort((a, b) => a[0] - b[0])
	const cid = object(`<</Type/Font/Subtype/CIDFontType2/BaseFont/LiberationSans/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>`
		+ `/FontDescriptor ${descriptor}/CIDToGIDMap/Identity/DW 556/W[${glyphs.map(([g]) => `${g}[${font.width(g)}]`).join('')}]>>`)
	const lines = glyphs.map(([g, cp]) => `<${hex(g, 4)}> <${hex(cp, 4)}>`)
	const blocks = []
	for (let i = 0; i < lines.length; i += 100) blocks.push(`${Math.min(100, lines.length - i)} beginbfchar\n${lines.slice(i, i + 100).join('\n')}\nendbfchar\n`)
	const map = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo <</Registry (Adobe) /Ordering (UCS) /Supplement 0>> def\n'
		+ '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n' + blocks.join('') + 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n'
	const unicode = await stream('', new TextEncoder().encode(map))
	return object(`<</Type/Font/Subtype/Type0/BaseFont/LiberationSans/Encoding/Identity-H/DescendantFonts[${cid}]/ToUnicode ${unicode}>>`)
}
