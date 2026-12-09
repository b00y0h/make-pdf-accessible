"""SSE-C data keys: generated under a tier key, opened only for their own tenant."""

from __future__ import annotations

import base64
from collections.abc import Iterator
from typing import Any

import boto3
import pytest
from moto import mock_aws

from mpa_pipeline.datakeys import (
    LOCAL_ALIAS_PREFIX,
    DataKeyError,
    DataKeys,
    data_keys_from_env,
)
from mpa_pipeline.tasks.server import PipelineApp, RequestError, _client_error

TENANT = "11111111-2222-4333-8444-555555555555"
OTHER = "99999999-2222-4333-8444-555555555555"


@pytest.fixture
def keys(monkeypatch: pytest.MonkeyPatch) -> Iterator[DataKeys]:
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(name, "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        built = data_keys_from_env(
            {
                "AWS_ENDPOINT_URL": "http://moto.invalid:5050",  # only gates bootstrap
                "AWS_DEFAULT_REGION": "us-east-1",
                "EVIDENCE_BOOTSTRAP_LOCAL": "1",
            }
        )
        assert built is not None
        yield built


def generate(keys: DataKeys, **body: Any) -> dict[str, Any]:
    return keys.generate(
        {"tenant_id": TENANT, "key_id": LOCAL_ALIAS_PREFIX + "team", **body}
    )


def test_a_key_round_trips_for_its_tenant(keys: DataKeys) -> None:
    made = generate(keys)
    plaintext = base64.b64decode(made["plaintext_b64"])
    assert len(plaintext) == 32
    assert made["key_arn"].startswith("arn:aws:kms:")
    opened = keys.decrypt({"tenant_id": TENANT, "wrapped_b64": made["wrapped_b64"]})
    assert base64.b64decode(opened["plaintext_b64"]) == plaintext


def test_another_tenant_cannot_open_it(keys: DataKeys) -> None:
    made = generate(keys)
    with pytest.raises(DataKeyError) as error:
        keys.decrypt({"tenant_id": OTHER, "wrapped_b64": made["wrapped_b64"]})
    assert error.value.error_code == "KEY_MISMATCH"
    # A caller error: the Worker must not retry it.
    assert _client_error(error.value) == ("KEY_MISMATCH", error.value.message)


@pytest.mark.parametrize(
    "body",
    [
        {"tenant_id": "nope"},
        {"key_id": "my-key"},
        {"key_id": 3},
    ],
)
def test_bad_requests_are_refused(keys: DataKeys, body: dict[str, Any]) -> None:
    with pytest.raises(DataKeyError) as error:
        generate(keys, **body)
    assert error.value.error_code == "INVALID_INPUT"


def test_bad_wrapped_keys_are_refused(keys: DataKeys) -> None:
    for wrapped in (None, "not base64!"):
        with pytest.raises(DataKeyError) as error:
            keys.decrypt({"tenant_id": TENANT, "wrapped_b64": wrapped})
        assert error.value.error_code == "INVALID_INPUT"


def test_an_unknown_key_is_a_server_error(keys: DataKeys) -> None:
    with pytest.raises(DataKeyError) as error:
        generate(keys, key_id="alias/nobody")
    assert error.value.error_code == "KMS_FAILED"
    assert _client_error(error.value) is None  # retried, not refused


def test_bootstrap_is_idempotent(keys: DataKeys) -> None:
    env = {
        "AWS_ENDPOINT_URL": "http://moto.invalid:5050",
        "AWS_DEFAULT_REGION": "us-east-1",
        "EVIDENCE_BOOTSTRAP_LOCAL": "1",
    }
    data_keys_from_env(env)
    aliases = [
        a["AliasName"]
        for a in boto3.client("kms", region_name="us-east-1").list_aliases()["Aliases"]
        if a["AliasName"].startswith(LOCAL_ALIAS_PREFIX)
    ]
    assert sorted(aliases) == [
        LOCAL_ALIAS_PREFIX + "campus",
        LOCAL_ALIAS_PREFIX + "team",
    ]


def test_no_aws_means_no_keys() -> None:
    assert data_keys_from_env({}) is None


def test_server_route_without_keys() -> None:
    from mpa_pipeline.engines.registry import get_engine

    with pytest.raises(RequestError) as error:
        PipelineApp(get_engine("fake")).run_data_keys("/keys/generate", b"{}")
    assert error.value.error_code == "DATA_KEYS_NOT_CONFIGURED"
