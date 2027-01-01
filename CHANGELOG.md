<!--
  - SPDX-FileCopyrightText: 2026 TRGamer-tech
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->
# Changelog

## 1.8.0
- Security: pdf.js updated from 5.7 to 6.5. In the old version a manipulated PDF could run JavaScript (GHSA-hq66-cqwq-w95j)
- Saving can no longer destroy a file. Nextcloud empties a file before it writes the new content, so a lost connection or a full quota could leave a cut-off file behind. Now a file is only replaced when the new version has arrived completely, in the browser and in the mobile apps
- The drawing is appended to a PDF instead of rewriting the whole file. The original content stays as it is, byte for byte. Preparing a large file for saving, and opening it again, takes a fraction of a second instead of up to 20 seconds
- Large PDFs are shown while they are still being downloaded: first page of a 52 MB file after 0.7 instead of 9 seconds (at 50 Mbit/s). You can draw right away. Interrupted downloads continue where they stopped, and a file that has not changed is not downloaded again
- Pages are drawn in the background: after zooming into a heavy plan it gets sharp while you write, before it stayed blurry until you stopped. A heavy plan you have had open before appears at once
- Smooth with many annotations and on slower devices: a page with 12,000 strokes scrolls at 60 and zooms at about 40 frames per second instead of 5 (on the test computer)
- Eraser: cuts exactly what it touches, the rest of a line no longer changes its shape
- Highlighter: the text below it stays black on screen, as in the saved file
- Text fields can contain all Latin, Greek and Cyrillic letters in PDFs, and look the same on screen and in the file
- Images keep their date, location, camera data and resolution. WebP images stay editable. If another program has changed the picture in the meantime, you are asked which one to open
- PDFs with a password can be opened. If a file cannot be saved (protected, damaged, no permission), you are told when you open it, not after an hour of drawing
- Text fields and shapes can be moved to another page, and a drawing follows its page when another program inserts or removes pages
- Pen and finger: the pen always wins over a resting hand, pinching takes back what the first finger has started, and a stroke whose end gets lost no longer blocks the next one
- Loading and saving can be cancelled. When saving fails, the finished file can be downloaded
- New dialogs and a toolbar that fits on phones. Keys no longer reach the Files app behind the editor
- Mobile apps: saving creates a version and shows up in the activities with your name, also for files that somebody has shared with you
- Shares that must not be downloaded can no longer be saved as a copy
- Works in somewhat older browsers again. Nextcloud 32 is now the minimum, the app never worked on 31

## 1.7.2
- Samsung S Pen: a click of the side button while the pen hovers now switches between the current tool and the eraser, and a second click switches back. Samsung tablets do not send anything to the browser while the tip touches the screen with the button held, so erasing with the button held only ever worked in the air. That hover erasing is gone. Pens that report the button normally (Surface, Lenovo/Wacom and others) still erase while the button is held
- Pen test: on Samsung tablets it now says that a click of the side button switches to the eraser
- Shapes: the handles of a shape disappear right away when the shape is erased or undone, instead of staying until the next pointer move

## 1.7.1
- Samsung S Pen: the side button now also erases when the pen touches the screen, not only while it hovers. Samsung reports that touch as an ordinary pen contact, so a contact that follows the hover with the button held keeps erasing until the pen lifts
- Pen test: the log now reads from top to bottom, keeps the last 20 events and marks such a Samsung touch as side button

## 1.7.0
- Shapes can be moved and resized after drawing. A new shape is selected right away; with the shape tool, tap the outline of an older shape to select it
- Only the handles change a shape: the corner handles resize it (a perfect square or circle stays perfect), the round grip above it moves it, lines and arrows have a handle at each end. Any drag that does not start on a handle draws a new shape, also inside a selected one, so shapes never move by accident
- Colour and line width buttons change the selected shape, Delete / Backspace removes it, Esc deselects it
- A shape cut by the eraser becomes a normal stroke and can no longer be resized
- Samsung S Pen: the side button now erases. Samsung tablets do not report the button to the browser; instead the pen touches without a pointerdown and with pressure 0, which Zeichenbrett now recognises. The Pen test in the personal settings recognises it too. (No eraser preview while hovering on Samsung: the hover looks the same with and without the button)

## 1.6.0
- Shapes: new shape tool (S) with rectangle, ellipse, triangle, line, arrow and double arrow. Drag from corner to corner. Hold still for a moment at the end (or hold Shift) and it snaps to a perfect square, circle, equilateral triangle or a line in 15° steps. S again switches to the next shape
- Shapes are ordinary strokes: the eraser can remove parts of them, and they are saved like everything else
- Pen side button / eraser end: pressing it in the middle of a stroke now switches to erasing, and while the pen hovers with the button held, the eraser circle shows what will be erased
- Text fields: drag the round handle at the corner of a text field (text tool) to resize it freely. It stays real text, so it is sharp at every size and zoom level
- Text frames and the eraser circle now follow the page immediately when scrolling or after adding text
- Personal settings: new "Pen test" that shows whether the browser reports the pen and its side button

## 1.5.1
- App Store listing: new screenshots (editor with markup, text fields, tablet with pen mode, settings). No code changes

## 1.5.0
- Text fields: new text tool (T). Tap to add a text field, tap a text field to edit its text, colour or size, drag it to move it, "Delete" or the eraser removes it. Only the text tool can grab text fields, drawing never moves them
- Text fields are stored like drawings: editable again in Zeichenbrett, and real, searchable text in the PDF for other programs

## 1.4.1
- Saving and saving a copy show their progress ("Preparing file …", then a percentage while uploading), in the browser and in the mobile apps

## 1.4.0
- Nextcloud mobile apps (Android, iOS): Zeichenbrett is offered under "Edit" through Nextcloud's Direct Editing. File types set to open in Zeichenbrett (admin default or personal setting) are preferred over office editors, all other supported types are offered as an alternative
- The editor page in the apps works without a login session: loading and saving use short-lived signed tokens bound to one user and one file, with brute-force protection
- Fixed: opening a saved copy could fail with 404 when a cache (browser, reverse proxy or CDN) had stored the "does this name exist" answer. Existence checks now use PROPFIND and downloads use a unique URL, neither can be answered from a cache
- File names with %, # or ? are handled correctly

## 1.3.1
- Fixed: after an update, browsers kept running the previous editor version from their cache (Nextcloud caches app scripts for 6 months). Editor, PDF worker and settings icon are now loaded with the app version in the URL. This also caused the 404 when reopening a copy and the black settings icon
- Fixed: the "does this file name exist" check could be answered from the browser cache
- Heavy PDFs (many transparency effects) open about twice as fast and get sharp after zooming about three times faster, especially on tablets: light first render, GPU canvases, WebAssembly color management
- Pen mode button sits next to the pen and is labelled ("Pen mode: on/off")
- Blank pages no longer flash black in Firefox while they are being freed

## 1.3.0
- Pen and finger are told apart: once a pen is used (S Pen, Surface Pen, Lenovo/Wacom pens, Apple Pencil), one finger scrolls and only the pen draws. Toolbar switch to change it by hand
- Palm rejection while the pen draws, pen side button and eraser end erase, momentum scrolling
- Much faster zooming in heavy PDFs: only the visible part is re-rendered, outdated renders are cancelled, rendering pauses while you draw, pan or zoom
- Settings pages have a Save button
- Fixed: settings icon was black in the dark theme
- Fixed: reopening a file right after saving could show the previous version (browser cache)

## 1.2.0
- Zeichenbrett can be the default viewer for PDF, PNG and JPEG files (also with files_pdfviewer enabled)
- Admin setting for the default, personal setting to override it
- Translated: German (informal and formal), French, Italian
- Requires Nextcloud 31 or newer

## 1.1.0
- Much simpler: pen, highlighter, eraser, colors, three widths
- Faster opening (pdf-lib is only loaded when saving)

## 1.0.0
- First version
