"""AWS sessions for the pipeline Container (ADR-0013).

On Cloudflare there are no instance roles: the Container proves itself with an
X.509 certificate to IAM Roles Anywhere, through AWS's ``aws_signing_helper``
``credential-process``, and gets short-lived credentials for the ``pipeline``
role (``kms:Sign`` on the evidence key, ``s3:PutObject`` on the evidence bucket).

Set all of these to use Roles Anywhere:

    AWS_ROLES_ANYWHERE_CERTIFICATE      path to the certificate (PEM)
    AWS_ROLES_ANYWHERE_PRIVATE_KEY      path to its private key (PEM)
    AWS_ROLES_ANYWHERE_TRUST_ANCHOR_ARN
    AWS_ROLES_ANYWHERE_PROFILE_ARN
    AWS_ROLES_ANYWHERE_ROLE_ARN
    AWS_SIGNING_HELPER                  optional, default ``aws_signing_helper``

On Cloudflare the Worker passes the certificate and key themselves, not paths
(a Container has no secret mounts): ``AWS_ROLES_ANYWHERE_CERTIFICATE_PEM`` and
``AWS_ROLES_ANYWHERE_PRIVATE_KEY_PEM``. They are written once to owner-only
files, which then stand in for the two path variables.

Otherwise boto3's default chain applies; locally that means the dummy keys the
moto server accepts and ``AWS_ENDPOINT_URL`` pointing at it.
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import tempfile
from collections.abc import Callable, Mapping
from typing import Any

import boto3
import botocore.session
from botocore.credentials import RefreshableCredentials

ROLES_ANYWHERE_ENV = {
    "certificate": "AWS_ROLES_ANYWHERE_CERTIFICATE",
    "private_key": "AWS_ROLES_ANYWHERE_PRIVATE_KEY",
    "trust_anchor_arn": "AWS_ROLES_ANYWHERE_TRUST_ANCHOR_ARN",
    "profile_arn": "AWS_ROLES_ANYWHERE_PROFILE_ARN",
    "role_arn": "AWS_ROLES_ANYWHERE_ROLE_ARN",
}


PEM_ENV = {
    "AWS_ROLES_ANYWHERE_CERTIFICATE": "AWS_ROLES_ANYWHERE_CERTIFICATE_PEM",
    "AWS_ROLES_ANYWHERE_PRIVATE_KEY": "AWS_ROLES_ANYWHERE_PRIVATE_KEY_PEM",
}

_pem_files: dict[tuple[str, str], str] = {}


class AwsConfigError(Exception):
    pass


def _pem_file(variable: str, pem: str) -> str:
    """An owner-only file holding ``pem``, written once per value."""
    key = (variable, pem)
    if key not in _pem_files:
        fd, path = tempfile.mkstemp(prefix="roles-anywhere-", suffix=".pem")
        with os.fdopen(fd, "w") as handle:  # mkstemp creates the file 0600
            handle.write(pem if pem.endswith("\n") else pem + "\n")
        _pem_files[key] = path
    return _pem_files[key]


def with_pem_files(env: Mapping[str, str]) -> dict[str, str]:
    """``env`` with each ``*_PEM`` value written to a file and its path variable set."""
    resolved = dict(env)
    for path_var, pem_var in PEM_ENV.items():
        pem = env.get(pem_var, "")
        if pem and not env.get(path_var):
            resolved[path_var] = _pem_file(path_var, pem)
    return resolved


def roles_anywhere_command(env: Mapping[str, str]) -> list[str] | None:
    """The ``credential-process`` argv, or ``None`` when Roles Anywhere is not configured."""
    values = {name: env.get(var, "") for name, var in ROLES_ANYWHERE_ENV.items()}
    present = [name for name, value in values.items() if value]
    if not present:
        return None
    if len(present) != len(values):
        missing = sorted(ROLES_ANYWHERE_ENV[n] for n, v in values.items() if not v)
        raise AwsConfigError(f"Roles Anywhere is partly configured; missing {missing}")
    return [
        env.get("AWS_SIGNING_HELPER", "aws_signing_helper"),
        "credential-process",
        "--certificate",
        values["certificate"],
        "--private-key",
        values["private_key"],
        "--trust-anchor-arn",
        values["trust_anchor_arn"],
        "--profile-arn",
        values["profile_arn"],
        "--role-arn",
        values["role_arn"],
    ]


def _process_fetcher(command: list[str]) -> Callable[[], dict[str, Any]]:
    def fetch() -> dict[str, Any]:
        completed = subprocess.run(  # noqa: S603 - argv built from configuration
            command, capture_output=True, timeout=60, check=False
        )
        if completed.returncode != 0:
            raise AwsConfigError(
                "aws_signing_helper failed: "
                + completed.stderr.decode("utf-8", "replace").strip()[-300:]
            )
        data = json.loads(completed.stdout)
        return {
            "access_key": data["AccessKeyId"],
            "secret_key": data["SecretAccessKey"],
            "token": data["SessionToken"],
            "expiry_time": data["Expiration"],
        }

    return fetch


def session(env: Mapping[str, str] | None = None) -> boto3.Session:
    """A boto3 session using Roles Anywhere when configured, else the default chain."""
    env = with_pem_files(os.environ if env is None else env)
    region = env.get("AWS_REGION") or env.get("AWS_DEFAULT_REGION") or "us-east-1"
    command = roles_anywhere_command(env)
    if command is None:
        return boto3.Session(region_name=region)
    fetch = _process_fetcher(command)
    core = botocore.session.get_session()
    core._credentials = RefreshableCredentials.create_from_metadata(  # type: ignore[attr-defined]
        metadata=fetch(), refresh_using=fetch, method="roles-anywhere"
    )
    return boto3.Session(botocore_session=core, region_name=region)


ROLES_ANYWHERE_PROFILE = "mpa-roles-anywhere"
_profile_files: dict[str, str] = {}


def roles_anywhere_profile(env: Mapping[str, str] | None = None) -> str | None:
    """An AWS profile whose credentials come from Roles Anywhere, or ``None``.

    For clients that take a profile name rather than a boto3 session, such as the
    Anthropic SDK's Bedrock client (``mpa_pipeline.describe.describers``). The
    profile runs ``aws_signing_helper credential-process``, so botocore refreshes
    the one-hour credentials itself. It is written once to an owner-only config
    file, and ``AWS_CONFIG_FILE`` points at it; the file defines no default
    profile, so other sessions keep the default chain.
    """
    resolved = with_pem_files(os.environ if env is None else env)
    command = roles_anywhere_command(resolved)
    if command is None:
        return None
    region = (
        resolved.get("AWS_REGION") or resolved.get("AWS_DEFAULT_REGION") or "us-east-1"
    )
    text = (
        f"[profile {ROLES_ANYWHERE_PROFILE}]\n"
        f"credential_process = {shlex.join(command)}\n"
        f"region = {region}\n"
    )
    if text not in _profile_files:
        fd, path = tempfile.mkstemp(prefix="aws-config-", suffix=".ini")
        with os.fdopen(fd, "w") as handle:  # mkstemp creates the file 0600
            handle.write(text)
        _profile_files[text] = path
    os.environ["AWS_CONFIG_FILE"] = _profile_files[text]
    return ROLES_ANYWHERE_PROFILE


def identity(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Who this process is to AWS (``sts:GetCallerIdentity``, which needs no permission)."""
    resolved = os.environ if env is None else env
    via = (
        "roles-anywhere"
        if roles_anywhere_command(with_pem_files(resolved))
        else "default"
    )
    answer = session(resolved).client("sts").get_caller_identity()
    return {"arn": answer["Arn"], "account": answer["Account"], "credentials": via}
