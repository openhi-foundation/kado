/**
 * Public entry point for @kado/aws.
 *
 * Each adapter lives in its own module and is re-exported here, following the
 * convention in `./registration`. A composition root (the CLI, a Lambda
 * runtime or CDK) picks the adapters an installation uses and hands them to
 * the coordinator; importing this package has no registration side effects,
 * and the coordinator never imports it.
 */
export { defineAwsAdapter } from "./registration";

export type { AwsAdapterRegistration } from "./registration";

export {
  AwsPoolCloud,
  awsPoolCloud,
  poolConfigFromEnv,
  poolModels,
  ROLE_PATH,
  STATE_MOUNT,
  TOOLS_MOUNT,
} from "./pools";

export type { PoolCloudConfig } from "./pools";
