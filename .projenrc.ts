import { JsonFile, TomlFile } from "projen";
import { AwsCdkTypeScriptApp } from "projen/lib/awscdk";
import { JobPermission } from "projen/lib/github/workflows-model";
import {
  NodePackageManager,
  NodeProject,
} from "projen/lib/javascript";

// A build that must fail, and fail with the Dockerfile's own message: the
// message is matched as build output ("#N 1.2 <message>"), since BuildKit
// also prints the failing Dockerfile lines, which contain the same text.
function rejectsBuild(agents: string, message: string): string {
  return [
    `if docker build --progress=plain -f infra/worker/Dockerfile --build-arg 'AGENTS=${agents}' . > /tmp/out 2>&1; then`,
    "  echo 'build unexpectedly succeeded'; exit 1",
    "fi",
    "cat /tmp/out",
    `grep -Eq "^#[0-9]+ [0-9.]+ ${message}" /tmp/out`,
  ].join("\n");
}

import {
  TypeScriptProject,
  type TypeScriptProjectOptions,
} from "projen/lib/typescript";
import { hasWorkspace, loadHosted } from "./projenrc/hosted-loader";

/**
 * Bun runs installs, scripts, and tests, set up as in our other projects.
 * The pinned version is declared through `packageManager`, not installed as a
 * devDependency, so there is only ever one bun on PATH.
 */
const BUN_VERSION = "1.4.5";
/**
 * `bun lint` ships only in Bun's canary builds so far (1.4.5, the latest
 * release, has `bun fmt` but not `bun lint`); the lint job alone runs it.
 */
const BUN_LINT_VERSION = "canary";
const NODE_VERSION = "24.0.0";
const DYNAMODB_LOCAL_URL =
  "https://d1ni2b6xgvw0s0.cloudfront.net/dynamodb_local_latest.tar.gz";
const DYNAMODB_LOCAL_SHA256 =
  "55b425a9a42cfc728436eaf0e4ae64d688b64d177c99c4f4c4d7e3dbb3ac6c09";
const TYPESCRIPT_VERSION = "~5.9.3";
const CDK_VERSION = "2.273.0";
const AWS_SDK = "^3.1152.0";

/** Default per-test limit; suites that start DynamoDB Local raise it. */
const TEST_TIMEOUT_MS = 5_000;

/** In dependency order: `build:all` builds them one after another. */
const WORKSPACES = [
  "packages/protocol",
  "packages/agents",
  "packages/product",
  "packages/coordinator",
  "packages/aws",
  "packages/worker",
  "packages/cli",
  "packages/product-coordinator",
  "tests/fixture-product",
  "tests/scenarios",
  "infra/cdk",
  "web",
];

/**
 * The root is a management container. Every package builds on its own, and
 * `build:all` runs them in dependency order, one at a time.
 */
const root = new TypeScriptProject({
  name: "kado",
  defaultReleaseBranch: "main",
  packageManager: NodePackageManager.BUN,
  projenrcTs: true,
  typescriptVersion: TYPESCRIPT_VERSION,
  minNodeVersion: NODE_VERSION,
  sampleCode: false,
  jest: false,
  eslint: false,
  github: true,
  githubOptions: { pullRequestLint: false, mergify: false },
  buildWorkflow: false,
  depsUpgrade: false,
  pullRequestTemplate: false,
  release: false,
  licensed: false,
  disableTsconfig: true,
  gitignore: [
    ".kado/",
    "*.tsbuildinfo",
    "cdk.out/",
    "test-results.xml",
    // DynamoDB Local writes its runtime state here.
    "dynamodb-local-metadata.json",
    // scripts/release-cli.sh builds here.
    "/dist/cli/",
  ],
});

// Bun runs TypeScript directly, so the projenrc needs no ts-node.
root.defaultTask?.reset("bun run .projenrc.ts");
root.deps.removeDependency("ts-node");
// The CDK app bundles Lambdas with `bun run esbuild` from the repository root.
root.addDevDeps("esbuild@^0.28.2");
root.compileTask.reset();
root.packageTask.reset();
root.addTask("build:all", {
  description: "Build and test every package in dependency order",
  steps: [
    { exec: "scripts/check-public.sh" },
    // Only the website is optional: the public copy has no web/ (public-paths). Any other missing package fails.
    ...WORKSPACES.map((dir) =>
      dir === "web"
        ? { exec: "bun run build", cwd: dir, condition: `test -d ${dir}` }
        : { exec: "bun run build", cwd: dir },
    ),
  ],
});
// The public copy leaves out web/ (public-paths); omit it from workspaces there so `bun install` can regenerate bun.lock cleanly.
const PRESENT_WORKSPACES = hasWorkspace("web")
  ? WORKSPACES
  : WORKSPACES.filter((dir) => dir !== "web");
root.package.addField("workspaces", PRESENT_WORKSPACES);
root.package.addField("packageManager", `bun@${BUN_VERSION}`);

/**
 * Lint is `bun lint` over the root .oxlintrc.json, which extends the shared
 * presets synced into lint/shared/. Formatting is `bun fmt`, Prettier's
 * output, over the TypeScript ESLint and Prettier covered before. Both pass
 * --no-script so a package.json script of the same name never runs instead.
 */
const FORMATTED = WORKSPACES.filter((dir) => dir !== "web")
  .flatMap((dir) => [`${dir}/src/**/*.ts`, `${dir}/specs/**/*.ts`])
  .map((glob) => `'${glob}'`)
  .join(" ");
root.addDevDeps(
  "@oxlint/plugins@1.96.0",
  "@nkzw/eslint-plugin@^3.0.0",
  "@interfere/landmines@^0.4.0",
);
root.addTask("lint", {
  description: "Lint every package with bun lint (run after compiling)",
  exec: "bun lint --no-script --disable-nested-config",
});
root.addTask("fmt", {
  description: "Format the TypeScript sources with bun fmt",
  exec: `bun fmt --no-script ${FORMATTED}`,
});
root.addTask("fmt:check", {
  description: "Fail if a TypeScript source needs formatting",
  exec: `bun fmt --check --no-script ${FORMATTED}`,
});

new TomlFile(root, "bunfig.toml", {
  obj: {
    install: {
      // New releases must age a week before bun installs them.
      minimumReleaseAge: 7 * 24 * 60 * 60,
      // Our own types package, which Kado needs at 0.1.6 or later (#221).
      minimumReleaseAgeExcludes: ["@openhi/types", "@graphlabshq/gfl"],
    },
  },
});

/**
 * Children are installed by the root's single `bun install`.
 */
const disableChildInstall = (project: NodeProject) => {
  project.package.postSynthesize = () => undefined;
};

/**
 * `bun test` over `specs/`, with specs type-checked through their own
 * tsconfig so they never land in `lib/`.
 */
const useBunTest = (project: TypeScriptProject, timeoutMs: number) => {
  const run = `bun test --pass-with-no-tests --timeout ${timeoutMs} ./specs`;
  project.testTask.reset(run);
  project.addTask("test:watch", {
    exec: `bun test --watch --pass-with-no-tests --timeout ${timeoutMs} ./specs`,
  });
  project.addDevDeps("@types/bun");

  new JsonFile(project, "tsconfig.spec.json", {
    obj: {
      extends: "./tsconfig.json",
      compilerOptions: {
        noEmit: true,
        rootDir: ".",
        types: ["bun", "node"],
      },
      include: ["src/**/*.ts", "specs/**/*.ts"],
    },
  });
  project.compileTask.exec("tsc -p tsconfig.spec.json");
};

const COMMON = {
  parent: root,
  defaultReleaseBranch: "main",
  packageManager: NodePackageManager.BUN,
  typescriptVersion: TYPESCRIPT_VERSION,
  minNodeVersion: NODE_VERSION,
  sampleCode: false,
  release: false,
  licensed: false,
  // Lint and formatting run once from the root: bun lint and bun fmt.
  eslint: false,
  jest: false,
  disableTsconfigDev: true,
  tsconfig: {
    compilerOptions: {
      lib: ["es2023"],
      target: "ES2022",
      skipLibCheck: true,
      types: ["node"],
    },
  },
} as const;

const packages: Array<TypeScriptProject> = [];

const addPackage = (
  name: string,
  outdir: string,
  options: Partial<TypeScriptProjectOptions> & { testTimeoutMs?: number } = {},
) => {
  const { testTimeoutMs, ...rest } = options;
  const project = new TypeScriptProject({ ...COMMON, name, outdir, ...rest });
  project.package.addField("private", true);
  // Packages are consumed inside the workspace; nothing is packed yet.
  project.packageTask.reset();
  disableChildInstall(project);
  useBunTest(project, testTimeoutMs ?? TEST_TIMEOUT_MS);
  packages.push(project);
  return project;
};

addPackage("@kado/protocol", "packages/protocol", {
  description: "Versioned worker protocol, schemas, and lifecycle rules",
  deps: ["zod@^4.6.0"],
});

addPackage("@kado/agents", "packages/agents", {
  description: "Agent adapter contract and first-party adapters",
  deps: ["@kado/protocol@workspace:*", "zod@^4.6.0"],
});

const coordinator = addPackage("@kado/coordinator", "packages/coordinator", {
  description: "Assignment, ownership, recovery, and delivery logic",
  deps: [
    "@kado/protocol@workspace:*",
    `@aws-sdk/client-bedrock-runtime@${AWS_SDK}`,
    `@aws-sdk/client-cost-explorer@${AWS_SDK}`,
    `@aws-sdk/client-dynamodb@${AWS_SDK}`,
    `@aws-sdk/client-network-firewall@${AWS_SDK}`,
    `@aws-sdk/client-pricing@${AWS_SDK}`,
    `@aws-sdk/client-route53resolver@${AWS_SDK}`,
    `@aws-sdk/lib-dynamodb@${AWS_SDK}`,
    `@aws-sdk/client-s3@${AWS_SDK}`,
    `@aws-sdk/client-secrets-manager@${AWS_SDK}`,
    `@aws-sdk/client-sqs@${AWS_SDK}`,
    `@aws-sdk/s3-request-presigner@${AWS_SDK}`,
    "@aws-sdk/util-dynamodb@^3.996.0",
    "@graphlabshq/gfl@^0.1.0",
    "@modelcontextprotocol/sdk@^1.32.2",
    "@openhi/ours@^0.1.1",
    "@openhi/types@^0.1.6",
    "yaml@^2.9.1",
    "zod@^4.6.0",
  ],
  devDeps: ["@types/aws-lambda@^8.10.0"],
  testTimeoutMs: 30_000,
});
// Narrow public entry points for composition roots. Importing the package
// root loads every adapter; a Lambda that needs only pools, egress or the
// runtime imports just that surface.
coordinator.package.addField("exports", {
  ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
  "./egress": {
    types: "./lib/egress/index.d.ts",
    default: "./lib/egress/index.js",
  },
  "./pools": {
    types: "./lib/pools/index.d.ts",
    default: "./lib/pools/index.js",
  },
  "./runtime": {
    types: "./lib/lambda/runtime.d.ts",
    default: "./lib/lambda/runtime.js",
  },
  "./package.json": "./package.json",
});

// AWS implementations of the coordinator's cloud-agnostic interfaces. Each
// adapter registers itself from its own module; see packages/aws/src/index.ts.
const aws = addPackage("@kado/aws", "packages/aws", {
  description:
    "AWS adapters for Kado's storage, secrets, compute, artifacts, billing and egress interfaces",
  deps: [
    "@kado/coordinator@workspace:*",
    "@kado/protocol@workspace:*",
    `@aws-sdk/client-dynamodb@${AWS_SDK}`,
    `@aws-sdk/client-ecs@${AWS_SDK}`,
    `@aws-sdk/client-efs@${AWS_SDK}`,
    `@aws-sdk/client-iam@${AWS_SDK}`,
    `@aws-sdk/client-secrets-manager@${AWS_SDK}`,
    "@aws-sdk/util-dynamodb@^3.996.0",
    "zod@^4.6.0",
  ],
  devDeps: ["@types/aws-lambda@^8.10.0"],
});
// Resolve @kado/coordinator's public subpath exports in the adapter.
aws.tsconfig?.file.addOverride("compilerOptions.module", "Node16");
aws.tsconfig?.file.addOverride("compilerOptions.moduleResolution", "node16");

addPackage("@kado/worker", "packages/worker", {
  description: "Local journal, execution, workspaces, and resource controls",
  deps: [
    "@kado/protocol@workspace:*",
    "@kado/agents@workspace:*",
    "zod@^4.6.0",
  ],
});

const cli = addPackage("@kado/cli", "packages/cli", {
  description: "Setup, enrollment, status, and diagnostics",
  deps: [
    "@kado/protocol@workspace:*",
    "@kado/agents@workspace:*",
    "@kado/coordinator@workspace:*",
    "@kado/worker@workspace:*",
    "commander@^15.0.0",
    "yaml@^2.9.1",
    `@aws-sdk/client-cloudformation@${AWS_SDK}`,
    `@aws-sdk/client-dynamodb@${AWS_SDK}`,
    `@aws-sdk/client-secrets-manager@${AWS_SDK}`,
    "zod@^4.6.0",
  ],
});
cli.package.addBin({ kado: "lib/main.js" });

addPackage("@kado/product", "packages/product", {
  description:
    "What a product composes from Kado, with no coordinator in it: its roles, controls, connectors, memory providers and engines",
  deps: ["@kado/protocol@workspace:*", "@kado/agents@workspace:*"],
});

// The coordinator's half of a product; the worker never imports it.
addPackage("@kado/product-coordinator", "packages/product-coordinator", {
  description:
    "Hands a product's roles, memory providers, board adapters, model providers, memory policy and egress controls to the coordinator",
  deps: [
    "@kado/product@workspace:*",
    "@kado/protocol@workspace:*",
    "@kado/coordinator@workspace:*",
  ],
});

// A minimal product built only on @kado/product's public surface; CI builds
// it, so a change that breaks products fails here first.
addPackage("@kado/fixture-product", "tests/fixture-product", {
  description: "A minimal product built on Kado's packages, built in CI",
  deps: [
    "@kado/product@workspace:*",
    "@kado/product-coordinator@workspace:*",
    "@kado/protocol@workspace:*",
    "@kado/coordinator@workspace:*",
  ],
});

addPackage("@kado/scenarios", "tests/scenarios", {
  description: "Cross-component acceptance and recovery scenarios",
  deps: [
    "@kado/protocol@workspace:*",
    "@kado/agents@workspace:*",
    "@kado/coordinator@workspace:*",
    "@kado/worker@workspace:*",
    "zod@^4.6.0",
  ],
  testTimeoutMs: 30_000,
});

const infra = new AwsCdkTypeScriptApp({
  ...COMMON,
  name: "@kado/infra",
  outdir: "infra/cdk",
  cdkVersion: CDK_VERSION,
  cdkCliVersion: "2.1145.0",
  appEntrypoint: "main.ts",
  deps: [
    "@kado/aws@workspace:*",
    "@kado/coordinator@workspace:*",
    "@kado/protocol@workspace:*",
    "zod@^4.6.0",
  ],
  devDeps: ["esbuild@^0.28.2"],
  context: {
    "kado:installationName": "kado",
    // The app stack imports the table and bucket; keep CloudFormation from
    // removing exports the app stack still uses.
    "@aws-cdk/core:defaultCrossStackReferences": "strong",
  },
});
infra.package.addField("private", true);
// Lookups CDK records per account; each installation writes its own.
infra.gitignore.addPatterns("cdk.context.json");
infra.packageTask.reset();
infra.cdkConfig.json.addOverride("app", "bun run src/main.ts");
disableChildInstall(infra);
useBunTest(infra, 60_000);
packages.push(infra);

/**
 * CI: every pull request and every push to main builds and tests everything,
 * including the scenario suites (DynamoDB Local runs via the cached CloudFront
 * JAR and Java), and fails if generated project files are out of date.
 */
const bunCacheStep = {
  name: "Cache bun packages",
  uses: "actions/cache@v6",
  with: {
    path: "~/.bun/install/cache",
    key: "bun-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
    "restore-keys": "bun-cache-${{ runner.os }}-",
  },
};
const ci = root.github!.addWorkflow("ci");
ci.on({ pullRequest: {}, push: { branches: ["main"] }, workflowDispatch: {} });
ci.file?.addOverride("concurrency", {
  group: "${{ github.workflow }}-${{ github.ref }}",
  "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
});
ci.addJobs({
  windows: {
    name: "Windows CLI and worker setup",
    runsOn: ["windows-2025"],
    permissions: { contents: JobPermission.READ },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Set up bun",
        uses: "oven-sh/setup-bun@v2",
        with: { "bun-version": BUN_VERSION },
      },
      { name: "Install", run: "bun install --frozen-lockfile" },
      {
        name: "Build two Windows releases for the upgrade test",
        shell: "bash",
        run: "scripts/release-cli.sh 0.0.1 windows-x64 && scripts/release-cli.sh 0.0.2 windows-x64",
      },
      {
        name: "Test credentials, workers and updates",
        run: "bun test --timeout 30000 packages/cli/specs/private-file.spec.ts packages/cli/specs/windows-worker.spec.ts packages/cli/specs/windows-update.spec.ts",
      },
      { name: "Install and upgrade", run: "./scripts/smoke-cli.ps1 0.0.2 0.0.1" },
    ],
  },
  build: {
    name: "Build and test",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Set up bun",
        uses: "oven-sh/setup-bun@v2",
        with: { "bun-version": BUN_VERSION },
      },
      {
        name: "Set up Node",
        uses: "actions/setup-node@v7",
        with: { "node-version": "24" },
      },
      bunCacheStep,
      { name: "Install", run: "bun install --frozen-lockfile" },
      {
        name: "Generated files are current",
        run: "bun run .projenrc.ts && git diff --exit-code",
      },
      {
        name: "Cache DynamoDB Local",
        uses: "actions/cache@v6",
        with: {
          path: "~/.cache/kado-dynamodb-local",
          key: `dynamodb-local-${DYNAMODB_LOCAL_SHA256}`,
        },
      },
      {
        name: "Set up DynamoDB Local",
        run: [
          'dir="$HOME/.cache/kado-dynamodb-local"',
          'if [ ! -f "$dir/DynamoDBLocal.jar" ]; then',
          '  mkdir -p "$dir"',
          `  curl -fsSLo "$RUNNER_TEMP/dynamodb-local.tar.gz" "${DYNAMODB_LOCAL_URL}"`,
          `  echo "${DYNAMODB_LOCAL_SHA256}  $RUNNER_TEMP/dynamodb-local.tar.gz" | sha256sum -c -`,
          '  tar -xzf "$RUNNER_TEMP/dynamodb-local.tar.gz" -C "$dir"',
          '  rm -f "$RUNNER_TEMP/dynamodb-local.tar.gz"',
          "fi",
          'echo "KADO_DYNAMODB_LOCAL_JAR=$dir/DynamoDBLocal.jar" >> "$GITHUB_ENV"',
          'if [ -n "${JAVA_HOME_17_X64:-}" ] && [ -x "$JAVA_HOME_17_X64/bin/java" ]; then',
          '  echo "$JAVA_HOME_17_X64/bin" >> "$GITHUB_PATH"',
          "fi",
        ].join("\n"),
      },
      { name: "Build and test everything", run: "bun run build:all" },
      // After the tests, so a formatting slip never hides their results.
      { name: "Formatting", run: "bun run fmt:check" },
    ],
  },
  // Lint is type-aware, so the packages compile first: their lib/ types are
  // what the other packages import.
  lint: {
    name: "Lint",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Set up bun",
        uses: "oven-sh/setup-bun@v2",
        with: { "bun-version": BUN_LINT_VERSION },
      },
      bunCacheStep,
      { name: "Install", run: "bun install --frozen-lockfile" },
      {
        name: "Compile",
        run: WORKSPACES.filter((dir) => dir !== "web")
          .map((dir) => `(cd ${dir} && bun run compile)`)
          .join(" && \\\n"),
      },
      { name: "Lint", run: "bun run lint" },
    ],
  },
  // The agent can't get the worker's cloud credentials: checked inside the
  // real worker image, as its two users (scripts/credential-boundary.sh).
  boundary: {
    name: "Credential boundary",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Build the worker image",
        run: "docker build -f infra/worker/Dockerfile -t kado-worker:boundary .",
      },
      {
        name: "Check the credential boundary",
        run: [
          'docker run --rm --entrypoint bash -v "$PWD/scripts:/check:ro" \\',
          "  kado-worker:boundary /check/credential-boundary.sh",
        ].join("\n"),
      },
      {
        name: "Check the default image's agents",
        run: [
          "docker run --rm --entrypoint bash kado-worker:boundary -c '",
          "  set -e",
          "  npm ls -g --depth=0 | tee /tmp/ls",
          '  grep -q "@openai/codex@" /tmp/ls',
          '  ! grep -q "opencode-ai@" /tmp/ls || exit 1',
          "  command -v opencode && opencode --version",
          '  grep -q "@playwright/mcp@" /tmp/ls',
          '  ! grep -q "claude-code" /tmp/ls || exit 1',
          "  ! command -v claude'",
        ].join("\n"),
      },
    ],
  },
  // The agent selection (ARG AGENTS) in its own job, so the second image build
  // has a runner of its own rather than the boundary job's disk and time.
  agents: {
    name: "Worker image agents",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Build the worker image with every agent",
        run: "docker build -f infra/worker/Dockerfile --build-arg AGENTS=all -t kado-worker:all .",
      },
      {
        name: "Check the all-agents image",
        run: "docker run --rm --entrypoint bash kado-worker:all -c 'claude --version && command -v codex && command -v opencode'",
      },
      {
        name: "Reject an unknown agent",
        run: rejectsBuild("*", "unknown agent '\\*' in AGENTS"),
      },
      {
        name: "Reject an unknown agent after all",
        run: rejectsBuild("all,foo", "unknown agent 'foo' in AGENTS"),
      },
      {
        name: "Reject an empty AGENTS",
        run: rejectsBuild("", "AGENTS is empty"),
      },
    ],
  },
});

/**
 * The egress proxy's image (infra/egress): built and scanned for fixable
 * high and critical CVEs on every pull request that changes it and once a
 * week, so a Debian security fix in Squid or its libraries shows up before
 * the weekly rebuild deploys it. No credentials: it only builds and scans.
 */
const egressImage = root.github!.addWorkflow("egress-image");
egressImage.on({
  pullRequest: { paths: ["infra/egress/**"] },
  schedule: [{ cron: "17 6 * * 1" }],
  workflowDispatch: {},
});
egressImage.addJobs({
  scan: {
    name: "Build and scan the egress proxy image",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    // Pinned by commit and digest, since this job runs a third-party image
    // over the image it built: actions/checkout v7 and ghcr.io/aquasecurity/trivy 0.57.0.
    // Trivy reads a saved tarball, so it never gets the Docker socket.
    steps: [
      {
        name: "Check out",
        uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      },
      {
        name: "Build",
        run: 'docker build --pull --build-arg KADO_REFRESH="$(date -u +%G-W%V)" -t kado-egress:scan infra/egress',
      },
      {
        name: "Scan",
        run: [
          'docker save kado-egress:scan -o "$RUNNER_TEMP/kado-egress.tar"',
          'docker run --rm -v "$RUNNER_TEMP:/scan:ro" \\',
          "  ghcr.io/aquasecurity/trivy@sha256:cad5cc4c273b98de4e84d19b481399fae19cd2ba09914239e9d0597fa227a8e4 image --input /scan/kado-egress.tar \\",
          "  --exit-code 1 --ignore-unfixed --severity HIGH,CRITICAL --no-progress",
        ].join("\n"),
      },
    ],
  },
});
/**
 * The OpenTofu stack for GCP (infra/gcp): formatted, validated and planned on
 * every pull request that changes it. The plan runs against a dummy token and
 * a local backend: it makes no API calls, so it needs no credentials and
 * proves only that the stack's graph resolves with the example variables.
 */
const infraGcp = root.github!.addWorkflow("infra-gcp");
infraGcp.on({
  pullRequest: { paths: ["infra/gcp/**", ".github/workflows/infra-gcp.yml"] },
  workflowDispatch: {},
});
infraGcp.addJobs({
  tofu: {
    name: "OpenTofu validate and plan",
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    defaults: { run: { workingDirectory: "infra/gcp" } },
    steps: [
      { name: "Check out", uses: "actions/checkout@v7" },
      {
        name: "Set up OpenTofu",
        uses: "opentofu/setup-opentofu@v1",
        with: { tofu_version: "1.10.10" },
      },
      { name: "Format", run: "tofu fmt -check -recursive" },
      {
        name: "Use a local backend",
        run: 'printf \'terraform {\\n  backend "local" {}\\n}\\n\' > backend_override.tf',
      },
      { name: "Init", run: "tofu init -input=false" },
      { name: "Validate", run: "tofu validate" },
      {
        name: "Plan",
        env: { GOOGLE_OAUTH_ACCESS_TOKEN: "unused" },
        run: "tofu plan -input=false -lock=false -var-file=example.tfvars",
      },
      {
        name: "No service account keys",
        run: '! grep -rn "google_service_account_key" --include="*.tf" .',
      },
    ],
  },
});
/**
 * The public release, for a tag `vX.Y.Z`: it builds the `kado` binaries, their
 * checksums and the worker and egress images, smoke tests the binaries, pushes
 * the images to GHCR and creates the GitHub Release. The official binaries are
 * the ones OpenHI publishes on dist.openhi.org for the same version, so the
 * release attaches those after checking them against their SHA256SUMS; the
 * build here proves the sources still produce a working CLI. Started by hand
 * it only ever does a dry run: it builds and checks everything and publishes
 * nothing, so a test tag can be tried at any time.
 */
const release = root.github!.addWorkflow("release");
release.on({
  push: { tags: ["v[0-9]+.[0-9]+.[0-9]+"] },
  workflowDispatch: {
    inputs: {
      version: {
        description: "The version to try, X.Y.Z; a dry run publishes nothing",
        required: true,
        type: "string",
      },
    },
  },
});
release.file?.addOverride("concurrency", {
  group: "release",
  "cancel-in-progress": false,
});
const IMAGE_PREFIX = "ghcr.io/openhi-foundation";
const releaseArtifact = "kado-cli-release";
const releaseDir = "dist/cli/${{ needs.plan.outputs.version }}";
const releaseEnv = { VERSION: "${{ needs.plan.outputs.version }}" };
const releaseCheckout = { name: "Check out", uses: "actions/checkout@v7" };
const releaseSetup = [
  releaseCheckout,
  {
    name: "Set up bun",
    uses: "oven-sh/setup-bun@v2",
    with: { "bun-version": BUN_VERSION },
  },
  {
    name: "Set up Node",
    uses: "actions/setup-node@v7",
    with: { "node-version": "24" },
  },
  { name: "Install", run: "bun install --frozen-lockfile" },
];
const releaseDownload = {
  name: "Download the build",
  uses: "actions/download-artifact@v5",
  with: { name: releaseArtifact, path: releaseDir },
};
release.addJobs({
  plan: {
    name: "Work out the version",
    // Every other job needs this one, so a tag in kado-cloud publishes
    // nothing to the public GHCR names.
    if: "github.repository == 'openhi-foundation/kado'",
    runsOn: ["ubuntu-latest"],
    permissions: {},
    outputs: {
      version: { stepId: "version", outputName: "version" },
      dry: { stepId: "version", outputName: "dry" },
    },
    steps: [
      {
        name: "Version",
        id: "version",
        env: {
          EVENT: "${{ github.event_name }}",
          REF_NAME: "${{ github.ref_name }}",
          INPUT_VERSION: "${{ inputs.version }}",
        },
        run: [
          'if [ "$EVENT" = push ]; then v="${REF_NAME#v}"; dry=false; else v="$INPUT_VERSION"; dry=true; fi',
          // The script's own check, early.
          'printf \'%s\' "$v" | grep -Eqx \'[0-9]+\\.[0-9]+\\.[0-9]+\' || { echo "$v is not X.Y.Z" >&2; exit 1; }',
          'echo "version=$v" >> "$GITHUB_OUTPUT"',
          'echo "dry=$dry" >> "$GITHUB_OUTPUT"',
        ].join("\n"),
      },
    ],
  },
  // macOS, because the darwin binaries must be signed with codesign.
  build: {
    name: "Build the kado CLI",
    needs: ["plan"],
    runsOn: ["macos-latest"],
    permissions: { contents: JobPermission.READ },
    env: releaseEnv,
    steps: [
      ...releaseSetup,
      {
        name: "Compile",
        run: "for p in protocol agents product coordinator worker cli; do (cd packages/$p && bun x tsc --build) || exit 1; done",
      },
      { name: "Build", run: 'scripts/release-cli.sh "$VERSION"' },
      { name: "Smoke test on macOS", run: 'scripts/smoke-cli.sh "$VERSION"' },
      {
        name: "Stage the build",
        uses: "actions/upload-artifact@v5",
        with: {
          name: releaseArtifact,
          path: releaseDir,
          "if-no-files-found": "error",
        },
      },
    ],
  },
  smokeLinux: {
    name: "Smoke test the kado CLI on Linux",
    needs: ["plan", "build"],
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.READ },
    env: releaseEnv,
    steps: [
      releaseCheckout,
      releaseDownload,
      { name: "Smoke test on Linux", run: 'scripts/smoke-cli.sh "$VERSION"' },
    ],
  },
  smokeWindows: {
    name: "Smoke test the kado CLI on Windows",
    needs: ["plan", "build"],
    runsOn: ["windows-2025"],
    permissions: { contents: JobPermission.READ },
    env: releaseEnv,
    steps: [
      releaseCheckout,
      releaseDownload,
      { name: "Smoke test on Windows", run: "./scripts/smoke-cli.ps1 $env:VERSION" },
    ],
  },
  images: {
    name: "Build the ${{ matrix.image }} image",
    needs: ["plan"],
    runsOn: ["ubuntu-latest"],
    permissions: {
      contents: JobPermission.READ,
      packages: JobPermission.WRITE,
    },
    env: releaseEnv,
    strategy: {
      matrix: {
        domain: {
          image: ["worker", "egress"],
        },
      },
    },
    steps: [
      releaseCheckout,
      // Fargate runs the images on ARM.
      { name: "Set up QEMU", uses: "docker/setup-qemu-action@v3" },
      { name: "Set up Buildx", uses: "docker/setup-buildx-action@v3" },
      {
        name: "Log in to GHCR",
        if: "needs.plan.outputs.dry == 'false'",
        uses: "docker/login-action@v3",
        with: {
          registry: "ghcr.io",
          username: "${{ github.actor }}",
          password: "${{ secrets.GITHUB_TOKEN }}",
        },
      },
      {
        // Claude Code is under Anthropic's terms; the published worker image
        // installs it at start instead of carrying it.
        name: "Check the worker image has no Claude Code",
        if: "matrix.image == 'worker'",
        run: [
          "docker buildx build --platform linux/arm64 --load -f infra/worker/Dockerfile -t kado-worker-check .",
          "if docker run --rm --entrypoint sh kado-worker-check -c 'test -e /usr/local/lib/node_modules/@anthropic-ai || command -v claude'; then",
          '  echo "the worker image contains Claude Code" >&2',
          "  exit 1",
          "fi",
        ].join("\n"),
      },
      {
        // The dry run builds the same image and pushes nothing.
        name: "Build and push",
        run: [
          "case \"${{ matrix.image }}\" in",
          '  worker) set -- -f infra/worker/Dockerfile . ;;',
          '  egress) set -- --build-arg KADO_REFRESH="$(date -u +%G-W%V)" infra/egress ;;',
          "esac",
          'if [ "${{ needs.plan.outputs.dry }}" = false ]; then out="--push"; else out="--output=type=cacheonly"; fi',
          `docker buildx build --pull --platform linux/arm64,linux/amd64 $out \\`,
          `  --label org.opencontainers.image.source=https://github.com/openhi-foundation/kado \\`,
          `  -t ${IMAGE_PREFIX}/kado-\${{ matrix.image }}:"$VERSION" -t ${IMAGE_PREFIX}/kado-\${{ matrix.image }}:latest "$@"`,
        ].join("\n"),
      },
    ],
  },
  publish: {
    name: "Create the GitHub Release",
    needs: ["plan", "build", "smokeLinux", "smokeWindows", "images"],
    runsOn: ["ubuntu-latest"],
    permissions: { contents: JobPermission.WRITE },
    env: releaseEnv,
    steps: [
      releaseCheckout,
      releaseDownload,
      {
        // A real release carries the binaries OpenHI published, not this
        // run's rebuild: signatures differ between builds, so their
        // checksums would not match the ones people install against.
        name: "Fetch the published binaries",
        if: "needs.plan.outputs.dry == 'false'",
        run: [
          'dir="$RUNNER_TEMP/official"',
          'base="https://dist.openhi.org/kado/releases/$VERSION"',
          'mkdir -p "$dir"',
          'curl -fsSL -o "$dir/SHA256SUMS" "$base/SHA256SUMS"',
          'curl -fsSL -o "$dir/install.sh" "https://dist.openhi.org/kado/install.sh"',
          'curl -fsSL -o "$dir/install.ps1" "https://dist.openhi.org/kado/install.ps1"',
          'mkdir -p "$dir/winget"',
          'for manifest in OpenHI.Kado{,.installer,.locale.en-US}.yaml; do curl -fsSL -o "$dir/winget/$manifest" "$base/winget/$manifest"; done',
          'while read -r _ file; do curl -fsSL -o "$dir/$file" "$base/$file"; done < "$dir/SHA256SUMS"',
          'echo "KADO_RELEASE_DIR=$dir" >> "$GITHUB_ENV"',
        ].join("\n"),
      },
      {
        name: "Release",
        run: 'if [ "${{ needs.plan.outputs.dry }}" = true ]; then export DRY_RUN=1; fi; scripts/github-release.sh "$VERSION"',
        env: { GH_TOKEN: "${{ github.token }}" },
      },
    ],
  },
});
// Our deploy, release and sync workflows and the website live in projenrc/hosted.ts, which is hosted-only
// (public-paths): the public copy has no such file and defines none of them.
loadHosted(root, { BUN_VERSION, NODE_VERSION, disableChildInstall });

// The LICENSE file is the repository's; each package says the same in its package.json.
for (const project of [root, ...root.subprojects]) {
  if (project instanceof NodeProject) {
    project.package.addField("license", "MIT");
  }
}

root.synth();
