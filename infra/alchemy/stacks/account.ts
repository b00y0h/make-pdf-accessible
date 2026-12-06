// Account layer: resources that exist once per AWS account and are shared by every environment
// the account hosts. The dev account hosts dev and staging; the prod account hosts prod
// (ADR-0010). Ported from infra/terraform/account.
//
//   - the GitHub Actions OIDC identity provider (IAM allows one per URL per account)
//   - the platform network: VPC, subnets, NAT, gateway endpoints and optional interface endpoints
//
// Deploy with an administrator profile before the platform stack:
//
//   pnpm alchemy deploy --config stacks/account.ts --stage nonprod --profile pdf-dev
//
// Cost: the NAT gateway is the only always-on charge (about $35 a month each). Plan freely;
// deploy only when something needs the VPC (Aurora, Fargate, VPC Lambdas).
import * as AWS from "@alchemy.run/aws";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { accountFor, ACCOUNTS, GITHUB_OIDC_URL, PROJECT } from "../src/config.ts";
import { assertAccount, cliStage, stackOptions } from "../src/runtime.ts";
import { subnetCidrs } from "../src/network.ts";
import { costTags } from "../src/tags.ts";

// The stage names the account. An unknown stage falls back to nonprod here and then fails in
// the program with a clear message.
const initial = ACCOUNTS[cliStage() as keyof typeof ACCOUNTS] ?? ACCOUNTS.nonprod;

export default Alchemy.Stack(
  "Account",
  stackOptions({ stateName: "account", accountId: initial.accountId, region: initial.region }),
  Effect.gen(function* () {
    const account = accountFor(yield* Stage);
    yield* assertAccount(account.accountId);

    const prefix = `${PROJECT}-${account.name}`;
    const tags = (extra: Record<string, string> = {}) =>
      costTags(
        {
          environment: account.name,
          costCenter: account.costCenter,
          service: "account",
          component: "platform",
        },
        extra,
      );

    // GitHub Actions OIDC provider. Protected: every deploy role in the account trusts it.
    const github = yield* AWS.IAM.OpenIDConnectProvider("GithubOidc", {
      url: GITHUB_OIDC_URL,
      clientIDList: ["sts.amazonaws.com"],
      thumbprintList: [
        "6938fd4d98bab03faadb97b34396831e3780aea1",
        "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
      ],
      tags: tags({ Name: `${prefix}-github-oidc-provider` }),
    }).pipe(Alchemy.RemovalPolicy.protect());

    // Platform network. Private subnets are /20s because every VPC Lambda and every Fargate
    // page task takes an address and ADR-0002 targets 1,000 concurrent page tasks.
    const azs = account.availabilityZones;
    const cidrs = subnetCidrs(account.vpcCidr, azs.length);

    const vpc = yield* AWS.EC2.Vpc("Vpc", {
      cidrBlock: account.vpcCidr,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: tags({ Name: `${prefix}-vpc`, "pdf-accessibility/network": "platform" }),
    });

    const igw = yield* AWS.EC2.InternetGateway("InternetGateway", {
      vpcId: vpc.vpcId,
      tags: tags({ Name: `${prefix}-igw` }),
    });

    const publicSubnets: AWS.EC2.Subnet[] = [];
    const privateSubnets: AWS.EC2.Subnet[] = [];
    for (const [i, az] of azs.entries()) {
      publicSubnets.push(
        yield* AWS.EC2.Subnet(`PublicSubnet${i + 1}`, {
          vpcId: vpc.vpcId,
          cidrBlock: cidrs.public[i],
          availabilityZone: az,
          mapPublicIpOnLaunch: false,
          tags: tags({ Name: `${prefix}-public-${az}`, "pdf-accessibility/tier": "public" }),
        }),
      );
      privateSubnets.push(
        yield* AWS.EC2.Subnet(`PrivateSubnet${i + 1}`, {
          vpcId: vpc.vpcId,
          cidrBlock: cidrs.private[i],
          availabilityZone: az,
          tags: tags({ Name: `${prefix}-private-${az}`, "pdf-accessibility/tier": "private" }),
        }),
      );
    }

    const publicRouteTable = yield* AWS.EC2.RouteTable("PublicRouteTable", {
      vpcId: vpc.vpcId,
      tags: tags({ Name: `${prefix}-public` }),
    });
    const publicRoute = yield* AWS.EC2.Route("PublicInternetRoute", {
      routeTableId: publicRouteTable.routeTableId,
      destinationCidrBlock: "0.0.0.0/0",
      gatewayId: igw.internetGatewayId,
    });
    const publicAssociations: AWS.EC2.RouteTableAssociation[] = [];
    for (const [i, subnet] of publicSubnets.entries()) {
      publicAssociations.push(
        yield* AWS.EC2.RouteTableAssociation(`PublicSubnetAssociation${i + 1}`, {
          routeTableId: publicRouteTable.routeTableId,
          subnetId: subnet.subnetId,
        }),
      );
    }

    // A NAT gateway needs its public subnet routed to the internet gateway first (Terraform's
    // depends_on). Threading the association and route through the subnet id orders creation
    // that way and makes teardown remove the NAT gateways before the route and gateway.
    const routedPublicSubnetIds = publicSubnets.map((subnet, i) =>
      Output.all(subnet.subnetId, publicAssociations[i]!.associationId, publicRoute.routeTableId).pipe(
        Output.map(([subnetId]) => subnetId),
      ),
    );

    const natGateways: AWS.EC2.NatGateway[] = [];
    const elasticIps: AWS.EC2.EIP[] = [];
    for (let i = 0; i < account.natGatewayCount; i++) {
      const eip = yield* AWS.EC2.EIP(`NatEip${i + 1}`, {
        domain: "vpc",
        tags: tags({ Name: `${prefix}-nat-${i + 1}` }),
      });
      elasticIps.push(eip);
      natGateways.push(
        yield* AWS.EC2.NatGateway(`NatGateway${i + 1}`, {
          allocationId: eip.allocationId,
          subnetId: routedPublicSubnetIds[i],
          connectivityType: "public",
          tags: tags({ Name: `${prefix}-nat-${i + 1}` }),
        }),
      );
    }

    // One private route table per AZ. With fewer NAT gateways than AZs, the extra AZs share the
    // last one.
    const privateRouteTables: AWS.EC2.RouteTable[] = [];
    for (const [i, az] of azs.entries()) {
      const table = yield* AWS.EC2.RouteTable(`PrivateRouteTable${i + 1}`, {
        vpcId: vpc.vpcId,
        tags: tags({ Name: `${prefix}-private-${az}` }),
      });
      privateRouteTables.push(table);
      yield* AWS.EC2.Route(`PrivateInternetRoute${i + 1}`, {
        routeTableId: table.routeTableId,
        destinationCidrBlock: "0.0.0.0/0",
        natGatewayId: natGateways[Math.min(i, account.natGatewayCount - 1)]!.natGatewayId,
      });
      yield* AWS.EC2.RouteTableAssociation(`PrivateSubnetAssociation${i + 1}`, {
        routeTableId: table.routeTableId,
        subnetId: privateSubnets[i]!.subnetId,
      });
    }

    // Gateway endpoints are free and keep S3 and DynamoDB traffic off the NAT gateway.
    for (const service of ["s3", "dynamodb"] as const) {
      yield* AWS.EC2.VpcEndpoint(`${service === "s3" ? "S3" : "DynamoDB"}GatewayEndpoint`, {
        vpcId: vpc.vpcId,
        serviceName: `com.amazonaws.${account.region}.${service}`,
        vpcEndpointType: "Gateway",
        routeTableIds: privateRouteTables.map((table) => table.routeTableId),
        tags: tags({ Name: `${prefix}-${service}-endpoint` }),
      });
    }

    if (account.interfaceEndpoints.length > 0) {
      const endpointSecurityGroup = yield* AWS.EC2.SecurityGroup("VpcEndpointSecurityGroup", {
        vpcId: vpc.vpcId,
        description: "HTTPS from inside the platform VPC to interface endpoints",
        ingress: [
          {
            ipProtocol: "tcp",
            fromPort: 443,
            toPort: 443,
            cidrIpv4: account.vpcCidr,
            description: "HTTPS from the VPC",
          },
        ],
        egress: [{ ipProtocol: "-1", cidrIpv4: "0.0.0.0/0", description: "All outbound" }],
        tags: tags({ Name: `${prefix}-vpc-endpoints` }),
      });
      for (const service of account.interfaceEndpoints) {
        const id = service
          .split(/[.-]/)
          .map((part) => part[0]!.toUpperCase() + part.slice(1))
          .join("");
        yield* AWS.EC2.VpcEndpoint(`${id}InterfaceEndpoint`, {
          vpcId: vpc.vpcId,
          serviceName: `com.amazonaws.${account.region}.${service}`,
          vpcEndpointType: "Interface",
          subnetIds: privateSubnets.map((subnet) => subnet.subnetId),
          securityGroupIds: [endpointSecurityGroup.groupId],
          privateDnsEnabled: true,
          tags: tags({ Name: `${prefix}-${service}-endpoint` }),
        });
      }
    }

    return {
      githubOidcProviderArn: github.openIDConnectProviderArn,
      vpcId: vpc.vpcId,
      privateSubnetIds: privateSubnets.map((subnet) => subnet.subnetId),
      publicSubnetIds: publicSubnets.map((subnet) => subnet.subnetId),
      // Give these to customers who allow-list our crawler or connectors.
      natGatewayPublicIps: elasticIps.map((eip) => eip.publicIp),
    };
  }),
);
