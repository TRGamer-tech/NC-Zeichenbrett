// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Build: node build.mjs [--watch]
import * as esbuild from 'esbuild'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'

const watch = process.argv.includes('--watch')
const prod = !watch

rmSync('js', { recursive: true, force: true })
mkdirSync('js', { recursive: true })

const common = {
	bundle: true,
	minify: prod,
	sourcemap: prod ? false : 'inline',
	target: ['es2022', 'chrome110', 'firefox115', 'safari16.4'],
	legalComments: 'none', // all notices are in js/THIRD-PARTY-LICENSES.txt
	logLevel: 'info',
	metafile: true,
	define: { 'process.env.NODE_ENV': JSON.stringify(prod ? 'production' : 'development') },
}

const builds = [
	// tiny bootstrap for the Files app (classic script)
	{ ...common, entryPoints: ['src/main.js'], outfile: 'js/zeichenbrett-main.js', format: 'iife' },
	// page opened by the mobile apps (Direct Editing)
	{ ...common, entryPoints: ['src/direct.js'], outfile: 'js/zeichenbrett-direct.js', format: 'iife' },
	// admin + personal settings page
	{ ...common, entryPoints: ['src/settings.js'], outfile: 'js/zeichenbrett-settings.js', format: 'iife' },
	// the editor, loaded on demand via import()
	{ ...common, entryPoints: { 'zeichenbrett-editor': 'src/editor/index.js' }, outdir: 'js', splitting: true, chunkNames: 'zb-[hash]', format: 'esm', loader: { '.css': 'text' } },
]

// pdf.js workers. Copied with a .js extension so every web server sends a JavaScript MIME type.
// (the "legacy" build, as in src/editor/pdfdoc.js)
for (const name of ['worker', 'renderer']) copyFileSync(`node_modules/pdfjs-dist/legacy/build/pdf.${name}.min.mjs`, `js/pdf.${name}.min.js`)
// pdf.js helper data: WebAssembly decoders, standard fonts, CJK character maps, ICC profiles. Without
// the JavaScript engine for scripts inside PDFs, they are never run here.
for (const dir of ['wasm', 'standard_fonts', 'cmaps', 'iccs']) {
	cpSync(`node_modules/pdfjs-dist/${dir}`, `js/pdfjs/${dir}`, { recursive: true, filter: (f) => !/quickjs/i.test(f) })
}

if (watch) {
	for (const b of builds) (await esbuild.context(b)).watch()
} else {
	const results = await Promise.all(builds.map((b) => esbuild.build(b)))
	writeLicenses(results.flatMap((r) => Object.values(r.metafile.outputs).flatMap((o) => Object.entries(o.inputs).filter(([, i]) => i.bytesInOutput > 0).map(([f]) => f))))
}

/** Licence texts of all packages that ended up in the bundles */
function writeLicenses(inputs) {
	const dirs = new Set([realpathSync('node_modules/pdfjs-dist')])
	for (const f of inputs) {
		const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f)
		if (m) dirs.add(realpathSync(m[1]))
	}
	// the webdav package is a bundle itself: it contains its dependencies
	const root = realpathSync('node_modules')
	const addDependencies = (dir) => {
		for (const name of Object.keys(JSON.parse(readFileSync(dir + '/package.json', 'utf8')).dependencies || {})) {
			const sub = [`${dir}/node_modules/${name}`, `${root}/${name}`].find((d) => existsSync(d + '/package.json'))
			if (sub && !dirs.has(sub)) { dirs.add(sub); addDependencies(sub) }
		}
	}
	for (const dir of [...dirs]) if (dir.endsWith('/webdav')) addDependencies(dir)
	const packages = [...dirs].map((dir) => {
		const { name, version, license, author, repository } = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
		const by = typeof author === 'string' ? author : author?.name
		const url = typeof repository === 'string' ? repository : repository?.url
		const files = readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
			if (!/^(licen[cs]e|notice|copying)/i.test(f.name)) return []
			// some packages keep them in a folder (REUSE)
			return f.isDirectory() ? readdirSync(`${dir}/${f.name}`).map((x) => `${f.name}/${x}`) : [f.name]
		})
		if (!license && !files.length) throw new Error('no licence found for ' + name)
		return {
			name,
			head: [`${name} ${version}`, `Licence: ${typeof license === 'string' ? license : 'see below'}`, by && `Author: ${by}`, url && `Source: ${url}`].filter(Boolean).join('\n'),
			files: files.sort().map((f) => readFileSync(`${dir}/${f}`, 'utf8').trim()),
		}
	})
	packages.sort((a, b) => (a.name < b.name ? -1 : 1))
	// long texts that several packages share are only included once
	const first = new Map()
	for (const p of packages) {
		p.text = [p.head, ...p.files.map((text) => {
			if (text.length > 5000 && first.has(text)) return `\nLicence text: the same as for ${first.get(text)}, see above`
			first.set(text, p.name)
			return '\n' + text
		})].join('\n')
	}
	writeFileSync('js/THIRD-PARTY-LICENSES.txt', 'Zeichenbrett contains these packages. The licences of the files in js/pdfjs/ are next to them.\n\n'
		+ packages.map((p) => p.text).join('\n\n' + '='.repeat(80) + '\n\n') + '\n')
}
