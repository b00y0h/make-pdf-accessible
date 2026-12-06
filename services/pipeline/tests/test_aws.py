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
