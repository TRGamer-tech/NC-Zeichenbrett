// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Editor shell: one toolbar, dialogs, keyboard, save, save as copy.

import { generateFilePath } from '@nextcloud/router'
import css from './editor.css'
import { ICONS } from './icons.js'
import { focused, h, targetOf } from './dom.js'
import { modal, notice, topDialog, closeDialogs, setDialogParent } from './dialog.js'
import { Model } from './model.js'
import { Viewer } from './viewer.js'
import { Tools, TOOLS, SHAPES } from './tools.js'
import { setPdfFiles, startWorker, stopWorker, openPdf, openPartialPdf, exportPdf, pdfSource } from './pdfdoc.js'
import { openImage, exportImage, imageSource, canExport, WRITABLE } from './imagedoc.js'
import { setFontFile, loadTextFont } from './render.js'
import { t } from '../l10n.js'
import { DavIO, DirectIO } from './io.js'
import { ABORTED } from './dav.js'
import { TextField } from './textedit.js'
import { previewsOf, keepPreviews } from './previews.js'

export { DirectIO }

const APP_ID = 'zeichenbrett'
const COLORS = [
	['#000000', () => t('Black')], ['#e53935', () => t('Red')], ['#fb8c00', () => t('Orange')], ['#fdd835', () => t('Yellow')],
	['#43a047', () => t('Green')], ['#1e88e5', () => t('Blue')], ['#8e24aa', () => t('Purple')], ['#ffffff', () => t('White')],
]
// thin / medium / thick, in screen pixels
const SIZES = {
	pen: { key: 'width', values: [2, 4, 8] },
	marker: { key: 'markerWidth', values: [10, 20, 36] },
	shape: { key: 'width', values: [2, 4, 8] }, // shapes use the pen width
	eraser: { key: 'eraserSize', values: [12, 30, 70] },
	text: { key: 'fontSize', values: [14, 22, 36] },
}
const SETTINGS_KEY = 'zeichenbrett.settings.v2'
const EXT = { 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg', 'jpe', 'jfif'], 'image/webp': ['webp'], 'application/pdf': ['pdf'] }

const noPassword = (e) => e?.name === 'PasswordException' || e?.message === 'no password'

let current = null

function loadSettings() {
	const d = { tool: 'pen', shape: 'rect', color: '#e53935', width: 4, markerWidth: 20, eraserSize: 30, fontSize: 22, fingerMode: 'auto', penSeen: false }
	try {
		const s = { ...d, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }
		for (const k of Object.keys(d)) if (typeof s[k] !== typeof d[k] || (typeof d[k] === 'number' && !(s[k] > 0))) s[k] = d[k]
		if (!TOOLS[s.tool]) s.tool = d.tool
		if (!SHAPES[s.shape]) s.shape = d.shape
		if (!/^#[0-9a-f]{6}$/i.test(s.color)) s.color = d.color
		return s
	} catch (e) { return d }
}
function storeSettings(s) {
	try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)) } catch (e) { /* private mode */ }
}

function iconBtn(icon, title, onclick, extra = {}) {
	const b = h('button', { type: 'button', class: 'zb-btn' + (extra.class ? ' ' + extra.class : ''), title, 'aria-label': title, onclick, html: ICONS[icon] })
	if (extra.label) b.append(h('span', {}, extra.label))
	return b
}

function splitName(name) {
	const i = name.lastIndexOf('.')
	return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name, '']
}

let webp = null
/** Safari cannot write WebP */
const canWriteWebp = () => (webp ??= document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp'))

/**
 * @param {object} node  Files app node (or { basename, mime } with opts.io)
 * @param {{ version?: string, io?: object, jsBase?: string, stat?: Promise<string|null> }} opts
 *   stat = see DavIO
 */
export async function openEditor(node, { version = '', io = null, jsBase = '', stat } = {}) {
	if (current) return
	const js = jsBase || generateFilePath(APP_ID, '', 'js/')
	const v = '?v=' + encodeURIComponent(version)
	setPdfFiles(js + 'pdf.worker.min.js' + v, js + 'pdf.renderer.min.js' + v, js + 'pdfjs/')
	setFontFile(js + 'pdfjs/standard_fonts/LiberationSans-Regular.ttf')
	const editor = current = new Editor(node, io || new DavIO(node, stat))
	try {
		await Promise.race([editor.init(), editor.ended]) // what is being opened may never finish after closing
	} catch (e) {
		if (editor.closed) return
		console.error('[zeichenbrett]', e)
		editor.fail(e)
	}
}

class Editor {
	constructor(node, io) {
		this.settings = loadSettings()
		this.io = io
		this.isPdf = io.mime === 'application/pdf'
		this.model = new Model()
		this.closed = false
		this.busy = null // { cancel() } while a file is being saved
		this.abort = new AbortController()
		this.ended = new Promise((resolve) => { this.end = resolve })
		this.root = h('div', { class: 'zb-root', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Zeichenbrett', tabindex: '-1' })
		this.loadingText = h('div', { class: 'zb-loading-text', role: 'status' }, t('Loading {name} …', { name: node.basename }))
		this.loading = h('div', { class: 'zb-loading' }, h('div', { class: 'zb-spinner' }), this.loadingText,
			h('button', { type: 'button', class: 'zb-btn', onclick: () => this.destroy() }, t('Cancel')))
		this.root.append(this.loading)
		// In a shadow root the style sheets of Nextcloud do not apply. Otherwise the browser compares every
		// element whose style changes with more than 10,000 rules, several times per frame while zooming.
		// (the colors of the theme are custom properties, those get through)
		this.host = h('div', { style: { display: 'contents' } })
		this.host.attachShadow({ mode: 'open' }).append(h('style', {}, css), this.root)
		setDialogParent(this.root)
		this.focusBefore = focused()
		this.coverPage()
		document.body.append(this.host)
		this.root.focus({ preventScroll: true })
		this._key = (e) => this.onKey(e)
		this._keyUp = (e) => this.onKeyUp(e)
		this._blur = () => this.setSpace(false) // the keyup goes to another window
		this._unload = (e) => { if (this.hasChanges()) { e.preventDefault(); e.returnValue = '' } }
		window.addEventListener('keydown', this._key, true)
		window.addEventListener('keyup', this._keyUp, true)
		window.addEventListener('blur', this._blur)
		window.addEventListener('beforeunload', this._unload)
		// keys that reach the text field or a dialog must not go on to the page behind
		for (const type of ['keydown', 'keyup', 'keypress']) this.root.addEventListener(type, (e) => e.stopPropagation())
	}

	/**
	 * Nothing behind the editor can be seen or reached by keyboard or screen reader while it is open.
	 * "content-visibility" keeps the state of the page and costs nothing, making the whole page inert
	 * takes the browser up to half a second on a tablet.
	 */
	coverPage() {
		const light = CSS.supports('content-visibility', 'hidden')
		const { overflow } = document.body.style
		const behind = [...document.body.children].filter((e) => !e.inert && !['SCRIPT', 'STYLE', 'TEMPLATE'].includes(e.tagName))
		const before = behind.map((e) => e.style.contentVisibility)
		for (const e of behind) { if (light) e.style.contentVisibility = 'hidden'; else e.inert = true }
		document.body.style.overflow = 'hidden'
		this.uncoverPage = () => {
			behind.forEach((e, i) => { if (light) e.style.contentVisibility = before[i]; else e.inert = false })
			document.body.style.overflow = overflow
		}
	}

	async init() {
		this.io.loaded?.() // the mobile apps show the page from now on
		if (this.isPdf) this.worker = startWorker()
		let doc = null
		let bytes = null
		try {
			this.file = await this.io.open(this.abort.signal)
			this.file.onProgress = (f) => {
				const percent = Math.round(f * 100)
				if (percent !== this.percent) this.showProgress(percent)
			}
			if (this.isPdf && await this.file.isSlow()) doc = await this.openEarly()
			if (!doc) bytes = await this.file.done
		} catch (e) {
			if (this.closed) return
			if (noPassword(e)) throw new Error(t('This PDF needs a password.'))
			const text = e.status ? '' : e instanceof TypeError ? t('No connection to the server.') : e.message
			throw new Error(t('Loading failed: {reason}', { reason: this.reason(e.status, text) }))
		}
		if (this.closed) return
		if (doc) {
			this.show(doc)
			this.finished = this.finish(doc)
			return
		}
		this.file = null // the data is taken over now
		if (!bytes.length) throw new Error(t('The file is empty.'))
		this.show(this.isPdf ? await this.openPdf(bytes) : await openImage(bytes, this.io.mime, () => this.askPicture()))
		if (this.isPdf) await this.loadPages()
		this.checkSaving()
	}

	showProgress(percent) {
		this.percent = percent
		const text = () => t('Loading {name} … {percent} %', { name: this.io.name, percent })
		if (this.loading.isConnected) this.loadingText.textContent = text()
		this.busyLoading?.(text())
		if (!this.progress) return
		this.progress.firstChild.style.width = percent + '%'
		this.progress.setAttribute('aria-valuenow', String(percent))
	}

	/** Slow connection: show the first page of a PDF before the whole file has arrived */
	async openEarly() {
		try {
			return await openPartialPdf(this.file, this.worker, (wrong) => this.askPassword(wrong))
		} catch (e) {
			if (this.closed || noPassword(e)) throw e
			console.info('[zeichenbrett] the whole file is needed to show it:', e)
			return null
		}
	}

	async openPdf(bytes) {
		try {
			return await openPdf(bytes, this.worker, (wrong) => this.askPassword(wrong))
		} catch (e) {
			if (!this.closed) console.warn('[zeichenbrett]', e)
			throw new Error(noPassword(e) ? t('This PDF needs a password.') : t('The PDF is damaged or has an unknown format.'))
		}
	}

	show(doc) {
		if (this.closed) { doc.destroy?.(); return }
		this.doc = doc
		this.source = this.isPdf ? pdfSource(doc) : imageSource(doc)
		this.loadDrawing(this.isPdf ? doc.layersJson : doc.json)
		this.buildUI()
		this.loading.remove()
		if (this.model.layers.some((l) => l.items.some((it) => it.type === 'text'))) this.useTextFont()
	}

	/** Long documents are shown before all their pages are known */
	async loadPages() {
		if (this.closed) return
		await this.doc.loadPages()
		if (!this.closed) this.viewer.pagesKnown(this.source.refresh())
	}

	/** The rest of the file arrives while the user is already working with it */
	async finish(doc) {
		this.viewer.loading = true
		this.file.patient = true // now there may be something to lose
		this.progress = h('div', { class: 'zb-progress', role: 'progressbar', 'aria-label': t('Loading …'), 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('div'))
		this.stage.before(this.progress)
		this.showProgress(this.percent || 0)
		try {
			if (!await doc.complete()) await this.reopen()
			if (this.closed) return
			this.viewer.loading = false
			this.loadPages().then(() => this.checkSaving())
		} catch (e) {
			if (this.closed) return
			console.error('[zeichenbrett]', e)
			this.loadError = t('Loading failed: {reason}', { reason: e.changed ? t('The file was changed by someone else in the meantime.') : this.reason(e.status, e.status ? '' : e.message) })
			if (!this.busy) notice(t('Please note'), this.loadError + ' ' + t('You can view what has been loaded so far, but not save. Please open the file again.'))
		} finally {
			this.progress?.remove()
			this.progress = null
		}
	}

	/**
	 * Only the complete file has shown that it contains a drawing by an older version. Open it again,
	 * and keep what has been drawn in the meantime. Until that is ready, everything stays as it is.
	 */
	async reopen() {
		// (a copy, because the document that is still shown reads from the other one)
		const doc = await this.openPdf(this.file.bytes.slice())
		while (this.tools?.action) await new Promise((resolve) => setTimeout(resolve, 100)) // not in the middle of a stroke
		if (this.closed) return
		const { scale, sx, sy } = this.viewer
		const old = this.doc
		this.commitText()
		const items = this.model.layers.flatMap((l) => l.items)
		this.closeView()
		this.file = null
		this.model = new Model()
		this.show(doc)
		for (const it of items) this.model.addItem(it)
		this.viewer.onResize() // now instead of in the next frame
		this.viewer.setScale(scale)
		this.viewer.scrollTo(sx, sy)
		old.destroy().catch(() => {})
	}

	/** Saving needs the whole file, which can still be on its way */
	async allLoaded(busy) {
		if (this.progress) {
			this.busyLoading = busy.text
			this.showProgress(this.percent)
			try {
				await new Promise((resolve, reject) => {
					busy.signal.addEventListener('abort', () => reject(new Error(ABORTED)), { once: true })
					this.finished.then(resolve, reject)
				})
			} finally {
				this.busyLoading = null
			}
			busy.text(t('Preparing file …'))
		}
		if (this.loadError) throw new Error(this.loadError)
	}

	loadDrawing(json) {
		if (!json) return
		try {
			this.model.load(json)
		} catch (e) {
			console.warn('[zeichenbrett] stored drawing', e)
			this.model = new Model()
			this.doc.damaged = true
		}
	}

	/** Tell the user right away if the work cannot be saved, not after an hour of drawing */
	async checkSaving() {
		const { doc, io } = this
		let problem = ''
		if (this.isPdf) {
			if (doc.access === 'encrypted') problem = t('This PDF is protected. You can view it, but drawings cannot be saved in it.')
			else if (doc.access === 'rewrite' && !await doc.canSave().catch(() => true)) problem = t('This PDF is damaged. You can view it, but drawings cannot be saved in it.')
		} else {
			await new Promise((resolve) => setTimeout(resolve, 300)) // show the image first
			if (this.closed) return
			if (!canExport(doc)) problem = t('This image is too large for this browser. You can view it, but drawings cannot be saved in it.')
			else if (doc.damaged) problem = t('The drawing stored in this file is damaged and can no longer be edited. You see the picture as it was saved last.')
		}
		if (!problem && !io.canWrite && !io.canCreate) problem = t('You can view this file, but you are not allowed to save changes to it or to create a copy next to it.')
		if (problem && !this.closed) await notice(t('Please note'), problem)
	}

	askPassword(wrong) {
		const input = h('input', { type: 'password', class: 'zb-input', autocomplete: 'off', 'aria-label': t('Password') })
		return modal(t('Password'), [h('p', {}, wrong ? t('Wrong password, please try again.') : t('This PDF needs a password.')), input], [
			{ label: t('Cancel'), value: null },
			{ label: t('Open'), value: true, primary: true },
		]).then((ok) => (ok && !this.closed ? input.value : null))
	}

	async askPicture() {
		if (this.closed) return 'picture'
		const r = await modal(t('Picture was changed'), [h('p', {}, t('This picture was changed in another program after it was saved in Zeichenbrett. Which one do you want to open?'))], [
			{ label: t('Old picture, drawing can be edited'), value: 'drawing' },
			{ label: t('Changed picture'), value: 'picture', primary: true },
		])
		return r || 'picture'
	}

	fail(e) {
		this.loading.replaceChildren(h('div', { class: 'zb-error', role: 'alert' },
			h('strong', {}, t('The file could not be opened.')),
			h('div', {}, String(e?.message || e)),
			h('button', { type: 'button', class: 'zb-btn zb-primary', onclick: () => this.destroy() }, t('Close'))))
		this.loading.querySelector('button').focus()
	}

	// ================================================================== UI
	buildUI() {
		const s = this.settings
		this.toolButtons = {}
		this.fingerBtn = null
		if (navigator.maxTouchPoints > 0) {
			// touch devices: switch between "finger draws" and "finger scrolls (only the pen draws)"
			this.fingerLabel = h('span', { class: 'zb-keep' })
			this.fingerBtn = iconBtn('pan', '', () => {
				s.fingerMode = this.tools.fingerDraws() ? 'scroll' : 'draw'
				storeSettings(s)
				this.updateFingerUI()
				this.toast(this.tools.fingerDraws() ? t('Your finger draws.') : t('Your finger scrolls and zooms, only the pen draws.'))
			}, { class: 'zb-penmode' })
			this.fingerBtn.append(this.fingerLabel)
		}
		const tools = h('div', { class: 'zb-group zb-tools' }, Object.keys(TOOLS).map((tool) => {
			const title = `${TOOLS[tool].label()} (${TOOLS[tool].key.toUpperCase()})`
			const b = tool === 'shape'
				? iconBtn(s.shape, title, () => { this.setTool('shape'); this.toggleShapeMenu() }, { class: 'zb-shapebtn' })
				: iconBtn(tool, title, () => this.setTool(tool))
			if (tool === 'shape') {
				b.setAttribute('aria-haspopup', 'menu')
				b.append(h('span', { class: 'zb-caret', 'aria-hidden': 'true' }))
			}
			this.toolButtons[tool] = b
			// finger mode switch sits right next to the pen
			return tool === 'pen' && this.fingerBtn ? [b, this.fingerBtn] : b
		}).flat())

		this.colorInput = h('input', { type: 'color', value: s.color, title: t('Custom color'), 'aria-label': t('Custom color'), class: 'zb-colorinput' })
		// while dragging in the color picker everything follows, but it is one undo step
		this.colorInput.addEventListener('input', () => this.setColor(this.colorInput.value, true))
		this.colorInput.addEventListener('change', () => {
			this.setColor(this.colorInput.value, true)
			this.model.endGesture()
			this.colorInput.blur() // otherwise shortcuts would go to the input
			this.textField?.refocus()
		})
		this.swatches = COLORS.map(([c, name]) => h('button', {
			type: 'button', class: 'zb-swatch', title: name(), 'aria-label': name(), style: { background: c }, 'data-color': c, onclick: () => this.setColor(c),
		}))
		const colors = h('div', { class: 'zb-group zb-colors' }, this.swatches, this.colorInput)

		this.sizeButtons = [t('Thin'), t('Medium'), t('Thick')].map((label, i) => h('button', {
			type: 'button', class: 'zb-btn zb-sizebtn', title: label, 'aria-label': label, onclick: () => this.setSize(i),
		}, h('span', { class: 'zb-dot', style: { width: 4 + i * 5 + 'px', height: 4 + i * 5 + 'px' } })))
		const sizes = h('div', { class: 'zb-group' }, this.sizeButtons)

		this.undoBtn = iconBtn('undo', t('Undo (Ctrl+Z)'), () => this.undo())
		this.redoBtn = iconBtn('redo', t('Redo (Ctrl+Y)'), () => this.redo())
		this.zoomLabel = h('button', { type: 'button', class: 'zb-btn zb-zoomlabel', title: t('Fit to width (0)'), onclick: () => this.viewer.fit('width', true) }, '100 %')

		this.dirtyDot = h('span', { class: 'zb-dirty', title: t('Unsaved changes') })
		this.nameEl = h('span', { class: 'zb-name' })
		this.pageLabel = this.isPdf && this.source.count > 1 ? h('span', { class: 'zb-pagelabel' }) : null
		this.saveBtn = iconBtn('save', t('Save (Ctrl+S)'), () => this.save(), { class: 'zb-primary zb-save', label: t('Save') })
		const copyBtn = this.io.canCreate ? iconBtn('copy', t('Save as copy (Ctrl+Shift+S)'), () => this.saveCopy(), { label: t('Copy') }) : null

		const bar = h('header', { class: 'zb-top' },
			h('div', { class: 'zb-title' }, this.dirtyDot, this.nameEl, this.pageLabel),
			tools, colors, sizes,
			h('div', { class: 'zb-group' }, this.undoBtn, this.redoBtn),
			h('div', { class: 'zb-group zb-zoomgroup' },
				iconBtn('zoomOut', t('Zoom out (-)'), () => this.viewer.zoomBy(1 / 1.25)),
				this.zoomLabel,
				iconBtn('zoomIn', t('Zoom in (+)'), () => this.viewer.zoomBy(1.25))),
			h('div', { class: 'zb-spacer' }),
			h('div', { class: 'zb-group' },
				this.saveBtn,
				copyBtn,
				iconBtn('close', t('Close (Esc)'), () => this.close())))

		this.stage = h('div', { class: 'zb-stage' })
		this.toastEl = h('div', { class: 'zb-toast', role: 'status' })
		this.bar = bar
		this.root.append(bar, this.stage, this.toastEl)
		this.showName()

		this.previews ??= previewsOf(this.io.url, this.io.version)
		this.viewer = new Viewer(this.stage, this.source, this.model, this.previews)
		this.viewer.onZoom = (sc) => {
			this.zoomLabel.textContent = Math.round(sc * 100) + ' %'
			this.textField?.position()
		}
		this.viewer.onLayout = () => this.textField?.position()
		this.viewer.scroller.addEventListener('scroll', () => { this.textField?.position(); this.updatePageLabel() }, { passive: true })
		this.tools = new Tools(this.viewer, this.model, s, {
			onTextTap: (item, at) => this.openText(item, at),
			beforeTextPointer: () => this.commitText(),
			onPointerDown: () => {
				this.model.endGesture() // a color picker that was closed without a "change" event
				if (focused() === this.colorInput) this.colorInput.blur()
			},
			onPenDetected: () => {
				storeSettings(s)
				this.updateFingerUI()
				if (s.fingerMode === 'auto' && navigator.maxTouchPoints > 0) this.toast(t('Pen detected: your finger now scrolls and zooms, only the pen draws.'), 5000)
			},
			// Samsung S Pen side button clicked while hovering: switch to the eraser and back
			onToggleEraser: () => {
				if (this.busy || topDialog()) return
				this.setTool(s.tool === 'eraser' ? this.prevTool || 'pen' : 'eraser')
				this.toast(TOOLS[s.tool].label(), 1200)
			},
		})
		this.model.onChange(() => this.updateState())
		if (Array.isArray(window.__zbStats)) Object.assign(window, { __zbModel: this.model, __zbSource: this.source, __zbViewer: this.viewer, __zbEditor: this }) // test hooks
		this.setTool(s.tool)
		this.setColor(s.color)
		this.updateFingerUI()
		this.updateState()
		this.updatePageLabel()
	}

	showName() {
		this.nameEl.textContent = this.nameEl.title = this.io.name
		this.root.setAttribute('aria-label', 'Zeichenbrett: ' + this.io.name)
	}

	undo() { this.commitText(); this.tools.finishAction(); this.model.undo() }
	redo() { this.commitText(); this.tools.finishAction(); this.model.redo() }

	// ============================================================ text fields
	/** edit an existing text field (item) or create a new one at document point `at` */
	openText(item, at) {
		this.commitText()
		this.useTextFont()
		this.textField = new TextField({
			viewer: this.viewer,
			model: this.model,
			stage: this.stage,
			item,
			at,
			color: this.settings.color,
			size: this.settings.fontSize / this.viewer.scale,
			onInput: () => this.updateState(),
			onClose: () => { this.textField = null; this.updateState() },
		})
	}

	/** close an open text field, keeping what was typed */
	commitText() {
		this.textField?.close(true)
	}

	/** devices without Helvetica or Arial (Android) get a font with the same letter widths */
	async useTextFont() {
		if (!await loadTextFont() || this.closed) return
		this.viewer?.redrawOverlay()
		this.textField?.position()
	}

	// ============================================================ shapes
	toggleShapeMenu(force) {
		const open = force ?? !this.shapeMenu
		if (!open) {
			this.shapeMenu?.remove()
			this.shapeMenu = null
			document.removeEventListener('pointerdown', this._shapeMenuOutside, true)
			return
		}
		if (this.shapeMenu) return
		const btn = this.toolButtons.shape
		this.shapeMenu = h('div', { class: 'zb-shapemenu', role: 'menu', 'aria-label': t('Shapes') },
			Object.entries(SHAPES).map(([shape, label]) => {
				const b = iconBtn(shape, label(), () => { this.setShape(shape); this.toggleShapeMenu(false); btn.focus() }, { class: shape === this.settings.shape ? 'zb-active' : '' })
				b.setAttribute('role', 'menuitemradio')
				b.setAttribute('aria-checked', String(shape === this.settings.shape))
				return b
			}),
			h('div', { class: 'zb-shapehint' }, t('Hold still at the end for a perfect square, circle or straight line.')))
		this.root.append(this.shapeMenu)
		const r = btn.getBoundingClientRect()
		this.shapeMenu.style.left = Math.max(8, Math.min(window.innerWidth - this.shapeMenu.offsetWidth - 8, r.left)) + 'px'
		this.shapeMenu.style.top = Math.max(8, Math.min(window.innerHeight - this.shapeMenu.offsetHeight - 8, r.bottom + 4)) + 'px'
		this._shapeMenuOutside = (e) => {
			if (!this.shapeMenu?.contains(targetOf(e)) && !btn.contains(targetOf(e))) this.toggleShapeMenu(false)
		}
		document.addEventListener('pointerdown', this._shapeMenuOutside, true)
		if (btn.matches(':focus-visible')) this.shapeMenu.querySelector('button.zb-active, button').focus()
	}

	/** arrow keys in the shape menu */
	shapeMenuKey(e) {
		const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 3, ArrowUp: -3 }[e.key]
		const all = [...this.shapeMenu.querySelectorAll('button')]
		if (!step) return false
		const at = all.indexOf(focused())
		all[at < 0 ? 0 : (at + step + all.length) % all.length].focus()
		return true
	}

	setShape(shape) {
		this.settings.shape = shape
		const btn = this.toolButtons.shape
		btn.querySelector('svg')?.remove()
		btn.insertAdjacentHTML('afterbegin', ICONS[shape])
		this.setTool('shape')
	}

	updateFingerUI() {
		if (!this.fingerBtn) return
		const penMode = !this.tools.fingerDraws()
		this.fingerBtn.classList.toggle('zb-active', penMode)
		this.fingerLabel.textContent = penMode ? t('Pen mode: on') : t('Pen mode: off')
		const title = penMode
			? t('Pen mode is on: only the pen draws, your finger scrolls and zooms. Tap to turn it off.')
			: t('Pen mode is off: your finger draws. Tap so that only the pen draws.')
		this.fingerBtn.title = title
		this.fingerBtn.setAttribute('aria-label', title)
		this.fingerBtn.setAttribute('aria-pressed', String(penMode))
	}

	updatePageLabel() {
		if (!this.pageLabel || !this.viewer) return // (a last scroll event can come after closing)
		const text = `${this.viewer.currentPage() + 1} / ${this.source.count}`
		if (this.pageLabel.textContent !== text) this.pageLabel.textContent = text
	}

	setTool(tool) {
		this.commitText()
		if (tool !== 'shape') this.toggleShapeMenu(false)
		if (this.settings.tool !== 'eraser') this.prevTool = this.settings.tool // what the S Pen button goes back to
		this.tools.setTool(tool)
		for (const [k, b] of Object.entries(this.toolButtons)) {
			b.classList.toggle('zb-active', k === tool)
			b.setAttribute('aria-pressed', String(k === tool))
		}
		this.updateSizeUI()
		storeSettings(this.settings)
	}

	/** @param {boolean} live  while the color picker is open: all changes are one undo step */
	setColor(c, live = false) {
		this.settings.color = c
		this.colorInput.value = c
		for (const sw of this.swatches) {
			const on = sw.dataset.color.toLowerCase() === c.toLowerCase()
			sw.classList.toggle('zb-active', on)
			sw.setAttribute('aria-pressed', String(on))
		}
		if (this.settings.tool === 'eraser') this.setTool('pen')
		this.textField?.setColor(c, !live)
		if (this.settings.tool === 'shape') this.tools.restyleSelection({ color: c }, live)
		this.updateSizeUI()
		storeSettings(this.settings)
	}

	setSize(i) {
		const { key, values } = SIZES[this.settings.tool]
		this.settings[key] = values[i]
		if (this.settings.tool === 'text') this.textField?.setSize(values[i] / this.viewer.scale)
		if (this.settings.tool === 'shape') this.tools.restyleSelection({ width: this.tools.docLen(values[i]) })
		this.updateSizeUI()
		storeSettings(this.settings)
	}

	updateSizeUI() {
		const tool = this.settings.tool
		const { key, values } = SIZES[tool]
		const cur = this.settings[key]
		let best = 0
		values.forEach((v, i) => { if (Math.abs(v - cur) < Math.abs(values[best] - cur)) best = i })
		this.sizeButtons.forEach((b, i) => {
			b.classList.toggle('zb-active', i === best)
			b.setAttribute('aria-pressed', String(i === best))
			const dot = b.firstChild
			dot.style.background = tool === 'eraser' ? 'transparent' : this.settings.color
			dot.style.opacity = tool === 'marker' ? 0.5 : 1
		})
	}

	/** work that would be lost by closing now, including a text that is still being typed */
	hasChanges() { return this.model.dirty || !!this.textField?.changed() }

	updateState() {
		this.undoBtn.disabled = !this.model.undoStack.length
		this.redoBtn.disabled = !this.model.redoStack.length
		const dirty = this.hasChanges()
		this.dirtyDot.classList.toggle('zb-on', dirty)
		this.saveBtn.classList.toggle('zb-unsaved', dirty)
	}

	toast(msg, ms = 3500) {
		this.toastEl.textContent = msg
		this.toastEl.classList.add('zb-show')
		clearTimeout(this._toastT)
		this._toastT = setTimeout(() => this.toastEl.classList.remove('zb-show'), ms)
	}

	// ============================================================ keyboard
	setSpace(down) {
		if (!this.tools || this.tools.spaceDown === down) return
		this.tools.spaceDown = down
		this.tools.updateCursor()
	}

	onKeyUp(e) {
		if (e.key !== ' ' || !this.tools?.spaceDown) return
		e.preventDefault() // Firefox would press the focused button now
		this.setSpace(false)
	}

	onKey(e) {
		const dialog = topDialog()
		if (dialog) { e.stopPropagation(); dialog.onKey(e); return }
		const target = targetOf(e)
		const typing = target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type !== 'color')
		if (typing && this.root.contains(target) && !(e.ctrlKey || e.metaKey)) return // handled by the field itself
		e.stopPropagation() // the Files app behind has its own shortcuts, e.g. for deleting files
		const mod = e.ctrlKey || e.metaKey
		const k = e.key.toLowerCase()
		if (!this.viewer || this.busy) {
			if (e.key === 'Escape') { e.preventDefault(); if (this.busy) this.busy.cancel(); else this.destroy() }
			if (mod && ['s', 'z', 'y'].includes(k)) e.preventDefault()
			return
		}
		// Ctrl+S also works while typing in a text field
		if (mod && k === 's') { e.preventDefault(); if (e.shiftKey) this.saveCopy(); else this.save(); return }
		if (typing) { // undo etc. inside the field; Ctrl+Enter is handled by the field
			if (e.key === 'Enter') { e.preventDefault(); this.commitText() }
			return
		}
		if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return }
		if (mod && k === 'y') { e.preventDefault(); this.redo(); return }
		if (mod || e.altKey) return
		if (this.shapeMenu && this.shapeMenuKey(e)) { e.preventDefault(); return }
		const button = target instanceof HTMLButtonElement && target.matches(':focus-visible')
		if (e.key === ' ') {
			if (button) return // a button reached with the Tab key
			e.preventDefault()
			this.setSpace(true)
			return
		}
		if (e.key === 'Escape') {
			e.preventDefault()
			if (this.tools.action) this.tools.abortAction()
			else if (this.shapeMenu) { this.toggleShapeMenu(false); this.toolButtons.shape.focus() } else if (this.tools.sel) { this.tools.sel = null; this.viewer.requestLive() } else this.close()
			return
		}
		if (e.key === 'Delete' || e.key === 'Backspace') { if (this.tools.deleteSelection()) e.preventDefault(); return }
		if (e.key === '+' || e.key === '=') { this.viewer.zoomBy(1.25); return }
		if (e.key === '-') { this.viewer.zoomBy(1 / 1.25); return }
		if (e.key === '0') { this.viewer.fit('width', true); return }
		if (e.key === 'PageDown' || e.key === 'PageUp') {
			e.preventDefault()
			const p = this.viewer.currentPage() + (e.key === 'PageDown' ? 1 : -1)
			this.viewer.scrollToPage(Math.max(0, Math.min(this.source.count - 1, p)))
			return
		}
		if (this.tools.action) return // finish the stroke first
		const hit = Object.entries(TOOLS).find(([, v]) => v.key === k)
		if (hit?.[0] === 'shape' && this.settings.tool === 'shape') {
			// S again: next shape
			const names = Object.keys(SHAPES)
			this.setShape(names[(names.indexOf(this.settings.shape) + 1) % names.length])
		} else if (hit) this.setTool(hit[0])
		if (k >= '1' && k <= '3') this.setSize(Number(k) - 1)
	}

	// ============================================================== saving
	/** @return {Promise<{ blob: Blob, mime: string, missing?: string }>} */
	async buildFile(format) {
		if (!this.isPdf) return exportImage(this.doc, this.model, format)
		try {
			return { ...await exportPdf(this.doc, this.model), mime: format }
		} catch (e) {
			if (/encrypted/i.test(e?.message || '')) throw new Error(t('This PDF is protected. You can view it, but drawings cannot be saved in it.'))
			console.error('[zeichenbrett]', e)
			throw new Error(t('This PDF is damaged. You can view it, but drawings cannot be saved in it.'))
		}
	}

	/** format to save in; anything that cannot be written becomes a PNG */
	format() {
		const { mime } = this.io
		if (this.isPdf) return 'application/pdf'
		return WRITABLE.includes(mime) && (mime !== 'image/webp' || canWriteWebp()) ? mime : 'image/png'
	}

	/** Save into the opened file. Resolves with true if everything is saved. */
	async save() {
		if (this.busy || this.copying || topDialog()) return false
		this.commitText()
		if (!this.model.dirty) { this.toast(t('Everything is saved already.')); return true }
		if (!this.io.canWrite) return this.saveCopy(t('You are not allowed to change this file, please save a copy.'))
		const format = this.format()
		if (format !== this.io.mime) return this.saveCopy(t('This image format cannot be changed, please save a copy.'))
		if (this.doc.animated) return this.saveCopy(t('Only the first picture of an animation can be saved, please save a copy.'))
		let copy = false
		const ok = await this.withBusy(t('Preparing file …'), async (busy) => {
			await this.allLoaded(busy)
			const { rev } = this.model // changes that are made from now on are not in the file
			const prepared = this.io.prepareSave?.(busy.signal)
			const file = await this.buildFile(format)
			const send = (force) => {
				busy.text(t('Saving … {percent} %', { percent: 0 }))
				return this.io.save(file.blob, file.mime, { force, prepared: force ? undefined : prepared, signal: busy.signal, onProgress: (f) => busy.text(t('Saving … {percent} %', { percent: Math.round(f * 100) })) })
			}
			busy.file = file
			let res = await send(false)
			if (res.status === 412) {
				const r = await modal(t('File was changed'), [h('p', {}, t('The file was changed by someone else in the meantime. If you overwrite it, those changes are lost.'))], [
					{ label: t('Cancel'), value: null },
					{ label: t('Overwrite'), value: 'force' },
					{ label: t('Save as copy'), value: 'copy', primary: true },
				])
				copy = r === 'copy'
				if (r !== 'force') throw new Error(ABORTED)
				res = await send(true)
			}
			this.check(res)
			keepPreviews(this.previews, this.io.url, this.io.version)
			this.model.markSaved(rev)
			this.toast(this.savedText(t('Saved'), file))
		})
		return copy ? this.saveCopy() : ok
	}

	savedText(text, { missing }) {
		return missing ? text + '. ' + t('These characters cannot be stored in a PDF and became "?": {characters}', { characters: missing }) : text
	}

	/**
	 * Run fn with a busy overlay that shows progress and can cancel. Errors are shown to the user.
	 * Resolves with true if fn succeeded.
	 */
	async withBusy(text, fn) {
		const abort = new AbortController()
		const label = h('div', { class: 'zb-busy-text', role: 'status' }, text)
		const cancel = h('button', { type: 'button', class: 'zb-btn', onclick: () => this.busy.cancel() }, t('Cancel'))
		const ov = h('div', { class: 'zb-busy' }, h('div', { class: 'zb-spinner' }), label, cancel)
		const busy = this.busy = { signal: abort.signal, text: (s) => { label.textContent = s }, cancel: () => abort.abort(), file: null }
		this.root.append(ov)
		const focus = focused()
		if (focus instanceof HTMLButtonElement) this.root.focus({ preventScroll: true }) // so that Enter does not press it again
		let error = null
		try {
			await fn(busy)
		} catch (e) {
			error = e
		} finally {
			ov.remove()
			this.busy = null
			if (focus?.isConnected && !this.closed) focus.focus?.({ preventScroll: true })
		}
		if (!error) return true
		if (this.closed || error.message === ABORTED) return false
		console.error('[zeichenbrett]', error)
		await this.showSaveError(error.message || String(error), busy.file)
		return false
	}

	async showSaveError(text, file) {
		// last resort for the work of an hour: the finished file can be saved on the device
		const download = file && this.io.kind === 'dav' && this.io.canCreate
		const r = await modal(t('Not saved'), [h('p', {}, text), h('p', {}, this.loadError ? t('You can view what has been loaded so far, but not save. Please open the file again.') : t('Your drawing is still here, you can try again.'))], [
			...(download ? [{ label: t('Download'), value: 'download' }] : []),
			{ label: t('OK'), value: true, primary: true },
		])
		if (r !== 'download') return
		const url = URL.createObjectURL(file.blob)
		h('a', { href: url, download: this.io.name }).click()
		setTimeout(() => URL.revokeObjectURL(url), 60000)
	}

	/** what an HTTP status means for the user */
	reason(status, message = '') {
		const direct = this.io.kind === 'direct'
		switch (status) {
		case 401: return direct ? t('Your session has expired. Please open the file again.') : t('Your session has expired. Log in again in another tab, then try again here.')
		case 403: return message || t('No permission')
		case 404: return t('The file does not exist any more.')
		case 409: return t('A file with this name already exists.')
		case 413: return t('The file is too large for the server.')
		case 423: return t('The file is locked')
		case 507: return t('Not enough storage space')
		default: return message || (status ? 'HTTP ' + status : t('Unknown error'))
		}
	}

	check({ status, message }) {
		if (status >= 200 && status < 300) return
		throw new Error(t('Saving failed: {reason}', { reason: this.reason(status, message) }))
	}

	/** Save under another name. Resolves with true if everything is saved. */
	async saveCopy(hint = '') {
		if (this.busy || this.copying || topDialog()) return false
		if (!this.io.canCreate) {
			await notice(t('Please note'), this.io.canWrite ? hint || t('No permission') : t('You can view this file, but you are not allowed to save changes to it or to create a copy next to it.'))
			return false
		}
		this.copying = true
		try {
			this.commitText()
			return await this.askAndCopy(hint)
		} finally {
			this.copying = false
		}
	}

	async askAndCopy(hint) {
		const { io } = this
		const format = this.format()
		const [base0, ext0] = splitName(io.name)
		const edited = t('edited')
		const base = base0.replace(new RegExp(' \\(' + edited.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( \\d+)?\\)$'), '')
		const ext = EXT[format].includes(ext0.toLowerCase()) ? ext0 : EXT[format][0]
		const suggestion = (i) => `${base} (${edited}${i > 1 ? ' ' + i : ''}).${ext}`

		const input = h('input', { type: 'text', class: 'zb-input', value: suggestion(1) })
		const message = h('p', { class: 'zb-field-error', role: 'alert' })
		const body = [hint && h('p', {}, hint), h('label', { class: 'zb-field' }, h('span', {}, t('File name')), input)]
		if (io.canPickFolder) {
			const folder = h('span', { class: 'zb-folder' }, io.folderLabel())
			body.push(h('div', { class: 'zb-field' }, h('span', {}, t('Folder')), h('div', { class: 'zb-inline' }, folder,
				h('button', { type: 'button', class: 'zb-btn', onclick: async () => { if (await io.pickFolder()) folder.textContent = io.folderLabel() } }, t('Change …')))))
		}
		body.push(message)
		let overwrite = false
		const valid = async () => {
			message.textContent = ''
			let name = input.value.trim().replace(/[/\\]/g, '_')
			if (!name) { message.textContent = t('Please enter a file name.'); input.focus(); return false }
			// without the right ending the file could not be opened again
			if (!EXT[format].includes(splitName(name)[1].toLowerCase())) name = `${name.replace(/\.+$/, '')}.${ext}`
			input.value = name
			try {
				overwrite = io.isSelf(name) || await io.exists(name)
			} catch (e) {
				message.textContent = e.status === 400 ? t('This file name is not allowed.') : e.status ? this.reason(e.status, e.message) : e.message
				return false
			}
			if (!overwrite) return true
			const yes = await modal(t('Overwrite file?'), [h('p', {}, t('"{name}" already exists. Overwrite it?', { name }))], [
				{ label: t('Cancel'), value: null },
				{ label: t('Overwrite'), value: true, primary: true },
			])
			return !!yes
		}
		// look for a free name in the meantime, unless the user is already typing
		const findFree = async () => {
			for (let i = 1; i < 100 && !this.closed; i++) {
				if (!await io.exists(suggestion(i))) {
					if (input.value === suggestion(1) && i > 1) { input.value = suggestion(i); select() }
					return
				}
			}
		}
		const select = () => { if (focused() === input) input.setSelectionRange(0, input.value.lastIndexOf('.')) }

		for (;;) {
			const answer = modal(t('Save as copy'), body, [
				{ label: t('Cancel'), value: null },
				{ label: t('Save'), value: true, primary: true, check: valid },
			], () => { input.focus(); select() })
			if (!message.textContent) findFree().catch(() => { /* shown when saving */ })
			if (!await answer || this.closed) return false
			const name = input.value
			let taken = false
			const ok = await this.withBusy(t('Preparing file …'), async (busy) => {
				await this.allLoaded(busy)
				const { rev } = this.model
				const file = await this.buildFile(format)
				busy.file = file
				const onProgress = (f) => busy.text(t('Saving copy … {percent} %', { percent: Math.round(f * 100) }))
				onProgress(0)
				const res = await io.writeCopy(name, file.blob, file.mime, { overwrite, signal: busy.signal, onProgress })
				taken = res.status === 409
				if (taken) throw new Error(ABORTED)
				this.check(res)
				// from now on Ctrl+S saves into the copy, the original stays untouched
				this.io = res.io
				keepPreviews(new Map(this.previews), this.io.url, this.io.version)
				this.showName()
				this.model.markSaved(rev)
				this.toast(this.savedText(t('Copy saved: {name}', { name: this.io.name }), file))
			})
			if (!taken) return ok
			message.textContent = t('A file with this name already exists.') // created just now by somebody else
		}
	}

	// ============================================================== closing
	async close() {
		if (this.busy || this.copying || topDialog()) return
		this.commitText()
		if (this.model.dirty) {
			const r = await modal(t('Unsaved changes'), [h('p', {}, t('Do you want to save your changes?'))], [
				{ label: t('Discard'), value: 'discard' },
				{ label: t('Cancel'), value: null },
				{ label: t('Save'), value: 'save', primary: true },
			])
			if (!r || this.closed) return
			if (r === 'save' && (!await this.save() || this.model.dirty)) return
		}
		this.destroy()
	}

	closeView() {
		if (this.shapeMenu) this.toggleShapeMenu(false)
		this.tools?.destroy()
		this.viewer?.destroy()
		for (const e of [this.bar, this.stage, this.toastEl]) e?.remove()
		this.tools = this.viewer = null
	}

	destroy() {
		if (this.closed) return
		this.closed = true
		this.end()
		this.abort.abort()
		window.removeEventListener('keydown', this._key, true)
		window.removeEventListener('keyup', this._keyUp, true)
		window.removeEventListener('blur', this._blur)
		window.removeEventListener('beforeunload', this._unload)
		clearTimeout(this._toastT)
		closeDialogs()
		this.closeView()
		this.doc?.image?.close?.() // image memory
		if (this.worker) stopWorker(this.worker)
		this.host.remove()
		this.uncoverPage()
		if (this.focusBefore?.isConnected) this.focusBefore.focus?.({ preventScroll: true })
		if (current === this) current = null
		this.io.closed?.()
	}
}
