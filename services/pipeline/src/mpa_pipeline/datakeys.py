"""Data keys for SSE-C on R2 (ADR-0008 layer 3, ADR-0013).

The pipeline Worker writes originals and artifacts to R2 with a customer key
(SSE-C). Each key comes from KMS ``GenerateDataKey`` under the tenant's tier key
(``alias/<prefix>-data-team`` or ``-campus``, or a System tenant's own key) with
``tenant_id`` in the encryption context; the Worker stores the wrapped copy in
Postgres (``object_keys``) and keeps the plaintext in memory only. To read, it
sends the wrapped copy back here to be decrypted under the same context, so a
wrapped key copied to another tenant's row never opens.

    POST /keys/generate  {tenant_id, key_id}        -> {plaintext_b64, wrapped_b64, key_arn}
    POST /keys/decrypt   {tenant_id, wrapped_b64}   -> {plaintext_b64, key_arn}

KMS is reached through the Container's Roles Anywhere role (``mpa_pipeline.aws``),
locally through moto (``AWS_ENDPOINT_URL``). With ``EVIDENCE_BOOTSTRAP_LOCAL=1``
the local tier keys are created in the emulator.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any
from uuid import UUID

if TYPE_CHECKING:
    from mypy_boto3_kms.client import KMSClient

LOCAL_ALIAS_PREFIX = "alias/mpa-local-data-"
LOCAL_TIERS = ("team", "campus")


class DataKeyError(Exception):
    """A refused or failed key request (``error_code`` is machine-readable)."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(f"{error_code}: {message}")
        self.error_code = error_code
        self.message = message


def _tenant(body: Mapping[str, Any]) -> str:
    try:
        return str(UUID(str(body.get("tenant_id"))))
    except ValueError as error:
        raise DataKeyError("INVALID_INPUT", "tenant_id must be a UUID") from error


def _key_id(body: Mapping[str, Any]) -> str:
    key_id = body.get("key_id")
    # An alias or ARN of a key; the role policy limits which ones actually work.
    if not isinstance(key_id, str) or not (
        key_id.startswith("alias/") or key_id.startswith("arn:aws:kms:")
    ):
        raise DataKeyError("INVALID_INPUT", "key_id must be a KMS alias or key ARN")
    return key_id


def _b64(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


class DataKeys:
    def __init__(self, client: KMSClient) -> None:
        self._client = client

    def generate(self, body: Mapping[str, Any]) -> dict[str, Any]:
        tenant = _tenant(body)
        key_id = _key_id(body)
        try:
            response = self._client.generate_data_key(
                KeyId=key_id,
                KeySpec="AES_256",
                EncryptionContext={"tenant_id": tenant},
            )
        except Exception as error:  # botocore raises many types; report them alike
            raise DataKeyError(
                "KMS_FAILED", f"{type(error).__name__}: {error}"
            ) from error
        return {
            "plaintext_b64": _b64(response["Plaintext"]),
            "wrapped_b64": _b64(response["CiphertextBlob"]),
            "key_arn": response["KeyId"],
        }

    def decrypt(self, body: Mapping[str, Any]) -> dict[str, Any]:
        tenant = _tenant(body)
        raw = body.get("wrapped_b64")
        if not isinstance(raw, str):
            raise DataKeyError("INVALID_INPUT", "wrapped_b64 must be base64")
        try:
            wrapped = base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError) as error:
            raise DataKeyError("INVALID_INPUT", "wrapped_b64 must be base64") from error
        try:
            response = self._client.decrypt(
                CiphertextBlob=wrapped, EncryptionContext={"tenant_id": tenant}
            )
        except self._client.exceptions.InvalidCiphertextException as error:
            # Wrong tenant, or not one of our keys: the caller must not retry.
            raise DataKeyError(
                "KEY_MISMATCH", "the key does not open for this tenant"
            ) from error
        except Exception as error:
            raise DataKeyError(
                "KMS_FAILED", f"{type(error).__name__}: {error}"
            ) from error
        return {
            "plaintext_b64": _b64(response["Plaintext"]),
            "key_arn": response["KeyId"],
        }

    def handle(self, path: str, body: Mapping[str, Any]) -> dict[str, Any]:
        if path == "/keys/generate":
            return self.generate(body)
        return self.decrypt(body)


def bootstrap_local_keys(client: KMSClient) -> None:
    """Create the local tier keys in an emulator (idempotent)."""
    aliases = {a["AliasName"] for a in client.list_aliases().get("Aliases", [])}
    for tier in LOCAL_TIERS:
        alias = LOCAL_ALIAS_PREFIX + tier
        if alias not in aliases:
            key = client.create_key(
                Description=f"Local {tier} data keys (emulator only)"
            )
            client.create_alias(
                AliasName=alias, TargetKeyId=key["KeyMetadata"]["KeyId"]
            )


def data_keys_from_env(env: Mapping[str, str]) -> DataKeys | None:
    """Data keys through KMS, or None where no AWS access is configured."""
    from mpa_pipeline import aws

    local = env.get("EVIDENCE_BOOTSTRAP_LOCAL") == "1" and env.get("AWS_ENDPOINT_URL")
    if not local and aws.roles_anywhere_command(aws.with_pem_files(env)) is None:
        return None
    client = aws.session(env).client("kms")
    if local:
        bootstrap_local_keys(client)
    return DataKeys(client)
