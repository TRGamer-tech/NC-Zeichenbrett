<?php

declare(strict_types=1);

// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\Zeichenbrett\Controller;

use OCA\Zeichenbrett\AppInfo\Application;
use OCA\Zeichenbrett\Service\FileParts;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

/** What the editor in the Files app needs in addition to WebDAV */
class FileController extends Controller {
	use FileErrors;

	public function __construct(
		IRequest $request,
		private IRootFolder $rootFolder,
		private FileParts $parts,
		private LoggerInterface $logger,
		private ?string $userId,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	/**
	 * Parts of a file, see FileParts
	 *
	 * @param string $path relative to the files of the logged-in user
	 */
	#[NoAdminRequired]
	public function parts(string $path, string $etag, string $ranges): Response {
		return $this->guarded(function () use ($path, $etag, $ranges): Response {
			$file = $this->rootFolder->getUserFolder((string)$this->userId)->get($path);
			return $file instanceof File
				? $this->parts->read($file, $etag, $ranges)
				: new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
		}, $this->logger);
	}
}
