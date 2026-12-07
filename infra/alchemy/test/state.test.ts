import { describe, expect, it } from "vitest";
// @alchemy.run/aws does not export these; import the built module by path to check our copies.
import { createOverflowBucketName } from "../node_modules/@alchemy.run/aws/lib/StateStore/DynamoDBState.js";
import { createStateBucketName } from "../node_modules/@alchemy.run/aws/lib/StateStore/State.js";
import { createStateKeyAlias } from "../node_modules/@alchemy.run/aws/lib/StateStore/Key.js";
import { ACCOUNTS, ENVIRONMENTS, accountOf } from "../src/config.ts";
import {
  stateAccessPolicy,
  stateResources,
  stateStoreName,
  stateTableName,
} from "../src/state.ts";

describe("Alchemy state store names", () => {
  for (const env of Object.values(ENVIRONMENTS)) {
    const account = accountOf(env);
    const name = stateStoreName(env.name);
    const s = stateResources(env, account);

    it(`match @alchemy.run/aws for ${env.name}`, () => {
      // Alchemy's own rule for a store name (Provisioning.storeName): 1-20 characters.
      expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/);
      expect(s.table).toBe(`alchemy-state-pdf-accessibility-${env.name}`);
      expect(s.table).toBe(stateTableName(env.name));
      expect(s.overflowBucket).toBe(
        createOverflowBucketName(account.accountId, account.region, name),
      );
      expect(s.legacyBucket).toBe(createStateBucketName(account.accountId, account.region, name));
      expect(s.keyAlias).toBe(createStateKeyAlias(name));
      expect(s.overflowBucket.length).toBeLessThanOrEqual(63);
    });
  }

  it("the account stack's store name is valid too", () => {
    expect(stateStoreName("account")).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/);
  });

  it("keeps staging out of dev's store, though they share an account", () => {
    const dev = stateResources(ENVIRONMENTS.dev, ACCOUNTS.nonprod);
    const staging = JSON.stringify(stateAccessPolicy(ENVIRONMENTS.staging, ACCOUNTS.nonprod));
    for (const resource of [dev.table, dev.overflowBucket, dev.legacyBucket, dev.keyAlias]) {
      expect(staging).not.toContain(resource);
    }
    expect(staging).not.toContain("*-");
  });

  it("allows every item action of the state lease's TransactWriteItems", () => {
    const table = stateAccessPolicy(ENVIRONMENTS.dev, ACCOUNTS.nonprod).Statement[0]!;
    for (const action of ["PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"]) {
      expect(table.Action).toContain(`dynamodb:${action}`);
    }
  });

  it("grants nothing outside the store", () => {
    const policy = stateAccessPolicy(ENVIRONMENTS.prod, ACCOUNTS.prod);
    const s = stateResources(ENVIRONMENTS.prod, ACCOUNTS.prod);
    for (const statement of policy.Statement) {
      if (statement.Resource.includes("*")) {
        expect(statement.Action.every((a) => a.startsWith("kms:"))).toBe(true);
        expect(statement.Condition).toEqual({
          "ForAnyValue:StringEquals": { "kms:ResourceAliases": s.keyAlias },
        });
      }
    }
  });
});
