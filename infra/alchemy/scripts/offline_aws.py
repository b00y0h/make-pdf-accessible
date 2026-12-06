"""Local AWS endpoint for offline Alchemy plans: moto, plus empty answers for the few read
calls an Alchemy plan makes that moto does not implement yet.

An `alchemy plan` asks each provider whether a resource it has no state for already exists
(the adoption probe). Against moto that works for almost every service; the shims below
answer "nothing exists" for the calls moto lacks, which is the truth in an empty emulator.
Nothing here is ever deployed and no AWS account is contacted.

Usage: python offline_aws.py [port]   (scripts/plan-offline.sh starts it)
"""

import json
import sys
from collections.abc import Callable, Iterable
from typing import Any

from moto.cloudfront.responses import CloudFrontResponse
from moto.core.responses import ActionResult
from moto.moto_server import threaded_moto_server
from moto.moto_server.werkzeug_app import DomainDispatcherApplication
from moto.server import ThreadedMotoServer


def _empty_response_headers_policies(self: CloudFrontResponse) -> ActionResult:
    return ActionResult(
        {"ResponseHeadersPolicyList": {"MaxItems": 100, "Quantity": 0, "Items": []}}
    )


# CloudFront ListResponseHeadersPolicies (static-site security headers).
CloudFrontResponse.list_response_headers_policies = _empty_response_headers_policies


# IAM Roles Anywhere (account stack trust anchor, platform stack profiles): moto has no backend
# for it. Answer its list calls with nothing and every read with "not found".
_ROLES_ANYWHERE_LISTS = {
    "/trustanchors": "trustAnchors",
    "/profiles": "profiles",
    "/crls": "crls",
}


class _OfflineDispatcher(DomainDispatcherApplication):
    def __call__(
        self, environ: dict[str, Any], start_response: Callable[..., Any]
    ) -> Iterable[bytes]:
        if "/rolesanywhere/aws4_request" in environ.get("HTTP_AUTHORIZATION", ""):
            path = environ.get("PATH_INFO", "")
            if environ.get("REQUEST_METHOD") == "GET" and path in _ROLES_ANYWHERE_LISTS:
                status, body = "200 OK", {_ROLES_ANYWHERE_LISTS[path]: []}
                headers = [("Content-Type", "application/json")]
            else:
                status = "404 Not Found"
                body = {"message": "Not found (offline plan: the account is empty)"}
                headers = [
                    ("Content-Type", "application/json"),
                    ("x-amzn-ErrorType", "ResourceNotFoundException"),
                ]
            start_response(status, headers)
            return [json.dumps(body).encode()]
        return super().__call__(environ, start_response)


threaded_moto_server.DomainDispatcherApplication = _OfflineDispatcher  # type: ignore[misc]


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5055
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=port, verbose=False)
    server.start()
    print(f"offline AWS endpoint on http://127.0.0.1:{port}", flush=True)
    try:
        server._thread.join()  # noqa: SLF001 - block until killed
    except KeyboardInterrupt:
        server.stop()


if __name__ == "__main__":
    main()
