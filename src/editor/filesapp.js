// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
// Tells the Files app about a saved file. Loaded on demand, the WebDAV client is large.

import { emit } from '@nextcloud/event-bus'
import { getClient, resultToNode, getDefaultPropfind } from '@nextcloud/files/dav'

/** @param {string} event 'files:node:updated' | 'files:node:created' */
export async function notifyFiles(event, url) {
	const path = decodeURIComponent(new URL(url, location.href).pathname.split('/remote.php/dav')[1] || '')
	if (!path) return
	const stat = await getClient().stat(path, { details: true, data: getDefaultPropfind() })
	emit(event, resultToNode(stat.data))
}
