// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Small pictures of pages that take long to draw (CAD plans). They are shown until the page has been
// drawn again, when somebody scrolls back to it or opens the same file again. Kept in memory only, and
// only used for exactly the same version of the file.

const MAX_FILES = 10
const MAX_PAGES = 12 // per file
const MAX_SIDE = 1600

const files = new Map() // URL of the file -> { version, pages }, oldest first

/**
 * Pictures of a file: Map<page index, Blob>. They are dropped if the file has another version now.
 * Without a version (mobile apps: every file is opened in a new page) nothing is kept.
 */
export function previewsOf(url, version) {
	const known = files.get(url)
	const entry = version && known?.version === version ? known : { version, pages: new Map() }
	keepPreviews(entry.pages, url, version)
	return entry.pages
}

/** Saving a drawing makes a new version, but the pages below it stay the same */
export function keepPreviews(pages, url, version) {
	files.delete(url)
	if (version) files.set(url, { version, pages })
	for (const old of files.keys()) if (files.size > MAX_FILES) files.delete(old)
}

/** Make a picture of page i from its canvas */
export function addPreview(pages, i, canvas) {
	if (pages.has(i) || pages.size >= MAX_PAGES || !canvas.width) return
	const f = Math.min(1, MAX_SIDE / Math.max(canvas.width, canvas.height))
	const small = document.createElement('canvas')
	small.width = Math.max(1, Math.round(canvas.width * f))
	small.height = Math.max(1, Math.round(canvas.height * f))
	const ctx = small.getContext('2d', { alpha: false })
	ctx.imageSmoothingQuality = 'high'
	ctx.drawImage(canvas, 0, 0, small.width, small.height)
	small.toBlob((blob) => {
		if (blob) pages.set(i, blob)
		small.width = small.height = 0
	}, 'image/jpeg', 0.85)
}
