// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Model } from '../src/editor/model.js'

const stroke = (id) => ({ id, type: 'stroke', page: 0, tool: 'pen', paths: [[0, 0, 10, 10]], color: '#ff0000', width: 2, opacity: 1, cap: 'round' })
const ids = (m) => m.layers.flatMap((l) => l.items.map((i) => i.id)).join()

test('undo and redo', () => {
	const m = new Model()
	m.addItem(stroke('a')); m.addItem(stroke('b'))
	m.undo(); assert.equal(ids(m), 'a')
	m.undo(); assert.equal(ids(m), '')
	m.redo(); m.redo(); assert.equal(ids(m), 'a,b')
	m.undo(); m.addItem(stroke('c')); assert.equal(ids(m), 'a,c')
	assert.equal(m.redoStack.length, 0)
})

test('unsaved changes: also those made while the file is being uploaded', () => {
	const m = new Model()
	assert.ok(!m.dirty)
	m.addItem(stroke('a')); assert.ok(m.dirty)
	const { rev } = m
	m.addItem(stroke('b')); m.markSaved(rev) // "b" was drawn during the upload
	assert.ok(m.dirty)
	m.undo(); assert.ok(!m.dirty, 'back at the saved state')
	m.undo(); assert.ok(m.dirty)
})

test('a gesture is one undo step, and none at all if nothing has changed or it is aborted', () => {
	const m = new Model()
	m.addItem(stroke('a')); m.addItem(stroke('b')); m.undo()
	m.beginGesture(); m.endGesture()
	assert.equal(m.undoStack.length, 1); assert.equal(m.redoStack.length, 1)
	m.beginGesture(); m.gestureSetItems(m.active, []); m.abortGesture()
	assert.equal(ids(m), 'a'); assert.equal(m.redoStack.length, 1, 'redo is still possible')
	m.beginGesture(); m.gestureSetItems(m.active, [stroke('c')]); m.gestureSetItems(m.active, [stroke('d')]); m.endGesture()
	m.undo(); assert.equal(ids(m), 'a')
})

test('stored drawings are not trusted', () => {
	const m = new Model()
	m.load({ layers: [null, { id: 5, opacity: 7, items: [stroke('ok'), null, { type: 'stroke', page: -1 }, { ...stroke('x'), paths: [[0, 'a']] }, { ...stroke('color'), color: 'url(x)' }, { type: 'text', page: 0, text: 'x' }] }, { visible: false, items: 'none' }] })
	assert.equal(ids(m), 'ok,color')
	assert.equal(m.layers[0].items[1].color, '#000000')
	assert.equal(m.layers[0].opacity, 1)
	assert.ok(m.active.visible && m.active.opacity === 1, 'new strokes go to a visible layer on top')
	assert.ok(!m.dirty)
})

test('saved and loaded', () => {
	const a = new Model(); a.addItem(stroke('a'))
	const b = new Model(); b.load(JSON.parse(JSON.stringify(a.toJSON())))
	assert.deepEqual(b.layers[0].items, a.layers[0].items)
})
