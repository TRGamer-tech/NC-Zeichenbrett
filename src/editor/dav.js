// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Tiny WebDAV helpers + a folder picker that works on every Nextcloud version
// (no dependency on the Vue based @nextcloud/dialogs picker).

import { generateUrl } from '@nextcloud/router'
import { modal } from './dialog.js'
import { t } from '../l10n.js'

/** aborted by the user: not an error to report */
export const ABORTED = 'zeichenbrett-aborted'

export function davRootOf(url) {
	const m = /^(.*\/remote\.php\/dav\/files\/[^/]+\/)/.exec(url)
	return m ? m[1] : url.slice(0, url.lastIndexOf('/') + 1)
}

export function joinUrl(folderUrl, name) {
	return folderUrl.replace(/\/?$/, '/') + encodeURIComponent(name)
}

const requestToken = () => window.OC?.requestToken || document.head.dataset.requesttoken || ''

/** Fetch a fresh request token, e.g. after the user had to log in again in another tab */
async function renewRequestToken() {
	try {
		const res = await fetch(generateUrl('/csrftoken'), { cache: 'no-store', credentials: 'same-origin' })
		const token = res.ok && (await res.json()).token
		if (!token) return false
		if (window.OC) window.OC.requestToken = token
		document.head.dataset.requesttoken = token
		return true
	} catch (e) {
		return false
	}
}

/**
 * HTTP request with upload progress (fetch cannot report it). Resolves
 * { status, text, etag, header(name) } for every answer, rejects only without one.
 */
export function request(method, url, { body, headers = {}, onProgress, signal } = {}) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) { reject(new Error(ABORTED)); return }
		const xhr = new XMLHttpRequest()
		const abort = () => xhr.abort()
		const done = (fn, arg) => { signal?.removeEventListener('abort', abort); fn(arg) }
		xhr.open(method, url)
		for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
		if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total) }
		xhr.onload = () => done(resolve, {
			status: xhr.status,
			text: xhr.responseText,
			etag: cleanEtag(xhr.getResponseHeader('oc-etag') || xhr.getResponseHeader('etag')),
			header: (name) => xhr.getResponseHeader(name),
		})
		xhr.onerror = () => done(reject, new Error(t('No connection to the server.')))
		xhr.onabort = () => done(reject, new Error(ABORTED))
		signal?.addEventListener('abort', abort)
		xhr.send(body ?? null)
	})
}

/** Request with the login session; renews the request token once when the server refuses it */
export async function davRequest(method, url, options = {}) {
	const send = () => request(method, url, { ...options, headers: { ...options.headers, requesttoken: requestToken() } })
	const res = await send()
	if (res.status !== 401 || !await renewRequestToken()) return res
	return send()
}

/**
 * Several parts of one version of a file with one request, see FileParts.php
 * @param {[number, number][]} ranges  [begin, end), not overlapping
 */
export async function fetchParts(url, headers, body, ranges, signal) {
	const res = await fetch(url, {
		method: 'POST',
		cache: 'no-store',
		credentials: headers.requesttoken ? 'same-origin' : 'omit',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify({ ...body, ranges: ranges.map(([b, e]) => `${b}-${e - 1}`).join() }),
		signal,
	})
	const data = res.ok && res.headers.get('x-zeichenbrett-parts') ? new Uint8Array(await res.arrayBuffer()) : null
	if (data && data.length === ranges.reduce((n, [b, e]) => n + e - b, 0)) return data
	const error = Object.assign(new Error('HTTP ' + res.status), { status: res.status })
	error.changed = res.status === 412 && (await res.text()).includes('"changed"')
	// not worth another try: everything but a lock, too many requests and trouble on the way
	error.final = res.ok || res.status === 501 || (res.status < 500 && ![408, 423, 425, 429].includes(res.status))
	throw error
}

/** fetchParts() for a file of the logged-in user */
export async function davParts(fileUrl, etag, ranges, signal) {
	const path = decodeURIComponent(fileUrl.slice(davRootOf(fileUrl).length))
	const send = () => fetchParts(generateUrl('/apps/zeichenbrett/parts'), { requesttoken: requestToken() }, { path, etag }, ranges, signal)
	try {
		return await send()
	} catch (e) {
		// the request token is outdated
		if (e.status !== 412 || e.changed || !await renewRequestToken()) throw e
		return send()
	}
}

/** Proxies change etags: W/"abc" and "abc-gzip" mean the same version as "abc" */
export function cleanEtag(etag) {
	const m = /^\s*(?:W\/)?"?(.*?)(?:-gzip|;gzip|-br)?"?\s*$/.exec(etag || '')
	return m && m[1] ? `"${m[1]}"` : null
}

/** The reason Nextcloud gives for an error, in the user's language */
export function serverMessage(text) {
	const m = /<s:message>([^<]+)<\/s:message>/.exec(text || '')
	return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&') : ''
}

export const STAT_BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/></d:prop></d:propfind>'

/** { etag, size } from the answer to a PROPFIND with STAT_BODY */
export function parseStat(xml) {
	const doc = new DOMParser().parseFromString(xml, 'application/xml')
	const prop = (name) => doc.getElementsByTagNameNS('DAV:', name)[0]?.textContent || null
	return { etag: cleanEtag(prop('getetag')), size: Number(prop('getcontentlength')) || 0 }
}

/**
 * Existence / etag lookup with PROPFIND. Deliberately not HEAD or GET: Nextcloud sends no
 * Cache-Control for WebDAV files, so browsers, reverse proxies and CDNs (which cache
 * .pdf/.png/.jpg URLs and even 404 answers) could answer from a cache. PROPFIND is
 * never cached. Returns null if the file does not exist.
 */
export async function davStat(url) {
	const res = await davRequest('PROPFIND', url, {
		headers: { Depth: '0', 'Content-Type': 'application/xml' },
		body: STAT_BODY,
	})
	if (res.status === 404) return null
	if (res.status !== 207) throw Object.assign(new Error(serverMessage(res.text) || 'HTTP ' + res.status), { status: res.status })
	return parseStat(res.text)
}

export async function davExists(url) {
	return (await davStat(url)) !== null
}

/**
 * URL for downloading one version of a file. Caches on the way (browser, proxies, CDNs) can keep the
 * answer, but never give out an older version of the file for it. The size belongs to it because
 * Nextcloud can use the same etag again when a file is written twice within one second.
 */
export function versionUrl(url, { etag, size }) {
	const version = etag ? etag.replace(/[^\w-]/g, '') + '-' + size.toString(36) : Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
	return url + (url.includes('?') ? '&' : '?') + 'zb=' + version
}

const CHUNK = 10 * 1024 * 1024 // object storages want at least 5 MB per part
const PLAIN_MAX = 50 * 1024 * 1024 // larger uploads in one piece often hit a proxy's limit

/**
 * Create the temporary folder for a chunked upload to `url`. Resolves with its URL, null if the
 * server cannot do that, or the answer (507) if there is no space left.
 */
async function uploadFolder(url, signal) {
	const m = /^(.*\/remote\.php\/dav)\/files\/([^/]+)\//.exec(url)
	if (!m) return null
	const dir = `${m[1]}/uploads/${m[2]}/zeichenbrett-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
	const made = await davRequest('MKCOL', dir, { headers: { Destination: new URL(url, location.href).href }, signal })
	return made.status === 201 ? dir : made.status === 507 ? result(made) : null
}

/** Do that while the file is still being prepared, for the `folder` option of safeUpload() */
export const prepareUpload = (url, signal) => {
	const folder = uploadFolder(url, signal)
	folder.catch(() => { /* reported by safeUpload() */ })
	return folder
}

/**
 * Upload a file so that nothing can happen to an existing one before everything has arrived.
 *
 * A plain PUT onto an existing file is not safe: Nextcloud empties the file and then copies the
 * incoming data into it, so when the connection breaks off, only the first part is left. With the
 * chunked upload the data goes to a temporary folder first, and the final MOVE replaces the file in
 * one step. New files can be sent directly, Nextcloud receives those into a temporary file itself.
 *
 * @param {string} url
 * @param {Blob} blob
 * @param {string} mime
 * @param {{ create?: boolean, etag?: string|null, folder?: Promise, onProgress?: Function, signal?: AbortSignal }} o
 *   create = the file must not exist yet; etag = only if the file still has this version;
 *   folder = result of prepareUpload()
 * @return {Promise<{ status: number, etag: string|null, message: string }>}
 *   412 = the file exists already (create) or was changed (etag)
 */
export async function safeUpload(url, blob, mime, { create = false, etag = null, folder, onProgress, signal } = {}) {
	const plain = async () => result(await davRequest('PUT', url, {
		body: blob,
		headers: { 'Content-Type': mime, ...(create ? { 'If-None-Match': '*' } : etag ? { 'If-Match': etag } : {}) },
		onProgress,
		signal,
	}))
	if (create && blob.size <= PLAIN_MAX) return plain()

	const dir = await (folder || uploadFolder(url, signal))
	if (!dir) return plain() // no chunked upload here (unusual server setup)
	if (dir.status) return dir
	const target = new URL(url, location.href).href
	const headers = { Destination: target, 'OC-Total-Length': String(blob.size) }
	let finished = false
	try {
		const count = Math.max(1, Math.ceil(blob.size / CHUNK))
		for (let i = 0; i < count; i++) {
			const part = blob.slice(i * CHUNK, (i + 1) * CHUNK, 'application/octet-stream')
			const res = await davRequest('PUT', `${dir}/${String(i + 1).padStart(5, '0')}`, {
				body: part,
				headers: { ...headers, 'Content-Type': 'application/octet-stream' },
				onProgress: (f) => onProgress?.((i * CHUNK + f * part.size) / blob.size),
				signal,
			})
			if (res.status >= 300) return result(res)
		}
		if (signal?.aborted) throw new Error(ABORTED)
		// from here on it cannot be cancelled: the server is putting the file in place
		finished = true
		const res = await davRequest('MOVE', dir + '/.file', {
			headers: { ...headers, ...(create ? { Overwrite: 'F' } : etag ? { If: `<${target}> ([${etag}])` } : {}) },
		})
		if ([502, 504, 524].includes(res.status)) {
			// a proxy did not want to wait for a large file, the server is still working on it
			for (let i = 0; i < 12; i++) {
				await new Promise((resolve) => setTimeout(resolve, 5000))
				const now = await davStat(url).catch(() => null)
				if (now && now.size === blob.size && now.etag !== etag) return { status: 204, etag: now.etag, message: '' }
			}
		}
		finished = res.status < 300 || res.status >= 500
		return result(res)
	} finally {
		if (!finished) davRequest('DELETE', dir).catch(() => {}) // tidy up, nobody waits for it
	}
}

const result = (res) => ({ status: res.status, etag: res.etag, message: serverMessage(res.text) })

async function listFolders(url) {
	const res = await davRequest('PROPFIND', url, {
		body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
		headers: { Depth: '1', 'Content-Type': 'application/xml' },
	})
	if (res.status !== 207) throw new Error('HTTP ' + res.status)
	const doc = new DOMParser().parseFromString(res.text, 'application/xml')
	const out = []
	const self = new URL(url, location.href).pathname.replace(/\/?$/, '/')
	for (const r of doc.getElementsByTagNameNS('DAV:', 'response')) {
		const href = r.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent || ''
		const isDir = r.getElementsByTagNameNS('DAV:', 'collection').length > 0
		const path = new URL(href, location.href).pathname.replace(/\/?$/, '/')
		if (!isDir || decodeURIComponent(path) === decodeURIComponent(self)) continue
		const name = decodeURIComponent(path.slice(0, -1).split('/').pop())
		if (name.startsWith('.')) continue
		out.push({ name, url: new URL(path, location.href).href })
	}
	return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
}

/** Resolves with the chosen folder URL (ending with "/") or null */
export async function pickFolder(rootUrl, startUrl) {
	let cur = startUrl
	let run = 0
	const el = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text })
	const pathEl = el('div', 'zb-pickpath')
	const list = el('ul', 'zb-picklist')
	const hint = (text) => el('li', 'zb-hint', text)
	const item = (label, url) => {
		const li = el('li', '')
		const b = el('button', 'zb-pickitem', label)
		b.type = 'button'
		b.onclick = () => { cur = url; render(true) }
		li.append(b)
		return li
	}
	const render = async (focus) => {
		const mine = ++run // clicking faster than the server answers: only the last folder counts
		pathEl.textContent = '/' + decodeURIComponent(cur.slice(rootUrl.length))
		list.replaceChildren(hint(t('Loading …')))
		const rows = []
		if (cur.length > rootUrl.length) rows.push(item('⬑ ' + t('Parent folder'), cur.slice(0, cur.slice(0, -1).lastIndexOf('/') + 1)))
		try {
			const folders = await listFolders(cur)
			rows.push(...folders.map((f) => item('📁 ' + f.name, f.url)))
			if (!folders.length) rows.push(hint(t('No subfolders')))
		} catch (e) {
			rows.push(hint(t('Could not load the folder')))
		}
		if (mine !== run) return
		list.replaceChildren(...rows)
		if (focus) list.querySelector('button')?.focus()
	}
	render()
	const r = await modal(t('Choose folder'), [pathEl, list], [
		{ label: t('Cancel'), value: null },
		{ label: t('Choose this folder'), value: 'ok', primary: true },
	])
	return r ? cur : null
}
