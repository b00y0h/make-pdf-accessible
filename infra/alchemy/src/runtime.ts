// How every stack reaches AWS and keeps its state.
//
// Real runs (deploy, plan, destroy) use the credentials Alchemy resolves from the selected
// profile, or from AWS_* variables when CI=true, and keep state in a DynamoDB table in the
// target account: one table per environment (`alchemy-state-pdf-accessibility-<env>`), so dev
// and staging, which share the dev account, never share state and each environment's deploy
// role can be limited to its own table (ADR-0010).
//
// Offline runs set MPA_AWS_ENDPOINT to a local AWS emulator (scripts/plan-offline.sh starts
// moto). Then the stacks run against fake credentials in a fake account and keep state in
// .alchemy/ next to the code, so `alchemy plan` works with no AWS account and costs nothing.
//
// Stacks that declare Cloudflare resources (ADR-0013) add the Cloudflare providers. Real runs take
// Cloudflare credentials from CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID when CI=true, and
// from the selected Alchemy profile otherwise; their state still goes to the AWS state table.
// Offline runs answer every Cloudflare API request in process as an empty account
// (src/offline-cloudflare.ts), so no Cloudflare call leaves the machine.
import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { stateStoreOptions } from "./state.ts";
import { installOfflineCloudflare } from "./offline-cloudflare.ts";

export const OFFLINE_ENDPOINT = process.env.MPA_AWS_ENDPOINT;
export const isOffline = OFFLINE_ENDPOINT !== undefined && OFFLINE_ENDPOINT !== "";

const offlineEnvironment = (endpoint: string, accountId: string, region: string) =>
  Layer.succeed(
    AWS.AWSEnvironment,
    Effect.succeed({
      accountId,
      region,
      endpoint,
      credentials: Effect.succeed({
        // moto files resources under the account named by a 12-digit access key id.
        accessKeyId: Redacted.make(accountId),
        secretAccessKey: Redacted.make("offline"),
        sessionToken: undefined,
        region,
      }),
    }),
  );

/**
 * The --stage the CLI was given (or ALCHEMY_STAGE). Stack options are built before the stack
 * program runs, so a stack that needs the stage to pick its account reads it here; the program
 * then re-checks the stage it actually got.
 */
export const cliStage = (): string | undefined => {
  const flag = process.argv.indexOf("--stage");
  const value = flag >= 0 ? process.argv[flag + 1] : undefined;
  return value ?? process.env.ALCHEMY_STAGE;
};

/** The Cloudflare account id an offline run pretends to be (32 hex digits, like a real one). */
export const OFFLINE_CLOUDFLARE_ACCOUNT_ID = "0ff1100000000000000000000000c0de";

const useOfflineCloudflare = () => {
  installOfflineCloudflare();
  // Offline runs set CI=true, so Alchemy reads Cloudflare credentials from the environment.
  // These are placeholders: the offline fetch answers before any request could use them.
  process.env.CLOUDFLARE_API_TOKEN = "offline";
  process.env.CLOUDFLARE_ACCOUNT_ID = OFFLINE_CLOUDFLARE_ACCOUNT_ID;
};

/**
 * Providers and state for an AWS-only stack. `stateName` picks the DynamoDB state table;
 * `accountId` is the account an offline run pretends to be, so names that embed the account id
 * match.
 */
export const stackOptions = (options: { stateName: string; accountId: string; region: string }) => {
  if (isOffline) {
    const environment = offlineEnvironment(OFFLINE_ENDPOINT!, options.accountId, options.region);
    return {
      providers: AWS.providers().pipe(Layer.provide(environment)),
      state: Alchemy.localState(),
    };
  }
  return {
    providers: AWS.providers(),
    state: AWS.state(stateStoreOptions(options.stateName)),
  };
};

/**
 * Providers and state for a stack that declares both AWS and Cloudflare resources. State stays in
 * the AWS state table (ADR-0012, ADR-0013).
 */
export const hybridStackOptions = (options: {
  stateName: string;
  accountId: string;
  region: string;
}) => {
  const aws = stackOptions(options);
  if (isOffline) useOfflineCloudflare();
  return {
    providers: Layer.mergeAll(aws.providers, Cloudflare.providers()),
    state: aws.state,
  };
};

/**
 * Refuse to run against the wrong account, as Terraform's `allowed_account_ids` did: a default
 * profile for another organization must not create anything.
 */
export const assertAccount = (expected: string) =>
  Effect.gen(function* () {
    const environment = yield* AWS.AWSEnvironment.current;
    if (environment.accountId !== expected) {
      return yield* Effect.die(
        new Error(
          `These credentials are for account ${environment.accountId}, but this stage belongs to ${expected}. Pick the matching profile (--profile) or credentials.`,
        ),
      );
    }
  });

/**
 * Refuse to run against the wrong Cloudflare account, like assertAccount for AWS. `expected` is
 * undefined until the account exists and its id is recorded in config.ts; offline runs skip it.
 */
export const assertCloudflareAccount = (expected: string | undefined, accountName: string) =>
  Effect.gen(function* () {
    if (expected === undefined || isOffline) return;
    const credentials = yield* Cloudflare.CloudflareEnvironment.current;
    if (credentials.accountId !== expected) {
      return yield* Effect.die(
        new Error(
          `These Cloudflare credentials are for account ${credentials.accountId}, but this stage belongs to the ${accountName} Cloudflare account (${expected}). Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for that account, or pick the matching profile.`,
        ),
      );
    }
  });
