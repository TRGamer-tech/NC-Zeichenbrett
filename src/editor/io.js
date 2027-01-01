// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// File access for the editor. Two implementations with the same interface:
//   DavIO    - inside the Files app (logged-in browser session, WebDAV)
//   DirectIO - page opened by the mobile apps through Nextcloud's Direct Editing
//              (no session: every request carries a token, see DirectController.php)
//
// save() / writeCopy() resolve to { status, message, ... } for every answer of the server, so the
// editor can handle conflicts (412) and "already exists" (409) in one place. They only reject when
// there is no answer at all, or when it is unclear whether the file was written.

import { generateUrl } from '@nextcloud/router'
import { t } from '../l10n.js'
import { request, safeUpload, prepareUpload, cleanEtag, davExists, davStat, parseStat, versionUrl, joinUrl, davRootOf, davParts, fetchParts, pickFolder } from './dav.js'
import { Download } from './download.js'

const PERM_UPDATE = 2

const httpError = (status) => Object.assign(new Error('HTTP ' + status), { status })

/** Shares can forbid downloading. Then there must be no copies either. (same rules as in Files) */
function mayDownload({ attributes = {} }) {
	if (String(attributes['hide-download']) === 'true') return false
	try {
		const list = attributes['share-attributes'] ? JSON.parse(attributes['share-attributes']) : []
		const a = list.find(({ scope, key }) => scope === 'permissions' && key === 'download')
		return !a || a.value === true
	} catch (e) {
		return true
	}
}

export class DavIO {
	/** @param {Promise<string|null>} [stat]  answer to a PROPFIND that was sent while the editor was loading */
	constructor(node, stat) {
		this.kind = 'dav'
		this.stat = stat
		// encodedSource: names with %, # or ? would otherwise break the request URL
		this.url = node.encodedSource || node.source
		this.name = node.basename
		this.mime = node.mime
		this.etag = null
		this.canWrite = typeof node.permissions !== 'number' || (node.permissions & PERM_UPDATE) !== 0
		this.canCreate = mayDownload(node) // another folder can be chosen
		this.canPickFolder = true
		this.folder = this.url.slice(0, this.url.lastIndexOf('/') + 1)
	}

	/** identifies the content (Nextcloud can use an etag twice within one second), null if unknown */
	get version() { return this.etag && `${this.etag} ${this.size}` }

	/** Resolves with a Download as soon as the server answers */
	async open(signal) {
		// Which version is current? Nothing on the way caches this question. The same version does not
		// have to be downloaded again, it is taken from the browser's cache.
		const early = await this.stat?.catch(() => null)
		const stat = early ? parseStat(early) : await davStat(this.url)
		if (!stat) throw httpError(404)
		const res = await fetch(versionUrl(this.url, stat), {
			cache: stat.etag ? 'force-cache' : 'no-store',
			credentials: 'same-origin',
			headers: { requesttoken: window.OC?.requestToken || document.head.dataset.requesttoken || '' },
			signal,
		})
		if (!res.ok) throw httpError(res.status)
		// (changed between the two requests: then this is the newer version)
		this.etag = cleanEtag(res.headers.get('oc-etag') || res.headers.get('etag')) || stat.etag
		const { etag } = this
		const file = new Download(res, {
			size: etag === stat.etag ? stat.size : 0,
			getParts: etag && ((ranges) => davParts(this.url, etag, ranges, signal)),
			signal,
		})
		this.size = file.size
		return file
	}

	/** Has the file really been written? Some proxies answer with a login page and status 200. */
	async written(res, url, blob) {
		if (res.etag) return res.etag
		const stat = await davStat(url)
		if (!stat || stat.size !== blob.size) throw new Error(t('The server did not confirm that the file was saved.'))
		return stat.etag
	}

	/** can be called before save(), while the file is still being built */
	prepareSave(signal) { return prepareUpload(this.url, signal) }

	async save(blob, mime, { force = false, prepared, onProgress, signal } = {}) {
		const res = await safeUpload(this.url, blob, mime, { etag: force ? null : this.etag, folder: prepared, onProgress, signal })
		if (res.status < 300) {
			this.etag = await this.written(res, this.url, blob)
			this.size = blob.size
			this.notify('files:node:updated', this.url)
		}
		return { status: res.status, message: res.message }
	}

	folderLabel() {
		return '/' + decodeURIComponent(this.folder.slice(davRootOf(this.url).length))
	}

	async pickFolder() {
		const picked = await pickFolder(davRootOf(this.url), this.folder)
		if (picked) this.folder = picked
		return !!picked
	}

	exists(name) {
		return davExists(joinUrl(this.folder, name))
	}

	isSelf(name) {
		return decodeURIComponent(joinUrl(this.folder, name)) === decodeURIComponent(this.url)
	}

	async writeCopy(name, blob, mime, { overwrite = false, onProgress, signal } = {}) {
		const url = joinUrl(this.folder, name)
		const res = await safeUpload(url, blob, mime, { create: !overwrite, onProgress, signal })
		if (res.status >= 300) return { status: res.status === 412 ? 409 : res.status, message: res.message }
		const copy = new DavIO({ source: url, basename: name, mime })
		copy.etag = await this.written(res, url, blob)
		copy.size = blob.size
		this.notify('files:node:created', url)
		return { status: res.status, io: copy }
	}

	/** refresh the list in the Files app; what is needed for that is only loaded now */
	async notify(event, url) {
		try {
			await (await import('./filesapp.js')).notifyFiles(event, url)
		} catch (e) {
			console.debug('[zeichenbrett] file list not refreshed', e)
		}
	}
}

export class DirectIO {
	/** @param {{token:string, name:string, mime:string, canWrite:boolean, canCreate:boolean}} state */
	constructor(state) {
		this.kind = 'direct'
		this.token = state.token
		this.name = state.name
		this.mime = state.mime
		this.etag = null
		this.canWrite = state.canWrite
		this.canCreate = state.canCreate !== false
		this.canPickFolder = false
		this.base = generateUrl('/apps/zeichenbrett/direct/')
	}

	/** Resolves with a Download as soon as the server answers */
	async open(signal) {
		const res = await fetch(this.base + 'file', {
			cache: 'no-store',
			credentials: 'omit',
			headers: { 'X-Zeichenbrett-Token': this.token },
			signal,
		})
		if (!res.ok) throw httpError(res.status)
		const etag = this.etag = cleanEtag(res.headers.get('etag'))
		const { token } = this
		return new Download(res, {
			size: Number(res.headers.get('x-zeichenbrett-length')) || 0,
			getParts: etag && ((ranges) => fetchParts(this.base + 'parts', { 'X-Zeichenbrett-Token': token }, { etag }, ranges, signal)),
			signal,
		})
	}

	/** Upload; the server checks the length before it touches the file. Resolves with its JSON answer. */
	async put(path, blob, headers, { onProgress, signal }) {
		const res = await request('PUT', this.base + path, {
			body: blob,
			headers: { 'X-Zeichenbrett-Token': this.token, 'X-Zeichenbrett-Length': String(blob.size), ...headers },
			onProgress,
			signal,
		})
		if (res.status >= 300) return { status: res.status }
		try {
			const data = JSON.parse(res.text)
			if (data.etag) return { status: res.status, data }
		} catch (e) { /* not our answer */ }
		throw new Error(t('The server did not confirm that the file was saved.'))
	}

	async save(blob, mime, { force = false, onProgress, signal } = {}) {
		const headers = { 'Content-Type': mime, ...(this.etag && !force ? { 'If-Match': this.etag } : {}) }
		const res = await this.put('file' + (force ? '?force=1' : ''), blob, headers, { onProgress, signal })
		if (res.data) this.etag = cleanEtag(res.data.etag)
		return { status: res.status }
	}

	folderLabel() { return '' }

	async exists(name) {
		const res = await request('GET', this.base + 'exists?name=' + encodeURIComponent(name), { headers: { 'X-Zeichenbrett-Token': this.token } })
		if (res.status >= 300) throw httpError(res.status)
		return !!JSON.parse(res.text).exists
	}

	isSelf(name) {
		return name === this.name
	}

	async writeCopy(name, blob, mime, { overwrite = false, onProgress, signal } = {}) {
		const path = 'copy?name=' + encodeURIComponent(name) + (overwrite ? '&overwrite=1' : '')
		const { status, data } = await this.put(path, blob, { 'Content-Type': mime }, { onProgress, signal })
		if (!data) return { status }
		const copy = new DirectIO({ token: data.token, name: data.name, mime: data.mime, canWrite: true, canCreate: this.canCreate })
		copy.etag = cleanEtag(data.etag)
		return { status, io: copy }
	}

	/** Tell the mobile app that the page can be shown (Android: DirectEditingMobileInterface) */
	loaded() {
		try { window.DirectEditingMobileInterface?.loaded?.() } catch (e) { /* not in the app */ }
		try { window.webkit?.messageHandlers?.DirectEditingMobileInterface?.postMessage('loaded') } catch (e) { /* not iOS */ }
	}

	closed() {
		let handled = false
		try { if (window.DirectEditingMobileInterface?.close) { window.DirectEditingMobileInterface.close(); handled = true } } catch (e) { /* ignore */ }
		try { if (window.webkit?.messageHandlers?.DirectEditingMobileInterface) { window.webkit.messageHandlers.DirectEditingMobileInterface.postMessage('close'); handled = true } } catch (e) { /* ignore */ }
		if (handled) return
		// opened in a normal browser: there is no app to return to
		const box = document.createElement('div')
		box.style.cssText = 'padding:24px;font:16px system-ui,sans-serif'
		box.textContent = t('You can close this window now.')
		document.body.append(box)
	}
}
