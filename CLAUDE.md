<!--
  - SPDX-FileCopyrightText: 2026 TRGamer-tech
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->
# Notes for Claude

Zeichenbrett: a Nextcloud app (PHP backend in `lib/`, plain JS frontend in `src/`, bundled with esbuild) for drawing on PDFs and images.

## Build and check

- `node scripts/l10n.mjs` checks that every `t('...')` / `$l->t('...')` string is translated and generates `l10n/*.js|json`. Translations live in `l10n/src/<lang>.json`; add new keys at the end instead of re-sorting the files.
  - `de` uses "du", `de_DE` uses "Sie". German texts use Swiss spelling: no Eszett (sharp s), always "ss".
- `node build.mjs` builds `js/` (not committed). `./package.sh` builds `dist/zeichenbrett-<version>.tar.gz`, which is what CI checks.
- `npm test` runs the unit tests in `test/` (PDF saving, image files, undo, eraser, downloads). Anything in the browser has to be tried in a real Nextcloud.
- `npm audit --omit=dev` before every release: pdf.js opens files from strangers. Use its "legacy" build for the main part and both workers (`pdfdoc.js`, `build.mjs`), they must have the same version.
- The editor lives in a shadow root. From outside, `event.target` and `document.activeElement` are its host: use `targetOf()` and `focused()` from `dom.js`.
- Validate `appinfo/info.xml` against Nextcloud's `resources/app-info.xsd` after changing it.

## Releasing

A version bump touches `appinfo/info.xml` (`<version>`), `package.json` and `CHANGELOG.md` (new `## x.y.z` section at the top). Commit and push to `main`, and wait for the "Check" workflow to pass.

Claude cannot create GitHub releases from a cloud session (the API answers 403), so do not try and do not work around it. Instead, always give the maintainer both links:

1. **GitHub release, prefilled:** `https://github.com/TRGamer-tech/NC-Zeichenbrett/releases/new?tag=vX.Y.Z&target=main&title=vX.Y.Z&body=<URL-encoded changelog section>`. Build it from the new `CHANGELOG.md` section, for example:
   ```bash
   body=$(awk '/^## X.Y.Z/{f=1;next} /^## /{f=0} f' CHANGELOG.md | sed '/^$/d')
   python3 -c "import sys,urllib.parse as u;print('https://github.com/TRGamer-tech/NC-Zeichenbrett/releases/new?'+u.urlencode({'tag':'vX.Y.Z','target':'main','title':'vX.Y.Z','body':sys.argv[1]}))" "$body"
   ```
   Publishing the release runs `.github/workflows/release.yml`, which attaches `zeichenbrett-X.Y.Z.tar.gz`.
2. **App Store upload:** https://apps.nextcloud.com/developer/apps/releases/new
   - Download link: `https://github.com/TRGamer-tech/NC-Zeichenbrett/releases/download/vX.Y.Z/zeichenbrett-X.Y.Z.tar.gz`
   - Signature (the maintainer runs this on their own machine; the private key never leaves it):
     ```bash
     curl -LO https://github.com/TRGamer-tech/NC-Zeichenbrett/releases/download/vX.Y.Z/zeichenbrett-X.Y.Z.tar.gz
     openssl dgst -sha512 -sign ~/.nextcloud/certificates/zeichenbrett.key zeichenbrett-X.Y.Z.tar.gz | openssl base64
     ```

After publishing, check that the asset is attached (`gh api repos/TRGamer-tech/NC-Zeichenbrett/releases/tags/vX.Y.Z`). The App Store's per-version app lists are cached and can take a while to show a new release.

## Contributions to Nextcloud repositories

Nextcloud's AI policy applies to issues, PRs and comments in `nextcloud/*` repositories: Claude only drafts them, the maintainer posts them. Drafts end with the footer `Assisted by ClaudeCode:<model id>`, and never add a `Signed-off-by` line.

## Privacy

Never commit customer files, server names or personal data. Test documents and screenshots for the repo must come from public sources.
