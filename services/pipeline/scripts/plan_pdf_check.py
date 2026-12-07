"""Render a sample remediation plan and check it with the veraPDF validator service.

    docker compose --profile pipeline up -d --build --wait validator-verapdf
    pip install "./services/pipeline[render]"
    python services/pipeline/scripts/plan_pdf_check.py --validator-url http://127.0.0.1:8090

Exits non-zero unless the plan PDF is PDF/UA-1 compliant (Inventory Spec 4, criterion 3).
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.request

from mpa_pipeline.exports.plan_pdf import render_plan_pdf


def sample() -> dict[str, object]:
    decisions = ["remediate_pdf", "convert_html", "archive", "review", None]
    return {
        "site": {"base_url": "https://example.edu", "name": "Example University"},
        "plan": "campus",
        "generated_at": "2026-12-07",
        "compliance_date": "2027-04-26",
        "totals": {
            "items": 2500,
            "pages": 31000,
            "estimated_cost_cents": 4_650_000,
            "estimated_manual_cost_cents": 15_500_000,
        },
        "by_decision": {
            d
            or "none": {
                "items": 500,
                "pages": 6200,
                "estimated_cost_cents": 930_000,
                "estimated_manual_cost_cents": 3_100_000,
            }
            for d in decisions
        },
        "rows": [
            {
                "url": f"https://example.edu/files/{i}/report & minutes.pdf",
                "title": f"Board minutes <{i}>" if i % 3 else None,
                "pages": i % 60 + 1,
                "decision": decisions[i % 5],
                "priority": i % 5 + 1,
                "estimated_cost_cents": i * 15,
                "owner": "Office of the Registrar" if i % 2 else None,
            }
            for i in range(150)
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--validator-url", default="http://127.0.0.1:8090")
    args = parser.parse_args()
    pdf = render_plan_pdf(sample())
    request = urllib.request.Request(
        f"{args.validator_url}/validate?profile=pdf_ua1_standard",
        data=pdf,
        headers={"Content-Type": "application/pdf"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        result = json.loads(response.read())
    print(
        json.dumps(
            {k: result.get(k) for k in ("compliant", "failed_rules", "failed_checks")}
        )
    )
    if not result.get("compliant"):
        print(json.dumps(result.get("failures", [])[:20], indent=2), file=sys.stderr)
        return 1
    print(f"plan.pdf ({len(pdf):,} bytes) is PDF/UA-1 compliant")
    return 0


if __name__ == "__main__":
    sys.exit(main())
