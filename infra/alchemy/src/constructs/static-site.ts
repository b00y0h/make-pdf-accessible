// Static site: private S3 bucket + CloudFront (OAC) + security headers + viewer-request function.
// Designed for a Next.js `output: 'export'` build with `trailingSlash: true`. Ported from the
// Terraform module infra/terraform/modules/static-site.
import * as AWS from "@alchemy.run/aws";
import { MANAGED_CACHING_OPTIMIZED_POLICY_ID } from "@alchemy.run/aws/CloudFront";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import { viewerRequestCode } from "./viewer-request.ts";

export interface StaticSiteProps {
  /** Name prefix for the distribution, function, policies and OAC (letters, digits, hyphens). */
  readonly name: string;
  /** Globally unique name of the private bucket that holds the exported site. */
  readonly bucketName: string;
  readonly comment?: string;
  /**
   * Canonical host (redirect target for redirectHosts and extensionless paths), or empty to
   * serve only the CloudFront domain.
   */
  readonly primaryDomain?: string;
  /** Alternate domain names; each must be covered by certificateArn. */
  readonly aliases?: readonly string[];
  /** Hosts that receive a 301 to primaryDomain (for example the www host). */
  readonly redirectHosts?: readonly string[];
  /** ACM certificate in us-east-1 covering every alias, or undefined for a preview. */
  readonly certificateArn?: Output.Output<string> | string;
  /** CLOUDFRONT-scoped WAFv2 web ACL, or undefined for none. */
  readonly webAclArn?: Output.Output<string> | string;
  /** Bucket domain name for CloudFront standard logs, or undefined to disable logging. */
  readonly logBucketDomainName?: Output.Output<string> | string;
  readonly logPrefix?: string;
  readonly priceClass?: "PriceClass_100" | "PriceClass_200" | "PriceClass_All";
  readonly errorPagePath?: string;
  /** Origin of the platform API that browser code may call (CSP connect-src, form-action). */
  readonly apiOrigin?: string;
  readonly extraConnectSrc?: readonly string[];
  readonly extraFrameSrc?: readonly string[];
  readonly extraScriptSrc?: readonly string[];
  /** A full Content-Security-Policy to use instead of the generated one. */
  readonly contentSecurityPolicy?: string;
  readonly tags: Record<string, string>;
}

/** The Content-Security-Policy the module generates from the site's origins. */
export const contentSecurityPolicy = (props: {
  apiOrigin?: string;
  extraConnectSrc?: readonly string[];
  extraFrameSrc?: readonly string[];
  extraScriptSrc?: readonly string[];
}) => {
  const api = props.apiOrigin ? [props.apiOrigin] : [];
  const connectSrc = ["'self'", ...api, ...(props.extraConnectSrc ?? [])].join(" ");
  const scriptSrc = ["'self'", "'unsafe-inline'", ...(props.extraScriptSrc ?? [])].join(" ");
  const frameSrc = props.extraFrameSrc?.length ? props.extraFrameSrc.join(" ") : "'none'";
  const formAction = ["'self'", ...api].join(" ");
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
};

export const StaticSite = (id: string, props: StaticSiteProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const aliases = props.aliases ?? [];
      if (aliases.length > 0 && props.certificateArn === undefined) {
        return yield* Effect.die(
          new Error(`${id}: aliases need a certificateArn that covers them; without one, leave aliases empty.`),
        );
      }
      const label = props.primaryDomain || props.name;
      const errorPagePath = props.errorPagePath ?? "/404.html";

      const bucket = yield* AWS.S3.Bucket("Bucket", {
        bucketName: props.bucketName,
        objectOwnership: "BucketOwnerEnforced",
        publicAccessBlock: {
          blockPublicAcls: true,
          blockPublicPolicy: true,
          ignorePublicAcls: true,
          restrictPublicBuckets: true,
        },
        versioning: "Enabled",
        encryption: { sseAlgorithm: "AES256" },
        lifecycleRules: [
          {
            ID: "expire-noncurrent-versions",
            Status: "Enabled",
            Filter: { Prefix: "" },
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
          },
        ],
        tags: { ...props.tags, Name: props.bucketName, Purpose: `Static site assets for ${label}` },
      });

      const oac = yield* AWS.CloudFront.OriginAccessControl("OriginAccessControl", {
        name: `${props.name}-oac`,
        description: `OAC for ${label}`,
        originType: "s3",
        signingBehavior: "always",
        signingProtocol: "sigv4",
      });

      const viewerRequest = yield* AWS.CloudFront.Function("ViewerRequest", {
        name: `${props.name}-viewer-request`,
        runtime: "cloudfront-js-2.0",
        comment: `Canonical host redirect and directory index rewrite for ${label}`,
        code: viewerRequestCode({
          primaryDomain: props.primaryDomain ?? "",
          redirectHosts: props.redirectHosts ?? [],
        }),
      });

      const headers = yield* AWS.CloudFront.ResponseHeadersPolicy("SecurityHeaders", {
        name: `${props.name}-security-headers`,
        comment: `Security headers for ${label}`,
        securityHeadersConfig: {
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: "DENY", Override: true },
          ReferrerPolicy: { ReferrerPolicy: "strict-origin-when-cross-origin", Override: true },
          StrictTransportSecurity: {
            AccessControlMaxAgeSec: 63072000,
            IncludeSubdomains: true,
            Preload: true,
            Override: true,
          },
          ContentSecurityPolicy: {
            ContentSecurityPolicy: props.contentSecurityPolicy ?? contentSecurityPolicy(props),
            Override: true,
          },
          XSSProtection: { Protection: false, Override: true },
        },
        customHeadersConfig: {
          Quantity: 2,
          Items: [
            {
              Header: "Permissions-Policy",
              Value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
              Override: true,
            },
            { Header: "Cross-Origin-Opener-Policy", Value: "same-origin", Override: true },
          ],
        },
      });

      const originId = `s3-${props.bucketName}`;
      const distribution = yield* AWS.CloudFront.Distribution("Distribution", {
        enabled: true,
        isIpv6Enabled: true,
        httpVersion: "http2and3",
        comment: props.comment ?? "Static site",
        defaultRootObject: "index.html",
        aliases: [...aliases],
        priceClass: props.priceClass ?? "PriceClass_100",
        webAclId: props.webAclArn,
        origins: [
          {
            id: originId,
            domainName: bucket.bucketRegionalDomainName,
            s3Origin: true,
            originAccessControlId: oac.originAccessControlId,
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: originId,
          allowedMethods: ["GET", "HEAD", "OPTIONS"],
          cachedMethods: ["GET", "HEAD"],
          compress: true,
          viewerProtocolPolicy: "redirect-to-https",
          cachePolicyId: MANAGED_CACHING_OPTIMIZED_POLICY_ID,
          responseHeadersPolicyId: headers.responseHeadersPolicyId,
          functionAssociations: [
            {
              eventType: "viewer-request",
              functionArn: viewerRequest.functionArn,
            },
          ],
        },
        // S3 returns 403 for missing keys when listing is denied; surface both as a real 404.
        customErrorResponses: [403, 404].map((code) => ({
          ErrorCode: code,
          ResponseCode: "404",
          ResponsePagePath: errorPagePath,
          ErrorCachingMinTTL: 60,
        })),
        geoRestriction: { restrictionType: "none" },
        // Without a certificate the distribution answers only on its *.cloudfront.net name.
        viewerCertificate:
          props.certificateArn === undefined
            ? { cloudFrontDefaultCertificate: true }
            : {
                acmCertificateArn: props.certificateArn,
                sslSupportMethod: "sni-only",
                minimumProtocolVersion: "TLSv1.2_2021",
              },
        logging:
          props.logBucketDomainName === undefined
            ? undefined
            : {
                enabled: true,
                includeCookies: false,
                bucket: props.logBucketDomainName,
                prefix: props.logPrefix ?? "static-site/",
              },
        tags: { ...props.tags, Name: props.name, Domain: label },
      });

      // Only this distribution may read objects (OAC), and only over TLS.
      yield* bucket.bind`AWS.S3.Policy(StaticSite, ${bucket})`({
        policyStatements: [
          {
            Sid: "AllowCloudFrontServicePrincipalReadOnly",
            Effect: "Allow",
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: ["s3:GetObject"],
            Resource: [Output.interpolate`${bucket.bucketArn}/*`],
            Condition: {
              StringEquals: { "AWS:SourceArn": distribution.distributionArn },
            },
          },
          {
            Sid: "DenyInsecureTransport",
            Effect: "Deny",
            Principal: "*",
            Action: ["s3:*"],
            Resource: [
              bucket.bucketArn,
              Output.interpolate`${bucket.bucketArn}/*`,
            ],
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          },
        ],
      });

      return {
        bucketName: bucket.bucketName,
        bucketArn: bucket.bucketArn,
        distributionId: distribution.distributionId,
        distributionArn: distribution.distributionArn,
        distributionDomainName: distribution.domainName,
        distributionHostedZoneId: distribution.hostedZoneId,
        viewerRequestFunctionArn: viewerRequest.functionArn,
      };
    }),
  );
