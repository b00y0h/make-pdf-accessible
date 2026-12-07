# IAM Roles Anywhere CA certificates

One public CA certificate per AWS account, `roles-anywhere-ca-nonprod.pem` and
`roles-anywhere-ca-prod.pem`. The account stack makes each one that account's Roles Anywhere trust
anchor; until the file exists, the trust anchor is skipped. Certificates are public and safe to
commit. The CA private keys are not: keep them offline, never in this directory or in git
(`*.key` is ignored here). Create them with `../scripts/roles-anywhere-ca.sh`; the steps and rotation are in `../README.md`,
"IAM Roles Anywhere CA".
