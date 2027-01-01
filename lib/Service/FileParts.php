<?php

declare(strict_types=1);

// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\Zeichenbrett\Service;

use OCP\AppFramework\Http;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\StreamResponse;
use OCP\Files\File;
use OCP\Files\Storage\ISharedStorage;
use OCP\Share\IShare;

/**
 * Reading files for the editor.
 *
 * Large files are shown before they have been downloaded completely. For that the editor needs a few
 * small parts from all over the file (the table of contents of a PDF, the first page) as early as
 * possible. WebDAV can only answer with one part per request, here all of them come at once.
 */
class FileParts {
	private const MAX_PARTS = 1000;
	private const MAX_BYTES = 16 * 1024 * 1024;

	/** Shares can forbid downloading. Whether the file can then still be viewed is up to the administrator. */
	public function mayRead(File $file): bool {
		return $file->isReadable() && (self::share($file)?->canSeeContent() ?? true);
	}

	/** Saving a copy of a file that must not be downloaded is not allowed either (as with WebDAV) */
	public function mayCopy(File $file): bool {
		return $file->isReadable() && self::share($file)?->getAttributes()?->getAttribute('permissions', 'download') !== false;
	}

	private static function share(File $file): ?IShare {
		$storage = $file->getStorage();
		if (!$storage->instanceOfStorage(ISharedStorage::class)) {
			return null;
		}
		/** @var ISharedStorage $storage */
		return $storage->getShare();
	}

	/**
	 * @param string $etag the version of the file the parts have to come from
	 * @param string $ranges position of the first and the last byte of each part: "0-99,200-299"
	 * @return Response all parts one after another
	 */
	public function read(File $file, string $etag, string $ranges): Response {
		if (!$this->mayRead($file)) {
			return new JSONResponse([], Http::STATUS_FORBIDDEN);
		}
		if (self::etag($etag) !== self::etag($file->getEtag())) {
			return new JSONResponse(['error' => 'changed'], Http::STATUS_PRECONDITION_FAILED);
		}
		$parts = self::parse($ranges, (int)$file->getSize());
		if ($parts === []) {
			return new JSONResponse(['error' => 'invalid ranges'], Http::STATUS_BAD_REQUEST);
		}
		$in = $file->fopen('rb');
		$out = fopen('php://temp', 'w+b');
		if (!is_resource($in) || $out === false) {
			return new JSONResponse(['error' => 'failed'], Http::STATUS_INTERNAL_SERVER_ERROR);
		}
		$total = 0;
		foreach ($parts as [$first, $length]) {
			if (fseek($in, $first) !== 0 || stream_copy_to_stream($in, $out, $length) !== $length) {
				// e.g. an external storage that can only be read from beginning to end
				fclose($in);
				fclose($out);
				return new JSONResponse(['error' => 'not possible'], Http::STATUS_NOT_IMPLEMENTED);
			}
			$total += $length;
		}
		fclose($in);
		rewind($out);
		$response = new StreamResponse($out);
		$response->addHeader('Content-Type', 'application/octet-stream');
		$response->addHeader('Content-Length', (string)$total);
		$response->addHeader('X-Content-Type-Options', 'nosniff');
		$response->addHeader('X-Zeichenbrett-Parts', (string)count($parts));
		$response->cacheFor(0);
		return $response;
	}

	/** @return list<array{int, int}> position and length of each part, empty if the request is invalid */
	private static function parse(string $ranges, int $size): array {
		$list = explode(',', $ranges, self::MAX_PARTS + 1);
		$parts = [];
		$total = 0;
		foreach ($list as $range) {
			if (!preg_match('/^(\d{1,15})-(\d{1,15})$/', $range, $m) || (int)$m[2] < (int)$m[1] || (int)$m[2] >= $size) {
				return [];
			}
			$length = (int)$m[2] - (int)$m[1] + 1;
			$total += $length;
			$parts[] = [(int)$m[1], $length];
		}
		return $total <= self::MAX_BYTES && count($parts) <= self::MAX_PARTS ? $parts : [];
	}

	/** Proxies change etags: W/"abc" and "abc-gzip" mean the same version as "abc" */
	public static function etag(string $etag): string {
		return (string)preg_replace('/^(?:W\/)?"?(.*?)(?:-gzip|;gzip|-br)?"?$/', '$1', trim($etag));
	}
}
