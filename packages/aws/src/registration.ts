/**
 * The shape every AWS adapter follows.
 *
 * An adapter is a named factory for one cloud-agnostic interface from
 * `@kado/coordinator`. Implementations live one per module and are re-exported
 * from `src/index.ts`; a composition root (the CLI, a Lambda runtime or CDK)
 * picks the adapters an installation uses and hands them to the coordinator.
 * Importing this package has no registration side effects, and the
 * coordinator never imports it.
 */
export interface AwsAdapterRegistration<TAdapter, TOptions = undefined> {
  /** Stable id used in configuration, such as `dynamodb` or `secrets-manager`. */
  readonly id: string;
  /** Build the adapter from plain configuration. */
  create(options: TOptions): TAdapter;
}

/** Declares an adapter registration with its types checked. */
export const defineAwsAdapter = <TAdapter, TOptions = undefined>(
  registration: AwsAdapterRegistration<TAdapter, TOptions>,
): AwsAdapterRegistration<TAdapter, TOptions> => registration;
