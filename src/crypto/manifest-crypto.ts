/**
 * Keys derived from the LiveSync E2EE passphrase, and the encrypted manifest
 * container: [version 1][salt 16][iv 12][AES-256-GCM ciphertext]. The device
 * id is bound to the ciphertext as additional authenticated data, so a
 * manifest copied under another device's key name does not decrypt.
 */
import { concat, randomBytes, toArrayBuffer, utf8 } from "../bytes";

const FORMAT_VERSION = 1;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
/** OWASP's 2023 figure for PBKDF2-HMAC-SHA256; a few derivations per check. */
const PBKDF2_ITERATIONS = 600_000;
/** Fixed salt so every device derives the same file-hash key. */
const HASH_KEY_SALT = "t7-livesync-integrity/hmac/v1";

async function passphraseKey(passphrase: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		toArrayBuffer(utf8(passphrase)),
		"PBKDF2",
		false,
		["deriveBits", "deriveKey"],
	);
}

function pbkdf2(salt: Uint8Array): Pbkdf2Params {
	return {
		name: "PBKDF2",
		salt: toArrayBuffer(salt),
		iterations: PBKDF2_ITERATIONS,
		hash: "SHA-256",
	};
}

/** The last derived hash key, so PBKDF2 runs once per passphrase rather than
 * once per run. Memory only; the same passphrase already sits in LiveSync. */
let lastHashKey: { passphrase: string; key: Promise<CryptoKey> } | null = null;

/** The HMAC key used for file hashes; identical on every device. The same
 * passphrase returns the same key object (callers rely on that identity to
 * tell whether cached hashes still apply). */
export function deriveHashKey(passphrase: string): Promise<CryptoKey> {
	if (lastHashKey?.passphrase !== passphrase) {
		const key = deriveHashKeyUncached(passphrase);
		lastHashKey = { passphrase, key };
		key.catch(() => {
			if (lastHashKey?.key === key) {
				lastHashKey = null;
			}
		});
	}
	return lastHashKey.key;
}

async function deriveHashKeyUncached(passphrase: string): Promise<CryptoKey> {
	const base = await passphraseKey(passphrase);
	return crypto.subtle.deriveKey(
		pbkdf2(utf8(HASH_KEY_SALT)),
		base,
		{ name: "HMAC", hash: "SHA-256", length: 256 },
		false,
		["sign"],
	);
}

export async function hashFile(
	key: CryptoKey,
	content: ArrayBuffer,
): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, content),
	);
	let out = "";
	for (const b of digest) {
		out += b.toString(16).padStart(2, "0");
	}
	return out;
}

async function aesKey(
	passphrase: string,
	salt: Uint8Array,
): Promise<CryptoKey> {
	const base = await passphraseKey(passphrase);
	return crypto.subtle.deriveKey(
		pbkdf2(salt),
		base,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

/** Encrypt with the context string (the device id) as authenticated data. */
export async function encryptBytes(
	passphrase: string,
	plaintext: Uint8Array,
	context: string,
): Promise<Uint8Array> {
	const salt = randomBytes(SALT_LENGTH);
	const iv = randomBytes(IV_LENGTH);
	const key = await aesKey(passphrase, salt);
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: "AES-GCM",
				iv: toArrayBuffer(iv),
				additionalData: toArrayBuffer(utf8(context)),
			},
			key,
			toArrayBuffer(plaintext),
		),
	);
	return concat(new Uint8Array([FORMAT_VERSION]), salt, iv, ciphertext);
}

export class ManifestFormatError extends Error {}

export async function decryptBytes(
	passphrase: string,
	container: Uint8Array,
	context: string,
): Promise<Uint8Array> {
	const headerLength = 1 + SALT_LENGTH + IV_LENGTH;
	if (container.length <= headerLength) {
		throw new ManifestFormatError("manifest is too short");
	}
	if (container[0] !== FORMAT_VERSION) {
		throw new ManifestFormatError(
			`unknown manifest container version ${container[0]}`,
		);
	}
	const salt = container.subarray(1, 1 + SALT_LENGTH);
	const iv = container.subarray(1 + SALT_LENGTH, headerLength);
	const key = await aesKey(passphrase, salt);
	try {
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: "AES-GCM",
					iv: toArrayBuffer(iv),
					additionalData: toArrayBuffer(utf8(context)),
				},
				key,
				toArrayBuffer(container.subarray(headerLength)),
			),
		);
	} catch {
		throw new ManifestFormatError(
			"cannot decrypt the manifest (different passphrase, wrong device key, or damaged file)",
		);
	}
}
