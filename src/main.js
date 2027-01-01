// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Bootstrap script loaded into the Files app. Registers the file actions and
// lazy-loads the (large) editor bundle on first use.

import { registerFileAction } from '@nextcloud/files'
import { loadState } from '@nextcloud/initial-state'
import { generateFilePath } from '@nextcloud/router'
import { t } from './l10n.js'

const APP_ID = 'zeichenbrett'

const SUPPORTED_MIMES = [
	'application/pdf',
	'image/png',
	'image/jpeg',
	'image/webp',
	'image/gif',
	'image/bmp',
]

const state = (key, fallback) => {
	try { return loadState(APP_ID, key, fallback) } catch (e) { return fallback }
}
const VERSION = state('version', '')
// mime types the admin / user chose to open in Zeichenbrett on click
const DEFAULT_MIMES = state('default-mimes', [])

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'

// ?v=<app version>: otherwise browsers keep running the editor of an older version
const file = (name) => generateFilePath(APP_ID, '', 'js/') + name + '?v=' + encodeURIComponent(VERSION)

const PDF_WORKERS = ['pdf.worker.min.js', 'pdf.renderer.min.js']

let editorPromise = null
function loadEditor() {
	editorPromise ||= import(/* @vite-ignore */ file('zeichenbrett-editor.js')).catch((e) => { editorPromise = null; throw e })
	return editorPromise
}

/** Current version of the file, asked for while the editor is still being loaded (see DavIO) */
function stat(node) {
	return fetch(node.encodedSource || node.source, {
		method: 'PROPFIND',
		cache: 'no-store',
		credentials: 'same-origin',
		headers: { Depth: '0', 'Content-Type': 'application/xml', requesttoken: window.OC?.requestToken || document.head.dataset.requesttoken || '' },
		body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/></d:prop></d:propfind>',
	}).then((r) => (r.status === 207 ? r.text() : null)).catch(() => null)
}

function open(node) {
	const early = stat(node)
	// do not wait for the editor to ask for them (they go to the browser's cache)
	if (node.mime === 'application/pdf' && !editorPromise) for (const name of PDF_WORKERS) fetch(file(name)).catch(() => {})
	return loadEditor().then((mod) => mod.openEditor(node, { version: VERSION, stat: early }))
}

// The Files API changed from positional arguments (Nextcloud <= 32, @nextcloud/files v3)
// to a context object (Nextcloud >= 33, v4). Accept both.
function ctxOf(args) {
	const [a, b, c] = args
	if (Array.isArray(a)) return { nodes: a, view: b, dir: c }
	if (a && Array.isArray(a.nodes)) return { nodes: a.nodes, view: a.view, dir: a.folder?.path }
	if (a && a.source) return { nodes: [a], view: b, dir: c }
	return { nodes: [] }
}

const READ = 1
function isSupported(node) {
	if (!node || node.type === 'folder') return false
	if (!SUPPORTED_MIMES.includes(node.mime)) return false
	if (typeof node.permissions === 'number' && (node.permissions & READ) === 0) return false
	// only files of the user's own storage (not public shares, not other DAV roots)
	if (node.root && !String(node.root).startsWith('/files/')) return false
	return true
}

// views that list files which cannot be opened (yet, or any more)
const NO_FILES = ['trashbin', 'pendingshares', 'deletedshares']

function enabledFor(args, extra = () => true) {
	const { nodes, view } = ctxOf(args)
	if (view && NO_FILES.includes(view.id)) return false
	return nodes.length === 1 && isSupported(nodes[0]) && extra(nodes[0])
}

async function exec(...args) {
	const { nodes } = ctxOf(args)
	try {
		await open(nodes[0])
	} catch (e) {
		console.error('[zeichenbrett] the editor could not be loaded', e)
		window.alert(t('Zeichenbrett could not be loaded: {error}', { error: e?.message || String(e) }))
	}
	return null
}

const actions = [
	// entry in the "…" menu, always available
	{
		id: 'zeichenbrett-edit',
		displayName: () => t('Draw & annotate'),
		title: () => t('Open in Zeichenbrett'),
		iconSvgInline: () => ICON,
		enabled: (...args) => enabledFor(args),
		exec,
		order: 25,
	},
	// hidden default action: what happens when the file name is clicked.
	// The Viewer (and thereby files_pdfviewer) registers its default action without
	// an order (= 0). Files picks the FIRST enabled default action after sorting by
	// order, so a very low order makes Zeichenbrett win.
	{
		id: 'zeichenbrett-default',
		displayName: () => t('Open in Zeichenbrett'),
		iconSvgInline: () => ICON,
		enabled: (...args) => enabledFor(args, (node) => DEFAULT_MIMES.includes(node.mime)),
		exec,
		default: 'hidden',
		order: -10000,
	},
]

const ncMajor = () => parseInt((window.OC?.config?.version || '').split('.')[0], 10) || 0

for (const action of actions) {
	try {
		if (ncMajor() && ncMajor() <= 32) {
			// legacy registry used by @nextcloud/files v3
			window._nc_fileactions ??= []
			if (!window._nc_fileactions.find((a) => a.id === action.id)) window._nc_fileactions.push(action)
		} else {
			registerFileAction(action)
		}
	} catch (e) {
		console.error('[zeichenbrett] the file action could not be registered', action.id, e)
	}
}

// Files open in Zeichenbrett on click: fetch the editor into the browser's cache when there is nothing
// else to do, so that the first file opens as fast as the others.
if (DEFAULT_MIMES.length && !navigator.connection?.saveData) {
	const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1))
	const prefetch = () => setTimeout(() => idle(() => {
		if (editorPromise) return // in use already
		for (const name of ['zeichenbrett-editor.js', ...(DEFAULT_MIMES.includes('application/pdf') ? PDF_WORKERS : [])]) {
			const link = document.createElement('link')
			link.rel = 'prefetch'
			link.as = 'script'
			link.href = file(name)
			document.head.append(link)
		}
	}), 3000)
	if (document.readyState === 'complete') prefetch()
	else window.addEventListener('load', prefetch, { once: true })
}

window.OCA = window.OCA || {}
window.OCA.Zeichenbrett = { open }
