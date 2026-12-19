"""IAM Roles Anywhere credentials for the pipeline Container."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from mpa_pipeline import aws

FULL = {
    "AWS_ROLES_ANYWHERE_CERTIFICATE": "/run/secrets/cert.pem",
    "AWS_ROLES_ANYWHERE_PRIVATE_KEY": "/run/secrets/key.pem",
    "AWS_ROLES_ANYWHERE_TRUST_ANCHOR_ARN": "arn:aws:rolesanywhere:us-east-1:1:trust-anchor/t",
    "AWS_ROLES_ANYWHERE_PROFILE_ARN": "arn:aws:rolesanywhere:us-east-1:1:profile/p",
    "AWS_ROLES_ANYWHERE_ROLE_ARN": "arn:aws:iam::1:role/pipeline",
}


def test_not_configured_uses_default_chain() -> None:
    assert aws.roles_anywhere_command({}) is None
    assert aws.session({"AWS_REGION": "us-east-2"}).region_name == "us-east-2"


def test_partial_configuration_fails() -> None:
    with pytest.raises(aws.AwsConfigError, match="ROLE_ARN"):
        aws.roles_anywhere_command(
            {k: v for k, v in FULL.items() if not k.endswith("ROLE_ARN")}
        )


def test_credentials_come_from_signing_helper(tmp_path: Path) -> None:
    helper = tmp_path / "aws_signing_helper"
    args_file = tmp_path / "args.json"
    helper.write_text(
        f"#!{sys.executable}\n"
        "import json, sys\n"
        f"open({str(args_file)!r}, 'w').write(json.dumps(sys.argv[1:]))\n"
        "print(json.dumps({'Version': 1, 'AccessKeyId': 'AKIAEXAMPLE',"
        " 'SecretAccessKey': 'secret', 'SessionToken': 'token',"
        " 'Expiration': '2099-01-01T00:00:00Z'}))\n"
    )
    helper.chmod(0o755)
    session = aws.session({**FULL, "AWS_SIGNING_HELPER": str(helper)})
    credentials = session.get_credentials()
    assert credentials is not None
    frozen = credentials.get_frozen_credentials()
    assert (frozen.access_key, frozen.token) == ("AKIAEXAMPLE", "token")
    args = json.loads(args_file.read_text())
    assert args[0] == "credential-process"
    assert args[args.index("--role-arn") + 1] == FULL["AWS_ROLES_ANYWHERE_ROLE_ARN"]


def test_helper_failure_is_reported(tmp_path: Path) -> None:
    helper = tmp_path / "aws_signing_helper"
    helper.write_text(f"#!{sys.executable}\nimport sys\nsys.exit('bad certificate')\n")
    helper.chmod(0o755)
    with pytest.raises(aws.AwsConfigError, match="bad certificate"):
        aws.session({**FULL, "AWS_SIGNING_HELPER": str(helper)})


def test_pem_values_are_written_to_owner_only_files() -> None:
    env = {
        **{k: v for k, v in FULL.items() if k not in aws.PEM_ENV},
        "AWS_ROLES_ANYWHERE_CERTIFICATE_PEM": "-----BEGIN CERTIFICATE-----\nAAA",
        "AWS_ROLES_ANYWHERE_PRIVATE_KEY_PEM": "-----BEGIN PRIVATE KEY-----\nBBB\n",
    }
    resolved = aws.with_pem_files(env)
    cert = Path(resolved["AWS_ROLES_ANYWHERE_CERTIFICATE"])
    key = Path(resolved["AWS_ROLES_ANYWHERE_PRIVATE_KEY"])
    assert cert.read_text() == "-----BEGIN CERTIFICATE-----\nAAA\n"
    assert key.read_text() == "-----BEGIN PRIVATE KEY-----\nBBB\n"
    assert key.stat().st_mode & 0o777 == 0o600
    # The same value reuses its file; a renewed certificate gets a new one.
    assert aws.with_pem_files(env)["AWS_ROLES_ANYWHERE_PRIVATE_KEY"] == str(key)
    command = aws.roles_anywhere_command(resolved)
    assert command is not None
    assert command[command.index("--private-key") + 1] == str(key)


def test_paths_win_over_pem_values() -> None:
    env = {**FULL, "AWS_ROLES_ANYWHERE_CERTIFICATE_PEM": "x"}
    assert aws.with_pem_files(env) == env


def test_identity_reports_the_role(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeSts:
        def get_caller_identity(self) -> dict[str, str]:
            return {
                "Arn": "arn:aws:sts::1:assumed-role/pipeline/session",
                "Account": "1",
            }

    class FakeSession:
        def client(self, name: str) -> FakeSts:
            assert name == "sts"
            return FakeSts()

    monkeypatch.setattr(aws, "session", lambda env=None: FakeSession())
    assert aws.identity({}) == {
        "arn": "arn:aws:sts::1:assumed-role/pipeline/session",
        "account": "1",
        "credentials": "default",
    }


def test_roles_anywhere_profile_runs_the_signing_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    helper = tmp_path / "aws_signing_helper"
    helper.write_text(
        f"#!{sys.executable}\n"
        "import json\n"
        "print(json.dumps({'Version': 1, 'AccessKeyId': 'AKIAPROFILE',"
        " 'SecretAccessKey': 'secret', 'SessionToken': 'token',"
        " 'Expiration': '2099-01-01T00:00:00Z'}))\n"
    )
    helper.chmod(0o755)
    monkeypatch.delenv("AWS_CONFIG_FILE", raising=False)
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    env = {**FULL, "AWS_SIGNING_HELPER": str(helper), "AWS_REGION": "us-east-1"}
    profile = aws.roles_anywhere_profile(env)
    assert profile == aws.ROLES_ANYWHERE_PROFILE
    import os

    config = Path(os.environ["AWS_CONFIG_FILE"])
    assert config.stat().st_mode & 0o077 == 0
    assert "credential_process = " in config.read_text()
    import boto3

    credentials = boto3.Session(profile_name=profile).get_credentials()
    assert credentials is not None
    assert credentials.get_frozen_credentials().access_key == "AKIAPROFILE"


def test_no_roles_anywhere_profile_without_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("AWS_CONFIG_FILE", raising=False)
    assert aws.roles_anywhere_profile({}) is None
    import os

    assert "AWS_CONFIG_FILE" not in os.environ
