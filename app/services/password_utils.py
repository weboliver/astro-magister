"""
Centralized password utilities for Astronex.

Single source of truth for password hashing: Argon2id via ``pwdlib`` produces every
new hash; ``LegacyBcryptHasher`` and ``LegacyPbkdf2Sha256Hasher`` are verify-only
adapters for old hashes still stored in ``users.password_hash``.
"""

import base64
import binascii
import hashlib
import hmac
import re

from pwdlib import PasswordHash
from pwdlib.hashers.argon2 import Argon2Hasher
from pwdlib.hashers.bcrypt import BcryptHasher

ARGON2_TIME_COST = 3
ARGON2_MEMORY_COST = 65536  # KiB -> 64 MiB
ARGON2_PARALLELISM = 4
BCRYPT_MAX_PASSWORD_BYTES = 72
# DoS guard: a bcrypt cost factor of 16 already takes about 3.5 s per verify
# (measured 2026-12-20, A-64.2-24); higher values only come from damaged or
# manipulated rows, are reported as damaged and are never handed to bcrypt.
BCRYPT_MAX_COST = 16
# Legitimate legacy hash default is 29 000 rounds; cap absurd values before
# hashlib.pbkdf2_hmac (avoids C-type overflow and unbounded worker pinning).
PBKDF2_MAX_ROUNDS = 10_000_000
# Argon2id parameter bounds enforced before any libargon2 call (DoS guard).
# libargon2 requires at least 8 KiB per lane (memory >= 8 * parallelism); absurd
# values from correlated/corrupted rows must never reach libargon2.
ARGON2_MIN_MEMORY_KIB = 8
ARGON2_MAX_MEMORY_KIB = 262144  # 256 MiB
ARGON2_MAX_TIME_COST = 10
ARGON2_MAX_PARALLELISM = 16
ARGON2_SUPPORTED_VERSIONS = frozenset({16, 19})

_PBKDF2_SHA256_SCHEME = "pbkdf2-sha256"
_PBKDF2_SHA256_DIGEST_BYTES = 32
_BCRYPT_CANONICAL_LAST_SALT_CHARS = frozenset(".Oeu")
# A 31-character bcrypt digest encodes 23 bytes (184 bits) in 186 bits; the
# two surplus bits must be zero or bcrypt can never verify the hash
# (measured with bcrypt 5.1.0).
_BCRYPT_CANONICAL_LAST_DIGEST_CHARS = frozenset(".CGKOSWaeimquy26")
# The only allowed spellings of the bcrypt cost field (04..16, ASCII only,
# enumerated; no regex and no int() on hash text).
_BCRYPT_COST_TEXTS = frozenset(f"{cost:02d}" for cost in range(4, BCRYPT_MAX_COST + 1))
_BCRYPT_HASH_RE = re.compile(
    r"^\$(?P<prefix>2[abxy])\$(?P<rounds>[0-9]{2})\$"
    r"(?P<salt>[./A-Za-z0-9]{22})(?P<digest>[./A-Za-z0-9]{31})$"
)
_ARGON2_HASH_RE = re.compile(
    r"^\$argon2(?:id|i|d)\$"
    r"v=(?P<version>0|[1-9][0-9]*)\$"
    r"m=(?P<memory>0|[1-9][0-9]*),t=(?P<time>0|[1-9][0-9]*),p=(?P<parallelism>0|[1-9][0-9]*)\$"
    r"(?P<salt>[A-Za-z0-9+/]+)\$(?P<digest>[A-Za-z0-9+/]+)$"
)


def _password_bytes(password: str | bytes) -> bytes:
    return password.encode("utf-8") if isinstance(password, str) else password


class LegacyPbkdf2Sha256Hasher:
    """Verify-only adapter for the legacy ``$pbkdf2-sha256$<rounds>$<salt>$<hash>`` format."""

    @classmethod
    def identify(cls, hash: str | bytes) -> bool:
        if not isinstance(hash, (str, bytes)):
            return False
        try:
            text = hash.decode("ascii") if isinstance(hash, bytes) else hash
        except UnicodeDecodeError:
            return False
        parts = text.split("$")
        if len(parts) != 5 or parts[0] != "" or parts[1] != _PBKDF2_SHA256_SCHEME:
            return False
        _, _, rounds, salt, digest = parts
        return (
            bool(rounds)
            and rounds.isascii()
            and rounds.isdigit()
            and bool(salt)
            and bool(digest)
        )

    def hash(self, password: str | bytes, *, salt: bytes | None = None) -> str:
        raise NotImplementedError("Legacy PBKDF2 hashes are verify-only")

    @staticmethod
    def _ab64_decode(value: str) -> bytes:
        # Legacy ab64 encodes '+' as '.' and omits '=' padding.
        translated = value.replace(".", "+")
        if len(translated) % 4 == 1:
            raise ValueError("invalid ab64 length")
        translated += "=" * (-len(translated) % 4)
        return base64.b64decode(translated, validate=True)

    def verify(self, password: str | bytes, hash: str | bytes) -> bool:
        try:
            text = hash.decode("ascii") if isinstance(hash, bytes) else hash
            if not isinstance(text, str):
                return False
            parts = text.split("$")
            if len(parts) != 5 or parts[0] != "" or parts[1] != _PBKDF2_SHA256_SCHEME:
                return False
            _, _, rounds_text, salt_b64, digest_b64 = parts
            rounds = int(rounds_text)
            if rounds <= 0 or rounds > PBKDF2_MAX_ROUNDS:
                return False
            salt = self._ab64_decode(salt_b64)
            expected = self._ab64_decode(digest_b64)
            secret = _password_bytes(password)
            actual = hashlib.pbkdf2_hmac(
                "sha256", secret, salt, rounds, dklen=_PBKDF2_SHA256_DIGEST_BYTES
            )
            return hmac.compare_digest(actual, expected)
        except (ValueError, TypeError, UnicodeError, binascii.Error, OverflowError):
            return False

    def check_needs_rehash(self, hash: str | bytes) -> bool:
        return True


class LegacyBcryptHasher(BcryptHasher):
    """Verify-only bcrypt adapter: ``$2a$``/``$2b$``/``$2y$`` hashes, never hashes."""

    def __init__(self) -> None:
        super().__init__()

    def hash(self, password: str | bytes, *, salt: bytes | None = None) -> str:
        raise NotImplementedError("Legacy bcrypt hashes are verify-only")

    def verify(self, password: str | bytes, hash: str | bytes) -> bool:
        try:
            # Cost guard: never hand a cost factor outside 04-16 to bcrypt.
            # Non-canonical spellings bcrypt would compute with the same cost
            # never verify (measured 2026-12-20, A-64.2-24), so reject them too.
            if isinstance(hash, bytes):
                hash_text = hash.decode("ascii")
            elif isinstance(hash, str):
                hash_text = hash
            else:
                hash_text = None
            if hash_text is not None:
                parts = hash_text.split("$")
                if len(parts) != 4 or parts[0] != "" or parts[2] not in _BCRYPT_COST_TEXTS:
                    return False
            truncated = _password_bytes(password)[:BCRYPT_MAX_PASSWORD_BYTES]
            return super().verify(truncated, hash)
        except (ValueError, UnicodeError):
            return False

    def check_needs_rehash(self, hash: str | bytes) -> bool:
        return True


def _pbkdf2_sha256_is_parseable(text: str) -> bool:
    parts = text.split("$")
    if len(parts) != 5 or parts[0] != "" or parts[1] != _PBKDF2_SHA256_SCHEME:
        return False
    _, _, rounds_text, salt_b64, digest_b64 = parts
    if not rounds_text or not rounds_text.isascii() or not rounds_text.isdigit():
        return False
    if not salt_b64 or not digest_b64:
        return False
    try:
        rounds = int(rounds_text)
        if rounds <= 0 or rounds > PBKDF2_MAX_ROUNDS:
            return False
        LegacyPbkdf2Sha256Hasher._ab64_decode(salt_b64)
        digest = LegacyPbkdf2Sha256Hasher._ab64_decode(digest_b64)
    except (ValueError, TypeError, UnicodeError, binascii.Error, OverflowError):
        return False
    return len(digest) == _PBKDF2_SHA256_DIGEST_BYTES


def _argon2_b64_decode(value: str) -> bytes:
    if len(value) % 4 == 1:
        raise ValueError("invalid base64 length")
    decoded = base64.b64decode(value + "=" * (-len(value) % 4), validate=True)
    if base64.b64encode(decoded).decode("ascii").rstrip("=") != value:
        raise ValueError("non-canonical base64")
    return decoded


def _argon2_hash_is_parseable(text: str) -> bool:
    match = _ARGON2_HASH_RE.fullmatch(text)
    if match is None:
        return False
    try:
        memory = int(match.group("memory"))
        time_cost = int(match.group("time"))
        parallelism = int(match.group("parallelism"))
        if int(match.group("version")) not in ARGON2_SUPPORTED_VERSIONS:
            return False
        if not ARGON2_MIN_MEMORY_KIB <= memory <= ARGON2_MAX_MEMORY_KIB:
            return False
        if memory < 8 * parallelism:
            return False
        if not 1 <= time_cost <= ARGON2_MAX_TIME_COST:
            return False
        if not 1 <= parallelism <= ARGON2_MAX_PARALLELISM:
            return False
        salt = _argon2_b64_decode(match.group("salt"))
        digest = _argon2_b64_decode(match.group("digest"))
    except (ValueError, TypeError, UnicodeError, binascii.Error):
        return False
    return len(salt) >= 8 and len(digest) >= 4


def _bcrypt_hash_is_well_formed(text: str) -> bool:
    match = _BCRYPT_HASH_RE.fullmatch(text)
    if match is None:
        return False
    return (
        match.group("rounds") in _BCRYPT_COST_TEXTS
        and match.group("salt")[-1] in _BCRYPT_CANONICAL_LAST_SALT_CHARS
        and match.group("digest")[-1] in _BCRYPT_CANONICAL_LAST_DIGEST_CHARS
    )


def is_damaged_password_hash(serialized_hash: str | bytes) -> bool:
    """Return True when a recognized hash is not strictly well formed.

    Inverted rule: a recognized hash counts as damaged unless it is in its
    strictest well-formed spelling. Argon2 requires ASCII, version 16 or 19,
    decimal parameters without leading zeros within the existing bounds and
    canonical unpadded Base64. bcrypt requires ASCII, a cost factor
    04..BCRYPT_MAX_COST and canonical salt/digest endings. For PBKDF2 the
    tolerant ab64 spellings count as well formed because they verify.
    Structure-only check: no password verification and no expensive bcrypt or
    Argon2 computation. Unknown formats return False; callers use this to pick
    the damaged-hash warning path.
    """
    if not isinstance(serialized_hash, (str, bytes)):
        return False
    try:
        text = serialized_hash.decode("ascii") if isinstance(serialized_hash, bytes) else serialized_hash
    except UnicodeDecodeError:
        return False

    if LegacyBcryptHasher.identify(text):
        return not _bcrypt_hash_is_well_formed(text)

    if LegacyPbkdf2Sha256Hasher.identify(text):
        return not _pbkdf2_sha256_is_parseable(text)

    if Argon2Hasher.identify(text):
        return not _argon2_hash_is_parseable(text)

    return False


class BoundedArgon2Hasher(Argon2Hasher):
    """Argon2Hasher that bounds parameters before delegating to libargon2.

    ``verify`` validates the encoded hash with :func:`_argon2_hash_is_parseable`
    (ASCII only, mandatory version in ``{16, 19}``, decimal parameters without
    leading zeros, memory 8..262144 KiB with ``m >= 8 * p``, time cost 1..10,
    parallelism 1..16, canonical unpadded Base64) and returns ``False`` for
    malformed, non-ASCII or absurdly expensive hashes without calling libargon2,
    preventing worker hangs/OOM or Unicode encoding errors from corrupted
    ``users.password_hash`` values. ``identify``, ``hash`` and
    ``check_needs_rehash`` are inherited unchanged.
    """

    def verify(self, password: str | bytes, hash: str | bytes) -> bool:
        if isinstance(hash, bytes):
            try:
                text = hash.decode("ascii")
            except UnicodeDecodeError:
                return False
        elif isinstance(hash, str):
            text = hash
        else:
            return False
        if not _argon2_hash_is_parseable(text):
            return False
        return super().verify(password, hash)


PASSWORD_HASH = PasswordHash((
    BoundedArgon2Hasher(
        time_cost=ARGON2_TIME_COST,
        memory_cost=ARGON2_MEMORY_COST,
        parallelism=ARGON2_PARALLELISM,
    ),
    LegacyBcryptHasher(),
    LegacyPbkdf2Sha256Hasher(),
))
