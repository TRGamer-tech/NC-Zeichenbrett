<!--
  - SPDX-FileCopyrightText: 2026 TRGamer-tech
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->
# Zeichenbrett for Nextcloud

**Fast, simple drawing on PDFs and images, right from Nextcloud Files.**

![Zeichenbrett editor](screenshots/editor.png)

The built-in PDF viewer and image editor turn every stroke into a selectable object with a rectangular hitbox: start a new line inside that box and you drag the old one around instead of drawing. There is no eraser, colors cannot always be changed, and you cannot save a copy after editing.

Zeichenbrett fixes exactly that and stays out of your way:

- **Draw anywhere.** Strokes are never selectable boxes. Where you put the pen down, it draws.
- **Pen, highlighter, eraser.** The eraser removes exactly what it touches, even just part of a line.
- **Text fields.** With the text tool, tap to add a text field, tap one to edit its text, colour or size, drag it to move it, drag its corner handle to resize it (it stays real text, so it is sharp at any size). Only the text tool can grab text fields, so drawing never moves them. In PDFs they become real, searchable text.
- **Shapes.** Rectangle, ellipse, triangle, line, arrow and double arrow. Hold still at the end of the drag and the shape snaps to a perfect square, circle, equilateral triangle or a line in 15° steps. Afterwards, move and resize it with its handles (tap a shape's outline to select it). Only the handles change a shape, so drawing a new shape never moves an old one.
- **Colors that work**, three line widths, undo and redo.
- **Save, or save as copy, at any time**, as often as you like, also after you have already saved.
- **Fast.** On a slow connection, large PDFs are shown while they are still being downloaded: the first page of a 50 MB file is there in about a second. Pages are drawn in the background, so you can write and zoom on heavy CAD plans while they get sharp. Saving only appends the drawing to a PDF instead of rewriting the file.
- **Stays editable.** The drawing is stored inside the file (PDF, PNG, JPEG, WebP), so you can reopen it and keep drawing or erasing without anything being burnt in twice. In PDFs it is also a real PDF layer (Optional Content Group) that other PDF programs can show or hide.
- **Careful with your files.** The original content of a PDF stays as it is, byte for byte, and pictures keep their date, location and camera data. A file is only replaced when the new version has arrived completely, and if somebody else has changed it in the meantime, you are asked first.
- **Can be the default viewer** for PDF, PNG and JPEG. Admins set the default, every user can override it in their personal settings. This works even with `files_pdfviewer` enabled.
- **Pen aware.** Once you use a pen (S Pen, Surface Pen, Lenovo/Wacom pens, Apple Pencil), one finger scrolls and only the pen draws, with palm rejection. The pen's side button or eraser end erases, also when pressed mid-stroke, and while hovering with the button held the eraser circle shows what will go. Samsung tablets only report the S Pen button while the pen hovers, so there a click of the side button switches between the current tool and the eraser. *Personal settings → Zeichenbrett → Pen test* shows whether your browser reports the side button at all. A toolbar switch lets the finger draw again. On phones without a pen, one finger draws and two fingers zoom and pan.
- **Translated** into German (informal and formal), French and Italian.

Supports Nextcloud 32 to 35 and current versions of Chrome, Edge, Firefox and Safari (tested with Chromium 126 to 159, Firefox 140 ESR and 162, WebKit 2.52).

## Usage

- In **Files**, open the **…** menu of a PDF or image and choose **Draw & annotate**, or just click the file if Zeichenbrett is set as default.
- **Default viewer:** *Administration settings → Zeichenbrett* sets the default for everyone. Users can change it under *Personal settings → Zeichenbrett*. Changes are applied with the *Save* button.

| Key | Action | Key | Action |
|---|---|---|---|
| P / M / S / E / T | Pen / highlighter / shapes / eraser / text | Ctrl+Z / Ctrl+Y | Undo / redo |
| 1 / 2 / 3 | Thin / medium / thick | Ctrl+S | Save |
| Shift (hold) | Straight line, perfect shape | Ctrl+Shift+S | Save as copy |
| Space or right mouse (hold) | Pan | Ctrl+wheel, + / - / 0 | Zoom |
| Page Up / Down | Previous / next page | Esc | Close |
| Ctrl+Enter (text field) | Done | Esc (text field) | Cancel |
| S (shape tool active) | Next shape | Delete / Backspace | Remove the selected shape |

## Mobile apps (Android, iOS)

The Nextcloud apps do not run the web interface's file menu, they use Nextcloud's **Direct Editing** instead. Zeichenbrett registers there, so it appears under **Edit** in the app's file menu and opens in the app's built-in web view.

- File types set to open in Zeichenbrett (admin default or personal setting) are reported as preferred, so the app picks Zeichenbrett over office editors for them. Other supported types are offered as an alternative only.
- The web view has no login session. Loading and saving use a token that is signed with the instance secret, bound to one user and one file and valid for 12 hours, or until the user's password changes. Invalid tokens are subject to Nextcloud's brute-force protection.
- "Copy" saves next to the original file (no folder selection in the app).

## Installation

### From the App Store

In Nextcloud, open **Apps → Files** or **Tools**, look for *Zeichenbrett* and choose **Download and enable**, or run `sudo -u www-data php occ app:install zeichenbrett`. Also on [apps.nextcloud.com](https://apps.nextcloud.com/apps/zeichenbrett).

### Manually

1. Download `zeichenbrett-<version>.tar.gz` from the [releases](https://github.com/TRGamer-tech/NC-Zeichenbrett/releases).
2. Extract it into the apps folder of your Nextcloud (usually `apps/`, or `custom_apps/` if your `config.php` defines one in `apps_paths`):

   ```bash
   sudo tar -xzf zeichenbrett-*.tar.gz -C /var/www/nextcloud/apps/
   sudo chown -R www-data:www-data /var/www/nextcloud/apps/zeichenbrett
   ```

3. Enable it in **Apps → Disabled apps**, or with `sudo -u www-data php occ app:enable zeichenbrett`.

## Development

```bash
npm install
node build.mjs --watch          # rebuild on change
./deploy-dev.sh /path/to/nextcloud/apps   # copy a build into a local instance
node scripts/l10n.mjs           # check translations, regenerate l10n/
./package.sh                    # build dist/zeichenbrett-<version>.tar.gz
```

### Translations

Source strings are English and live in the code (`t('…')` in JavaScript, `$l->t('…')` in PHP).
Translations are in `l10n/src/<language>.json`. `node scripts/l10n.mjs --list` prints all strings; the same script reports missing translations and generates the files Nextcloud loads.

### How it works

- `lib/`: a little PHP. Loads a ~20 KB bootstrap script into Files, stores the default-viewer settings, answers requests for parts of a file (`FileParts`), and provides the Direct Editing editor plus its token-protected endpoints (`DirectController`, `DirectSessionService`).
- `src/main.js`: registers the **…** menu action and a hidden default action. The default action uses a very low `order`, so Files picks it before the Viewer's (and thereby `files_pdfviewer`'s) default action.
- `src/editor/`: the editor, no framework. pdf.js reads and draws PDFs, both in workers.
  - **Loading** (`download.js`, `pdfdoc.js`): if the download turns out to be slow, pdf.js opens the incomplete file and gets the parts it asks for with separate requests. Interrupted downloads continue where they stopped.
  - **Saving a PDF** (`pdfupdate.js`, `pdfcontent.js`, `pdffont.js`): the drawing is appended as an incremental update. Every annotated page gets one Form XObject, bound to an Optional Content Group. A private catalog entry lists every object that was added plus the drawing as JSON. Reopening cuts the update off again. For damaged files, and for drawings by version 1.7 or older, pdf-lib is loaded and rewrites the file (`pdfsave.js`).
  - **Images** (`imagefile.js`): the drawing and the original picture are embedded (PNG chunk `zbRd`, JPEG APP15 segments, WebP chunk), so reopening is lossless.
  - **Viewer** (`viewer.js`): pages near the visible area are canvases, annotations are drawn as vectors on one overlay of which only the changed parts are redrawn.
- Files are read over WebDAV and written with Nextcloud's chunked upload: a plain `PUT` empties the file before the new content arrives. The etag prevents overwriting somebody else's changes.

## Known limitations

- Text in PDFs can contain Latin, Greek and Cyrillic letters and common symbols. Other characters (Arabic, Hebrew, Asian scripts, emoji) are saved as `?`, the editor tells you which ones.
- Protected PDFs (with a password or with restrictions) can be viewed but not saved.
- The drawing belongs to the page content. Form fields and comments of other programs lie above it and can cover it.
- Images grow when they are saved, because the original picture is stored with them. GIF, BMP and animated pictures can only be saved as a copy (PNG, first picture). Safari cannot write WebP and saves a PNG copy instead.
- Shares that must not be downloaded can be viewed, if the administrator allows that, but not saved as a copy.
- Public share links are not supported.

## License

[AGPL-3.0-or-later](LICENSE). Bundles [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT) and other packages, their licences are in `js/THIRD-PARTY-LICENSES.txt` of every release.
