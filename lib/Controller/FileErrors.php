<?php

declare(strict_types=1);

// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\Zeichenbrett\Controller;

use OCP\AppFramework\Http;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\Files\EntityTooLargeException;
use OCP\Files\ForbiddenException;
use OCP\Files\NotEnoughSpaceException;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\Lock\LockedException;
use Psr\Log\LoggerInterface;

/** Translates everything that can go wrong with a file into a status code the editor understands */
trait FileErrors {
	/** @param callable(): Response $action */
	private function guarded(callable $action, LoggerInterface $logger): Response {
		try {
			return $action();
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
			$logger->error('Zeichenbrett could not access a file', ['exception' => $e]);
			return new JSONResponse(['error' => 'failed'], Http::STATUS_INTERNAL_SERVER_ERROR);
		}
	}
}
