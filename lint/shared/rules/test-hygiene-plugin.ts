import { noTautologicalExpectRule } from "./test-hygiene/no-tautological-expect.ts";
import { noTestingMastraFrameworkRule } from "./test-hygiene/no-testing-mastra-framework.ts";

export default {
  meta: { name: "test-hygiene" },
  rules: {
    "no-tautological-expect": noTautologicalExpectRule,
    "no-testing-mastra-framework": noTestingMastraFrameworkRule,
  },
};
