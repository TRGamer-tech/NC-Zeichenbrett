<?php

declare(strict_types=1);

// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\Zeichenbrett\Controller;

use OCA\Zeichenbrett\AppInfo\Application;
use OCA\Zeichenbrett\Service\DirectSessionService;
use OCA\Zeichenbrett\Service\ExpiredTokenException;
use OCA\Zeichenbrett\Service\InvalidTokenException;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\BruteForceProtection;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\StreamResponse;
use OCP\Files\EntityTooLargeException;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\ForbiddenException;
use OCP\Files\IFilenameValidator;
use OCP\Files\IRootFolder;
use OCP\Files\NotEnoughSpaceException;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\Files\Storage\ISharedStorage;
use OCP\IRequest;
use OCP\ITempManager;
use OCP\IUserManager;
use OCP\IUserSession;
use OCP\Lock\LockedException;
use Psr\Log\LoggerInterface;

/**
 * File access for the editor page opened by the mobile apps (Direct Editing).
 * There is no login session in that web view: every request carries a token from
 * DirectSessionService in the X-Zeichenbrett-Token header, bound to one user and file.
 */
class DirectController extends Controller {
	private const ACTION = 'zeichenbrett-direct';

	public function __construct(
		IRequest $request,
		private DirectSessionService $sessions,
		private IRootFolder $rootFolder,
		private IUserManager $userManager,
		private IUserSession $userSession,
		private IFilenameValidator $filenameValidator,
		private ITempManager $tempManager,
		private LoggerInterface $logger,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[BruteForceProtection(action: self::ACTION)]
	public function getFile(): Response {
		return $this->withFile(function (File $file): Response {
			if (!$file->isReadable() || !$this->mayDownload($file)) {
				return new JSONResponse([], Http::STATUS_FORBIDDEN);
			}
			$stream = $file->fopen('rb');
			if (!is_resource($stream)) {
				return new JSONResponse(['error' => 'failed'], Http::STATUS_INTERNAL_SERVER_ERROR);
			}
			$response = new StreamResponse($stream);
			$response->addHeader('Content-Type', $file->getMimetype());
			$response->addHeader('Content-Length', (string)$file->getSize());
			$response->addHeader('ETag', '"' . $file->getEtag() . '"');
			$response->addHeader('X-Content-Type-Options', 'nosniff');
			$response->cacheFor(0);
			return $response;
		});
	}

	/**
	 * Overwrite the file. The client sends the etag it loaded (If-Match); a mismatch
	 * means somebody else changed the file in the meantime (412), unless force=1.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[BruteForceProtection(action: self::ACTION)]
	public function putFile(bool $force = false): Response {
		return $this->withFile(function (File $file) use ($force): Response {
			if (!$file->isUpdateable()) {
				return new JSONResponse([], Http::STATUS_FORBIDDEN);
			}
			$ifMatch = self::etag($this->request->getHeader('If-Match'));
			if (!$force && $ifMatch !== '' && $ifMatch !== self::etag($file->getEtag())) {
				return new JSONResponse(['etag' => $file->getEtag()], Http::STATUS_PRECONDITION_FAILED);
			}
			return $this->state($this->write($file));
		});
	}

	/** Does a file with this name exist next to the opened file? */
	#[PublicPage]
	#[NoCSRFRequired]
	#[BruteForceProtection(action: self::ACTION)]
	public function exists(string $name): Response {
		return $this->withFile(function (File $file) use ($name): Response {
			if (!$this->filenameValidator->isFilenameValid($name)) {
				return new JSONResponse(['error' => 'invalid name'], Http::STATUS_BAD_REQUEST);
			}
			return new JSONResponse(['exists' => $file->getParent()->nodeExists($name)]);
		});
	}

	/**
	 * Save as a copy next to the opened file. Answers with a token for the copy, so the
	 * editor can continue working in it.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[BruteForceProtection(action: self::ACTION)]
	public function copy(string $name, bool $overwrite = false): Response {
		return $this->withFile(function (File $file, array $session) use ($name, $overwrite): Response {
			if (!$this->filenameValidator->isFilenameValid($name)) {
				return new JSONResponse(['error' => 'invalid name'], Http::STATUS_BAD_REQUEST);
			}
			$parent = $file->getParent();
			if ($parent->nodeExists($name)) {
				$target = $parent->get($name);
				if (!$overwrite) {
					return new JSONResponse(['error' => 'exists'], Http::STATUS_CONFLICT);
				}
				if (!$target instanceof File || !$target->isUpdateable()) {
					return new JSONResponse([], Http::STATUS_FORBIDDEN);
				}
				return $this->state($this->write($target), $session);
			}
			if (!$parent->isCreatable()) {
				return new JSONResponse([], Http::STATUS_FORBIDDEN);
			}
			return $this->state($this->write($parent, $name), $session);
		});
	}

	/**
	 * Run an action with the file of the session, translating everything that can go wrong
	 * into a status code the editor understands.
	 *
	 * @param callable(File, array{user: string, file: int, path: string, expires: int}): Response $action
	 */
	private function withFile(callable $action): Response {
		try {
			$session = $this->sessions->verify($this->request->getHeader('X-Zeichenbrett-Token'));
		} catch (ExpiredTokenException) {
			return new JSONResponse(['error' => 'expired'], Http::STATUS_UNAUTHORIZED);
		} catch (InvalidTokenException) {
			$response = new JSONResponse([], Http::STATUS_UNAUTHORIZED);
			$response->throttle(['action' => self::ACTION]);
			return $response;
		}
		$user = $this->userManager->get($session['user']);
		if ($user === null || !$user->isEnabled()) {
			return new JSONResponse([], Http::STATUS_UNAUTHORIZED);
		}
		// versions, activities and log entries need to know who this is (for this request only)
		$this->userSession->setVolatileActiveUser($user);
		try {
			$file = $this->find($session);
			if ($file === null) {
				return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
			}
			return $action($file, $session);
		} catch (LockedException) {
			return new JSONResponse(['error' => 'locked'], Http::STATUS_LOCKED);
		} catch (NotEnoughSpaceException) {
			return new JSONResponse(['error' => 'no space'], Http::STATUS_INSUFFICIENT_STORAGE);
		} catch (EntityTooLargeException) {
			return new JSONResponse(['error' => 'too large'], Http::STATUS_REQUEST_ENTITY_TOO_LARGE);
		} catch (NotPermittedException|ForbiddenException) {
			return new JSONResponse([], Http::STATUS_FORBIDDEN);
		} catch (NotFoundException) {
			return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
		} catch (\InvalidArgumentException $e) {
			return new JSONResponse(['error' => $e->getMessage()], Http::STATUS_BAD_REQUEST);
		} catch (\Throwable $e) {
			$this->logger->error('Zeichenbrett could not access a file', ['exception' => $e]);
			return new JSONResponse(['error' => 'failed'], Http::STATUS_INTERNAL_SERVER_ERROR);
		}
	}

	/**
	 * The same file can be visible in several places with different permissions (shared directly
	 * and through a folder): prefer the one the user opened, follow the file id if it was moved.
	 *
	 * @param array{user: string, file: int, path: string, expires: int} $session
	 */
	private function find(array $session): ?File {
		$folder = $this->rootFolder->getUserFolder($session['user']);
		try {
			$file = $session['path'] !== '' ? $folder->get($session['path']) : null;
			if ($file instanceof File && $file->getId() === $session['file']) {
				return $file;
			}
		} catch (NotFoundException|NotPermittedException) {
			// moved or renamed
		}
		$file = $folder->getFirstNodeById($session['file']);
		return $file instanceof File ? $file : null;
	}

	/** Shares can forbid downloading ("view only"), which includes handing the file to an editor */
	private function mayDownload(File $file): bool {
		$storage = $file->getStorage();
		if (!$storage->instanceOfStorage(ISharedStorage::class)) {
			return true;
		}
		/** @var ISharedStorage $storage */
		return $storage->getShare()->canSeeContent();
	}

	/**
	 * Write the request body to a file, or to a new file in a folder.
	 *
	 * Nextcloud empties an existing file before it copies the new content into it. An upload that
	 * breaks off or does not fit into the quota would therefore destroy the file, so everything is
	 * received and checked before the file is touched.
	 */
	private function write(File|Folder $target, ?string $newName = null): File {
		$body = $this->request->put;
		if (!is_resource($body)) {
			$body = fopen('php://input', 'rb');
		}
		$path = $this->tempManager->getTemporaryFile('.zeichenbrett');
		$temp = $path !== false ? fopen($path, 'w+b') : false;
		if ($temp === false || $body === false) {
			throw new \RuntimeException('no temporary file');
		}
		$size = stream_copy_to_stream($body, $temp);
		fclose($body);
		if ($size === false || $size === 0) {
			throw new \InvalidArgumentException('empty body');
		}
		foreach (['Content-Length', 'X-Zeichenbrett-Length'] as $header) {
			$expected = $this->request->getHeader($header);
			if ($expected !== '' && (int)$expected !== $size) {
				throw new \InvalidArgumentException('incomplete upload');
			}
		}
		$free = $target instanceof Folder ? $target->getFreeSpace() : $target->getStorage()->free_space($target->getInternalPath());
		if (is_numeric($free) && $free >= 0 && $size > $free) {
			throw new NotEnoughSpaceException();
		}
		rewind($temp);
		if ($target instanceof Folder) {
			$file = $target->newFile((string)$newName, $temp);
		} else {
			$target->putContent($temp);
			$file = $target;
		}
		if ((int)$file->getSize() !== $size) {
			throw new \RuntimeException('only ' . $file->getSize() . ' of ' . $size . ' bytes were written');
		}
		return $file;
	}

	/**
	 * New state of a file after saving, with a token for it if it is a copy
	 *
	 * @param array{user: string, file: int, path: string, expires: int}|null $session
	 */
	private function state(File $file, ?array $session = null): JSONResponse {
		$result = ['etag' => $file->getEtag(), 'name' => $file->getName(), 'mime' => $file->getMimetype()];
		if ($session !== null) {
			$path = (string)$this->rootFolder->getUserFolder($session['user'])->getRelativePath($file->getPath());
			$result['token'] = $this->sessions->create($session['user'], $file->getId(), $path, $session['expires']);
		}
		return new JSONResponse($result);
	}

	/** Proxies change etags: W/"abc" and "abc-gzip" mean the same version as "abc" */
	private static function etag(string $etag): string {
		return (string)preg_replace('/^(?:W\/)?"?(.*?)(?:-gzip|;gzip|-br)?"?$/', '$1', trim($etag));
	}
}
