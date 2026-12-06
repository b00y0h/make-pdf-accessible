"""Signing the evidence manifest (ADR-0004).

Every signer produces an RSASSA-PKCS1-v1_5 SHA-256 signature of a message (the
manifest bytes), so a pack signed locally and a pack signed by KMS verify the
same way:

    openssl dgst -sha256 -verify public-key.pem -signature manifest.sig manifest.json

``KmsSigner`` is what runs in staging and prod (an asymmetric ``SIGN_VERIFY``
RSA key, ``kms:Sign`` with ``MessageType=DIGEST`` over ``sha256(message)``, so
the manifest itself never goes to KMS and its size is unlimited). Locally it
runs against a moto server at no cost; moto ignores ``MessageType=DIGEST`` and
hashes whatever it is sent, so with ``raw_messages=True`` the signer sends the
message itself instead. Both produce the same signature. ``LocalKeySigner``
holds an RSA key in process, for unit tests and for running without any AWS
emulator.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import TYPE_CHECKING, Final, Protocol, runtime_checkable

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa, utils

if TYPE_CHECKING:
    from mypy_boto3_kms.client import KMSClient

SIGNATURE_ALGORITHM: Final = "RSASSA_PKCS1_V1_5_SHA_256"


class SigningError(Exception):
    """The signer could not produce or check a signature."""


@runtime_checkable
class Signer(Protocol):
    """Signs ``sha256(message)`` with an RSA key (PKCS#1 v1.5)."""

    @property
    def key_id(self) -> str:
        """The key's identifier, recorded in the manifest (a KMS key ARN in AWS)."""
        ...

    @property
    def algorithm(self) -> str: ...

    def sign(self, message: bytes) -> bytes:
        """Return the raw signature of ``message``."""
        ...

    def public_key_pem(self) -> bytes:
        """The public key, PEM (SubjectPublicKeyInfo), for verifiers."""
        ...


def verify_signature(public_key_pem: bytes, message: bytes, signature: bytes) -> bool:
    """True when ``signature`` is a valid PKCS#1 v1.5 SHA-256 signature of ``message``."""
    digest = hashlib.sha256(message).digest()
    key = serialization.load_pem_public_key(public_key_pem)
    if not isinstance(key, rsa.RSAPublicKey):
        raise SigningError("public key is not an RSA key")
    try:
        key.verify(
            signature, digest, padding.PKCS1v15(), utils.Prehashed(hashes.SHA256())
        )
    except Exception:  # cryptography raises InvalidSignature; treat any failure alike
        return False
    return True


class LocalKeySigner:
    """An RSA key held in process. Never used in staging or prod."""

    def __init__(self, private_key: rsa.RSAPrivateKey, key_id: str) -> None:
        self._key = private_key
        self._key_id = key_id

    @classmethod
    def generate(
        cls, key_id: str = "local:generated", bits: int = 3072
    ) -> LocalKeySigner:
        return cls(
            rsa.generate_private_key(public_exponent=65537, key_size=bits), key_id
        )

    @classmethod
    def from_pem_file(cls, path: Path, key_id: str | None = None) -> LocalKeySigner:
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        if not isinstance(key, rsa.RSAPrivateKey):
            raise SigningError(f"{path} does not hold an RSA private key")
        return cls(key, key_id or f"local:{path.name}")

    @classmethod
    def load_or_create(cls, path: Path) -> LocalKeySigner:
        """Load the key at ``path``, writing a new 3072-bit key there first if absent."""
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
            path.write_bytes(
                key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                )
            )
            path.chmod(0o600)
        return cls.from_pem_file(path)

    @property
    def key_id(self) -> str:
        return self._key_id

    @property
    def algorithm(self) -> str:
        return SIGNATURE_ALGORITHM

    def sign(self, message: bytes) -> bytes:
        digest = hashlib.sha256(message).digest()
        return self._key.sign(
            digest, padding.PKCS1v15(), utils.Prehashed(hashes.SHA256())
        )

    def public_key_pem(self) -> bytes:
        return self._key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )


class KmsSigner:
    """An asymmetric KMS key (RSA_3072, SIGN_VERIFY). The private key never leaves KMS."""

    def __init__(
        self, client: KMSClient, key_id: str, *, raw_messages: bool = False
    ) -> None:
        self._client = client
        self._raw_messages = raw_messages
        self._requested_key_id = key_id
        self._key_arn: str | None = None
        self._public_pem: bytes | None = None

    def _describe(self) -> None:
        response = self._client.get_public_key(KeyId=self._requested_key_id)
        if response.get("KeyUsage") != "SIGN_VERIFY":
            raise SigningError("KMS key is not a SIGN_VERIFY key")
        if SIGNATURE_ALGORITHM not in response.get("SigningAlgorithms", []):
            raise SigningError(f"KMS key does not support {SIGNATURE_ALGORITHM}")
        der = response["PublicKey"]
        public = serialization.load_der_public_key(der)
        self._public_pem = public.public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        self._key_arn = response.get("KeyId", self._requested_key_id)

    @property
    def key_id(self) -> str:
        if self._key_arn is None:
            self._describe()
        assert self._key_arn is not None
        return self._key_arn

    @property
    def algorithm(self) -> str:
        return SIGNATURE_ALGORITHM

    def sign(self, message: bytes) -> bytes:
        if self._raw_messages:
            response = self._client.sign(
                KeyId=self.key_id,
                Message=message,
                MessageType="RAW",
                SigningAlgorithm=SIGNATURE_ALGORITHM,
            )
        else:
            response = self._client.sign(
                KeyId=self.key_id,
                Message=hashlib.sha256(message).digest(),
                MessageType="DIGEST",
                SigningAlgorithm=SIGNATURE_ALGORITHM,
            )
        return response["Signature"]

    def public_key_pem(self) -> bytes:
        if self._public_pem is None:
            self._describe()
        assert self._public_pem is not None
        return self._public_pem
