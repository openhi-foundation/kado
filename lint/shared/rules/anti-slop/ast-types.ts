export type AstNode = {
  type: string;
  start: number;
  end: number;
  name?: string;
  value?: unknown;
  raw?: string;
  literal?: AstNode;
  kind?: string;
  computed?: boolean;
  operator?: string;
  asserts?: boolean;
  prefix?: boolean;
  object?: AstNode;
  property?: AstNode;
  callee?: AstNode;
  arguments?: AstNode[];
  argument?: AstNode;
  expression?: AstNode;
  consequent?: AstNode;
  alternate?: AstNode;
  cases?: Array<{ readonly test?: AstNode; readonly consequent?: AstNode[] }>;
  properties?: AstNode[];
  params?: AstNode[];
  id?: AstNode;
  init?: AstNode | null;
  typeAnnotation?: AstNode | null;
  typeName?: AstNode;
  parameterName?: AstNode;
  constraint?: AstNode;
  typeArguments?: { params?: AstNode[] };
  typeParameters?: { params?: AstNode[] };
  exprName?: AstNode;
  qualifier?: AstNode;
  elementType?: AstNode;
  objectType?: AstNode;
  indexType?: AstNode;
  returnType?: AstNode | null;
  members?: AstNode[];
  parameters?: AstNode[];
  types?: AstNode[];
  parent?: AstNode | null;
  await?: boolean;
  body?: AstNode | AstNode[];
  block?: AstNode;
  handler?: AstNode | null;
  finalizer?: AstNode | null;
  key?: AstNode;
  quasis?: Array<{ value?: { raw?: string; cooked?: string } }>;
  expressions?: AstNode[];
  elements?: Array<AstNode | null>;
  left?: AstNode;
  right?: AstNode;
  test?: AstNode;
  exported?: AstNode;
  local?: AstNode;
  imported?: AstNode;
  specifiers?: AstNode[];
  source?: AstNode | null;
  declaration?: AstNode | null;
};

export type ScopeReference = {
  identifier: AstNode;
  resolved: ScopeVariable | null;
  isWrite: () => boolean;
  init: boolean;
};

type ScopeDefinition = {
  type: string;
  name?: AstNode;
  node: AstNode;
};

export type ScopeVariable = {
  identifiers: AstNode[];
  defs: ScopeDefinition[];
  references: ScopeReference[];
};

export type Scope = {
  set: Map<string, ScopeVariable>;
  upper: Scope | null;
  references: ScopeReference[];
};

export type SourceCode = {
  text: string;
  scopeManager: { scopes: Scope[] };
  getScope: (node: AstNode) => Scope;
  getDeclaredVariables: (node: AstNode) => ScopeVariable[];
  isGlobalReference: (node: AstNode) => boolean;
};

type RuleOption = {
  readonly allowInTypeGuards?: boolean;
  readonly scope?: "contracts" | "all-prod";
  readonly srcPattern?: string;
  readonly excludePattern?: string;
  readonly extraHandleNames?: readonly string[];
  readonly extraTypeQueryNames?: readonly string[];
  readonly sharedRegistryPaths?: readonly string[];
  readonly sharedPackagePrefixes?: readonly string[];
  readonly canonicalPackage?: string;
  readonly canonicalTypes?: readonly string[];
  readonly protectedPathPrefixes?: readonly string[];
  readonly commandFilePattern?: string;
  readonly strictSrcPattern?: string;
  readonly extraModelPrefixes?: readonly string[];
  readonly forbiddenTelemetrySymbols?: readonly string[];
  readonly forbiddenRoutePrefixes?: readonly string[];
  readonly forbiddenSchemaNames?: readonly string[];
  readonly telemetryField?: string;
  readonly syntheticIdentifiers?: readonly string[];
  readonly syntheticNumbers?: readonly number[];
  readonly extraSrcPattern?: string;
};

export type RuleContext = {
  filename?: string;
  physicalFilename?: string;
  options?: readonly RuleOption[];
  sourceCode: SourceCode;
  report: (descriptor: { node: AstNode; messageId: string; data?: Record<string, string> }) => void;
};
