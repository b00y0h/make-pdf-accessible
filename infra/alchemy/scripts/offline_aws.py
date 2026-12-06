"""Local AWS endpoint for offline Alchemy plans: moto, plus empty answers for the few read
calls an Alchemy plan makes that moto does not implement yet.

An `alchemy plan` asks each provider whether a resource it has no state for already exists
(the adoption probe). Against moto that works for almost every service; the shims below
answer "nothing exists" for the calls moto lacks, which is the truth in an empty emulator.
Nothing here is ever deployed and no AWS account is contacted.

Usage: python offline_aws.py [port]   (scripts/plan-offline.sh starts it)
"""

import sys

from moto.cloudfront.responses import CloudFrontResponse
from moto.core.responses import ActionResult
from moto.server import ThreadedMotoServer


def _empty_response_headers_policies(self: CloudFrontResponse) -> ActionResult:
    return ActionResult(
        {"ResponseHeadersPolicyList": {"MaxItems": 100, "Quantity": 0, "Items": []}}
    )


# CloudFront ListResponseHeadersPolicies (static-site security headers).
CloudFrontResponse.list_response_headers_policies = _empty_response_headers_policies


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
