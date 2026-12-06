"""Manifest signers: local key, KMS (moto) and KMS DIGEST mode."""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import boto3
import pytest
from moto import mock_aws

from mpa_pipeline.signing import (
    SIGNATURE_ALGORITHM,
    KmsSigner,
    LocalKeySigner,
    Signer,
    SigningError,
    verify_signature,
)

MESSAGE = b'{"schema_version":"manifest.v1"}'


@pytest.fixture(scope="module")
def local_signer() -> LocalKeySigner:
    return LocalKeySigner.generate(bits=2048)


def test_local_signer_round_trip(local_signer: LocalKeySigner) -> None:
    signer: Signer = local_signer
    signature = signer.sign(MESSAGE)
    assert verify_signature(signer.public_key_pem(), MESSAGE, signature)
    assert not verify_signature(signer.public_key_pem(), MESSAGE + b" ", signature)
    assert signer.algorithm == SIGNATURE_ALGORITHM


def test_local_key_file_is_created_once(tmp_path: Path) -> None:
    path = tmp_path / "keys" / "evidence.pem"
    first = LocalKeySigner.load_or_create(path)
    second = LocalKeySigner.load_or_create(path)
    assert first.public_key_pem() == second.public_key_pem()
    assert path.stat().st_mode & 0o777 == 0o600
    assert first.key_id == "local:evidence.pem"


@pytest.fixture
def kms() -> Iterator[Any]:
    with mock_aws():
        yield boto3.client("kms", region_name="us-east-1")


def test_kms_signer_against_moto(kms: Any) -> None:
    key = kms.create_key(KeySpec="RSA_3072", KeyUsage="SIGN_VERIFY")["KeyMetadata"]
    kms.create_alias(AliasName="alias/evidence", TargetKeyId=key["KeyId"])
    signer = KmsSigner(kms, "alias/evidence", raw_messages=True)
    signature = signer.sign(MESSAGE)
    assert len(signature) == 384  # RSA-3072
    assert verify_signature(signer.public_key_pem(), MESSAGE, signature)
    assert key["KeyId"] in signer.key_id


def test_kms_signer_rejects_encrypt_key(kms: Any) -> None:
    key = kms.create_key(KeySpec="RSA_3072", KeyUsage="ENCRYPT_DECRYPT")["KeyMetadata"]
    with pytest.raises(SigningError):
        _ = KmsSigner(kms, key["KeyId"]).key_id


class DigestKms:
    """Behaves like real KMS for MessageType=DIGEST: signs the digest as given."""

    def __init__(self, signer: LocalKeySigner) -> None:
        self.signer = signer
        self.calls: list[dict[str, Any]] = []

    def get_public_key(self, KeyId: str) -> dict[str, Any]:  # noqa: N803
        from cryptography.hazmat.primitives import serialization

        public = serialization.load_pem_public_key(self.signer.public_key_pem())
        return {
            "KeyId": "arn:aws:kms:us-east-1:111122223333:key/abc",
            "KeyUsage": "SIGN_VERIFY",
            "SigningAlgorithms": [SIGNATURE_ALGORITHM],
            "PublicKey": public.public_bytes(
                serialization.Encoding.DER,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            ),
        }

    def sign(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(kwargs)
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding, utils

        signature = self.signer._key.sign(
            kwargs["Message"], padding.PKCS1v15(), utils.Prehashed(hashes.SHA256())
        )
        return {"Signature": signature}


def test_kms_signer_sends_digest_not_message(local_signer: LocalKeySigner) -> None:
    fake = DigestKms(local_signer)
    signer = KmsSigner(fake, "alias/evidence")  # type: ignore[arg-type]
    signature = signer.sign(MESSAGE)
    (call,) = fake.calls
    assert call["MessageType"] == "DIGEST"
    assert call["Message"] == hashlib.sha256(MESSAGE).digest()
    assert call["KeyId"] == "arn:aws:kms:us-east-1:111122223333:key/abc"
    # Same bytes as a local signature over the message: verifiers can't tell.
    assert verify_signature(signer.public_key_pem(), MESSAGE, signature)
    assert signature == local_signer.sign(MESSAGE)
