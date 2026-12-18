import { mergeRoles } from "@kado/coordinator";
import { egressHostsOf, engineRegistryOf, runControls } from "@kado/product";
import { coordinatorOptionsOf } from "@kado/product-coordinator";
import { BUILT_IN_ROLES } from "@kado/protocol";
import { expect, test } from "bun:test";
import { fixtureProduct } from "../src";

test("the fixture product composes with Kado without forking it", async () => {
  const base = [
    ...BUILT_IN_ROLES,
    ...(coordinatorOptionsOf(fixtureProduct).productRoles ?? []),
  ];
  expect(mergeRoles({ roles: [] }, base).roles.map((r) => r.name)).toContain(
    "designer",
  );
  expect(engineRegistryOf(fixtureProduct).list().length).toBeGreaterThan(0);
  expect(egressHostsOf(fixtureProduct)).toEqual(["tracker.example.com"]);
  expect(
    (
      await runControls(fixtureProduct, {
        kind: "command",
        subject: "rm -rf /",
      })
    ).verdict,
  ).toBe("deny");
});
