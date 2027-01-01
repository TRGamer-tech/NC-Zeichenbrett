<?php

declare(strict_types=1);

// SPDX-FileCopyrightText: 2026 TRGamer-tech
// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\Zeichenbrett\Service;

use OCP\AppFramework\Utility\ITimeFactory;
use OCP\IUserManager;
use OCP\Security\ICrypto;

/**
 * Credentials for the editor page opened through Nextcloud's Direct Editing (mobile
 * apps). The one-time Direct Editing token only authorizes rendering the page; loading
 * and saving afterwards use these tokens.
 *
 * Format: base64url(json payload) "." base64url(HMAC-SHA512 with the instance secret).
 * Stateless and bound to one user, one file id and the path it was opened from. A token also
 * allows saving a copy next to that file. It is valid for a limited time (a token for a copy
 * does not extend it) and only until the user's password changes.
 */
class DirectSessionService {
	public const TTL = 12 * 3600;

	public function __construct(
		private ICrypto $crypto,
		private ITimeFactory $time,
		private IUserManager $userManager,
	) {
	}

	/**
	 * @param string $path path of the file relative to the user's files
	 * @param int|null $expires keep the end of an existing session instead of starting a new one
	 */
	public function create(string $userId, int $fileId, string $path, ?int $expires = null): string {
		$payload = self::b64(json_encode([
			'v' => 2,
			'u' => $userId,
			'f' => $fileId,
			'p' => $path,
			'e' => $expires ?? $this->time->getTime() + self::TTL,
		], JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE));
		return $payload . '.' . $this->sign($payload, $userId);
	}

	/**
	 * @return array{user: string, file: int, path: string, expires: int}
	 * @throws InvalidTokenException the token was not issued by this server, or it has been revoked
	 * @throws ExpiredTokenException the token is genuine, but too old
	 */
	public function verify(string $token): array {
		$parts = explode('.', $token);
		if (count($parts) !== 2 || $parts[0] === '' || $parts[1] === '') {
			throw new InvalidTokenException();
		}
		$data = json_decode((string)base64_decode(strtr($parts[0], '-_', '+/'), true), true);
		if (!is_array($data) || !is_string($data['u'] ?? null) || !is_int($data['f'] ?? null) || !is_int($data['e'] ?? null)) {
			throw new InvalidTokenException();
		}
		// Version 1 tokens were issued before 1.8.0. They end by themselves after 12 hours, until then
		// an editor that was open during the update must still be able to save.
		$expected = ($data['v'] ?? null) === 1
			? self::b64($this->crypto->calculateHMAC('zeichenbrett-direct:' . $parts[0]))
			: $this->sign($parts[0], $data['u']);
		if (!hash_equals($expected, $parts[1])) {
			throw new InvalidTokenException();
		}
		if ($data['e'] < $this->time->getTime()) {
			throw new ExpiredTokenException();
		}
		return ['user' => $data['u'], 'file' => $data['f'], 'path' => (string)($data['p'] ?? ''), 'expires' => $data['e']];
	}

	private function sign(string $payload, string $userId): string {
		// changes with the user's password (null for users from LDAP, SSO, ...)
		$password = hash('sha256', (string)$this->userManager->get($userId)?->getPasswordHash());
		return self::b64($this->crypto->calculateHMAC('zeichenbrett-direct:' . $password . ':' . $payload));
	}

	private static function b64(string $raw): string {
		return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
	}
}
