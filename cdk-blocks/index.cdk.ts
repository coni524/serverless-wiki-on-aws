import * as cdk from 'aws-cdk-lib';
import { RemovalPolicies, Mixins } from 'aws-cdk-lib';

import {
  Hosting,
  BlocksStack,
  BlocksPresets,
  SandboxDisableDeletionProtection,
  isSandboxContext,
  registerConfig,
} from 'aws-cdk-blocks/cdk';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { getStackName } from 'aws-cdk-blocks/scripts';

import {
  ssoCallbackOriginsFromConfig,
  ssoIdpEntries,
  ssoLogicalSuffix,
  ssoAppClientSecretName,
  ssoProvidersJson,
  ssoSecretName,
} from './sso-config.js';
import { loadEntryGuardConfig } from './entry-guard-config.js';
import { createFrontDoorWebAcl, lockApiToFrontDoor } from './entry-guard.js';
import { addBackendMonitoring } from './monitoring.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = new cdk.App();

// The same check the blocks use, so the stack name and preset chosen here can
// never disagree with `getDeploymentType()` (which also accepts a boolean).
const sandboxMode = isSandboxContext(app);
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();

const stackName = getStackName({ sandbox: sandboxMode, projectRoot });

// The account and the region are needed at synth: the hosted sign-in domain
// below is named after a digest of the account, the search grants name the
// embedding model's ARN in the region, and the stack is pinned to both so that
// Hosting can place its CloudFront alarm in a us-east-1 companion stack.
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
if (!account || !region) {
  throw new Error(
    'The stack needs CDK_DEFAULT_ACCOUNT and CDK_DEFAULT_REGION. ' +
      'Deploy through `pnpm run sandbox` / `pnpm run deploy` with AWS credentials.',
  );
}

// ─── External identity providers: the configured entries ─────────────────────
// Parsed once, before the backend import below, because `federation.ts` runs
// during that import and reads `SSO_PROVIDERS` to declare one sign-in provider
// per entry. The registration of each IdP on the pool sits further down,
// beside the pool it registers on.
const ssoEntries = ssoIdpEntries({ sandbox: sandboxMode });
if (ssoEntries.length > 0) {
  process.env.SSO_PROVIDERS = ssoProvidersJson(ssoEntries);
} else {
  // With no entries, nothing the deploy scripts resolve is in play, so values
  // left in the shell are dropped: the runtime's fallback would otherwise read
  // a stray `SSO_ISSUER_URL` as one provider and declare a billed `Secret` for
  // an IdP the file does not name.
  for (const name of ['SSO_PROVIDERS', 'SSO_ISSUER_URL', 'SSO_CLIENT_IDS']) delete process.env[name];
}

// ─── Entry guard: who may reach the front door ───────────────────────────────
// Optional, from `entry-guard.config.json` (tracked, never published); with no
// file nothing below is created. Never in a sandbox: it has no CloudFront, and
// the local frontend calls the API stage directly, which the guard would refuse.
// The CloudFront web ACL has to live in us-east-1, so it gets a companion stack
// there, and the application stack reads its ARN across regions.
const entryGuard = sandboxMode ? null : loadEntryGuardConfig();
// Said out loud on every synth: a missing file removes a deployed guard, and
// that should not go unnoticed.
console.log(
  `[sl-wiki] entry guard: ${sandboxMode ? 'off (sandbox)' : (entryGuard?.mode ?? 'off (no entry-guard.config.json)')}`,
);
const frontDoorWebAcl = entryGuard
  ? createFrontDoorWebAcl(
      new cdk.Stack(app, `${stackName}-entry-guard`, {
        env: { account, region: 'us-east-1' },
        crossRegionReferences: true,
        description: 'sl-wiki entry guard: the CloudFront web ACL',
      }),
      entryGuard,
    )
  : null;

// Stack-wide defaults every block reads unless it sets its own option. The
// production preset retains stateful resources and turns on deletion protection
// and DynamoDB point-in-time recovery; the sandbox preset tears down cleanly and
// lets a localhost frontend reach the deployed API.
export const blocksStack = await BlocksStack.create(app, stackName, {
  env: { account, region },
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production,
  ...(frontDoorWebAcl ? { crossRegionReferences: true } : {}),
});

// The backend module is imported by two computes: the Lambda handler, and the
// AgentCore Runtime the Agent block runs the assistant's loop and tools on.
// Both load the stack's config into `process.env` before importing it, but the
// runtime loads it once, when it starts, and keeps that state for every later
// session. The runtime is created or updated before the config file is
// written (the file carries the runtime's ARN). The framework now copes with a
// runtime that starts before any config file exists, but not with one that
// starts during an update and reads the previous file: that runtime keeps the
// previous values for as long as it lives. A value the backend reads is
// therefore registered as config for the Lambda and also written straight into
// the runtime's environment, which an update does replace.
//
// The block exposes no handle to the runtime and no way to add to its
// environment, so the resource is found by walking the tree and the variables
// are written as property overrides. Matched by CloudFormation type and
// exhaustively: if a future version of the block stops creating exactly one
// runtime, the synth fails here instead of deploying a runtime whose tools
// silently run without their settings.
const agentRuntimes = blocksStack.node
  .findAll()
  .filter(
    (node): node is cdk.CfnResource =>
      node instanceof cdk.CfnResource && node.cfnResourceType === 'AWS::BedrockAgentCore::Runtime',
  );
if (agentRuntimes.length !== 1) {
  throw new Error(
    `Expected exactly one AgentCore Runtime for the assistant, found ${agentRuntimes.length}.`,
  );
}
const agentRuntime = agentRuntimes[0]!;

function setBackendEnv(name: string, value: string): void {
  registerConfig(blocksStack, name, value);
  agentRuntime.addPropertyOverride(`EnvironmentVariables.${name}`, value);
}

if (sandboxMode) {
  // Make all resources deletable so sandbox:destroy can clean up the entire stack.
  // This overrides removal policies and deletion protection (e.g. RDS) for every
  // resource in the stack, including any you add below.
  // Remove these lines if you want to manage teardown behavior yourself.
  RemovalPolicies.of(blocksStack).destroy();
  Mixins.of(blocksStack).apply(new SandboxDisableDeletionProtection());
}

// ─── Search index ────────────────────────────────────────────────────────────
// Page text lives in one Amazon S3 Vectors index, searched with its hybrid
// search (vector + BM25 full text in one `QueryVectors`). See `search-index.ts`.
// No Building Block covers S3 Vectors directly, so the bucket and index are
// declared here with the CloudFormation resources.
//
// The index must be in ENHANCED mode for full-text search. CloudFormation has
// no property for the mode; a vector bucket created after 2026-09-30 makes its
// indexes ENHANCED by default, which a newly created bucket here always is.
const vectorBucket = new cdk.aws_s3vectors.CfnVectorBucket(blocksStack, 'SearchVectors', {});
const searchIndex = new cdk.aws_s3vectors.CfnIndex(blocksStack, 'SearchIndex', {
  vectorBucketArn: vectorBucket.attrVectorBucketArn,
  dataType: 'float32',
  // Titan Text Embeddings V2 at 1,024 dimensions (`EMBEDDING_DIMENSION`).
  dimension: 1024,
  distanceMetric: 'cosine',
  metadataConfiguration: {
    // Full-text fields only; not usable in filters. Fixed at creation.
    nonFilterableMetadataKeys: ['title', 'body'],
  },
});
// The full-text fields, with the Japanese analyzer. Written as an override
// because the installed CDK's L1 types predate the property; CloudFormation
// accepts it and updates it in place.
searchIndex.addPropertyOverride('MetadataConfiguration.TextSearchConfigurations', [
  { MetadataKey: 'title', Language: 'ja' },
  { MetadataKey: 'body', Language: 'ja' },
]);
// The CDK's bundled schema predates the property too, so synth prints a
// "TextSearchConfigurations was unexpected" warning; the CloudFormation
// registry schema accepts it.
for (const resource of [vectorBucket, searchIndex]) {
  // Retained outside a sandbox, like the content bucket: the index can be
  // rebuilt from the pages (`pnpm run reindex`), but losing it silently
  // would empty search until then.
  resource.applyRemovalPolicy(sandboxMode ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN);
}

// The handler and the assistant's AgentCore Runtime run as the same shared
// role, so this one grant serves both. `GetVectors` is needed beside
// `QueryVectors` for full-text queries and returned metadata.
blocksStack.executionRole.addToPrincipalPolicy(
  new cdk.aws_iam.PolicyStatement({
    actions: [
      's3vectors:PutVectors',
      's3vectors:DeleteVectors',
      's3vectors:GetVectors',
      's3vectors:QueryVectors',
    ],
    resources: [searchIndex.attrIndexArn],
  }),
);
blocksStack.executionRole.addToPrincipalPolicy(
  new cdk.aws_iam.PolicyStatement({
    actions: ['bedrock:InvokeModel'],
    resources: [`arn:aws:bedrock:${region}::foundation-model/amazon.titan-embed-text-v2:0`],
  }),
);
setBackendEnv('SEARCH_INDEX_ARN', searchIndex.attrIndexArn);

// ─── Conversation model ──────────────────────────────────────────────────────
// The Agent block resolves its model where it runs, not where it is synthesized:
// the CDK side provisions the tables, bucket, AgentCore Runtime and WebSocket and
// never looks at `model`, while the runtime constructor picks it up from the
// config built during the backend's own import. So `AI_MODEL_ID` has to reach
// both computes that import it (see `setBackendEnv`) —
// reading it at synth alone would leave every deploy on the default, silently,
// no matter what the operator passed.
const modelId = process.env.AI_MODEL_ID;
if (modelId !== undefined && modelId !== '') {
  setBackendEnv('AI_MODEL_ID', modelId);
}

// ─── External identity provider: what the runtime reads ──────────────────────
// `federation.ts` reads these when it decides whether to declare an OIDC
// provider, and that decision is made twice: once here during synth, which is
// what creates the sign-in routes, and once in the Lambda, which is what serves
// them. Both readings must agree, so whatever the deploy script resolved is
// forwarded into the function's environment. `SSO_ISSUER_URL` names this
// stack's own user pool — the deploy scripts derive it from the pool id — and
// the registration that puts the external IdP behind that pool sits further
// down, beside the pool it registers on.
//
// The federation clients' ids are here too (`SSO_CLIENT_IDS`): the block takes
// a client id as a plain string when the provider is declared, and an id is not
// a secret. The clients' secrets are not here. They live in Secrets Manager
// as `Secret`s the runtime resolves (`federation.ts`). A new value reaches
// execution environments that start after it is written; one that already
// read the old value keeps it for as long as it lives.
for (const name of [
  'SSO_ISSUER_URL',
  'SSO_PROVIDERS',
  'SSO_CLIENT_IDS',
  'SSO_GROUPS_CLAIM',
  'SSO_SCOPES',
]) {
  const value = process.env[name];
  if (value !== undefined && value.trim() !== '') {
    setBackendEnv(name, value.trim());
  }
}

// `SSO_STUB` is deliberately not forwarded, and must never be. It stands up an
// in-process identity provider that approves sign-ins without authenticating
// anybody — a way in for whoever can reach it. `federation.ts` refuses it
// inside Lambda as well; this is the other half of the same rule, placed where
// somebody adding a variable to the loop above would have to read it.

// ─── MCP server: the Cognito OAuth surface ───────────────────────────────────
// The MCP server itself is a `RawRoute` on this same Lambda and needs nothing
// here. What it does need is a user pool that can act as an OAuth authorization
// server, and the `Auth` block deliberately builds one that cannot: with no
// provider federating through the pool, its app client has OAuth turned off
// and it creates no sign-in domain, because the block hands the browser an
// opaque session cookie rather than Cognito's tokens.
// None of that is undone below — a second app client is added alongside, for
// external AI clients only.
//
// The pool is found by walking the tree, as the runtime above is. Reaching it
// through the block would mean importing `resources.ts` here, and that import
// resolves to the block's *runtime* class under `tsc --noEmit` (the CDK class
// is behind an export condition the type check does not apply), so the handle
// would not type. The `sso` block in `federation.ts` has no pool of its own
// (`store: 'builtin'`), so the password block's pool is the only one.
// Matched exhaustively rather than by first hit: a second pool appearing in the
// tree later would otherwise get the OAuth surface silently, and which one it
// landed on would be an accident of construction order.
const userPools = blocksStack.node
  .findAll()
  .filter((node): node is cdk.aws_cognito.UserPool => node instanceof cdk.aws_cognito.UserPool);
if (userPools.length !== 1) {
  throw new Error(
    `Expected exactly one Cognito user pool for the MCP OAuth surface, found ${userPools.length}.`,
  );
}
const userPool = userPools[0]!;

/**
 * The loopback port the MCP client is redirected back to after sign-in.
 *
 * Fixed, because Cognito matches redirect URIs exactly and they are registered
 * at deploy time; a client picking a random port would never match. This is the
 * value the operator passes as `--callback-port`.
 */
const MCP_CALLBACK_PORT = 33418;

// The prefix of the hosted sign-in domain, `<prefix>.auth.<region>.amazoncognito.com`.
//
// That name space is shared by every AWS account in the region, so the stack
// name alone is not enough — `sl-wiki-…` is exactly the kind of name another
// account would also pick, and the collision surfaces as a deploy failure. A
// short digest of the account id disambiguates it. The digest, not the account
// id itself: the prefix is visible in the sign-in URL every user sees, and this
// repository is public (`CLAUDE.md`).
//
// Cognito also reserves `aws`, `amazon` and `cognito` anywhere in the prefix —
// the same class of naming trap that failed this project's first deploy, so it
// is refused here, at synth, rather than as a deploy error twenty minutes in.
const accountDigest = createHash('sha256').update(account).digest('hex').slice(0, 8);
const mcpDomainPrefix = `${stackName}-${accountDigest}`
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 63);
for (const reserved of ['aws', 'amazon', 'cognito']) {
  if (mcpDomainPrefix.includes(reserved)) {
    throw new Error(
      `The Cognito sign-in domain prefix "${mcpDomainPrefix}" contains the reserved word ` +
        `"${reserved}". Rename the stack (\`.cdk-blocks/config.json\`) or the sandbox id.`,
    );
  }
}
const mcpDomain = userPool.addDomain('McpSignInDomain', {
  // The classic hosted UI, not managed login. Managed login additionally needs a
  // branding style resource and an `essentials` feature plan; the sign-in screen
  // is not what this decision is about, so the version that works on any plan
  // with no extra resource is the one used.
  cognitoDomain: { domainPrefix: mcpDomainPrefix },
});
// One domain, two doors. Besides the MCP OAuth flow it is named for, this
// domain is what the pool's OIDC discovery document publishes as its
// authorization and token endpoints — which is what lets the `sso` block in
// `federation.ts` point at the pool as an ordinary OIDC issuer. The external
// IdP registration below rides on it too: the IdP redirects back to
// `<domain>/oauth2/idpresponse`.

// ─── External identity provider: registration on the pool ───────────────────
// The company IdP — Entra, Okta, OneLogin — is registered *on the pool*, not
// talked to by the application. Sign-in flows browser → pool hosted UI → IdP →
// back to the pool (which creates the federated account as a pool user) → the
// `sso` block's callback. That is what makes a federated user a Cognito user: MCP
// Bearer auth works for them unchanged, and every identifier is the pool's
// `sub`.
//
// Everything here describes the IdP's shape and is deploy-time, like
// `SSO_ISSUER_URL` above. The one secret — the IdP's client secret — never
// touches the template: CloudFormation resolves it at deploy through a
// dynamic reference, so the operator writes it once and no file ever carries
// it. Secrets Manager, not an `ssm-secure` reference, because CloudFormation
// only honours `ssm-secure` on a short list of
// resources that does not include `UserPoolIdentityProvider` — it would store
// the literal `{{resolve:...}}` text as the client secret and fail only at
// sign-in. A `secretsmanager` reference works in any property, at the cost of
// one $0.40/month secret that exists only while SSO does.
// One registration and one app client per entry. The client is what keeps the
// hosted UI from drawing its chooser: a client whose
// `supportedIdentityProviders` names a single IdP forwards straight to it, so
// each provider gets a client of its own and every sign-in goes direct. The
// entries came from `ssoIdpEntries()` above; the primary entry keeps the
// logical ids, names and outputs of the single-IdP days, which is what lets a
// running deployment take this change with an empty diff.
const ssoRegistrations = ssoEntries.map((entry) => {
  const suffix = ssoLogicalSuffix(entry);
  const idp = new cdk.aws_cognito.UserPoolIdentityProviderOidc(blocksStack, `SsoIdp${suffix}`, {
    userPool,
    // The registration name becomes part of federated usernames
    // (`<name>_<sub>`), so changing it later orphans every federated account —
    // pick once.
    name: entry.registrationName,
    clientId: entry.clientId,
    // The secret name shares the `<stack>-sl-wiki-` prefix of the app client
    // secrets `federation.ts` declares, so the operator finds all of a stack's
    // SSO secrets by one prefix. Not a `Secret` block itself: the operator
    // creates it, and only CloudFormation reads it, never the runtime.
    clientSecret: `{{resolve:secretsmanager:${ssoSecretName(entry, stackName)}}}`,
    issuerUrl: entry.issuerUrl,
    scopes: entry.scopes,
    attributeMapping: {
      // Email is the pool's sign-in identifier and display address, so the
      // federated account must carry one from its first sign-in.
      email: cdk.aws_cognito.ProviderAttribute.other('email'),
      custom: {
        // Whatever the IdP calls its group claim, it lands in the one custom
        // attribute the runtime reads — the per-IdP difference ends here.
        'custom:groups': cdk.aws_cognito.ProviderAttribute.other(entry.groupsClaim),
      },
    },
  });

  // The app client the `sso` block signs this entry's users in through.
  // Confidential (`generateSecret`) because the pool's token endpoint refuses
  // public clients with no PKCE, and the block is a server-side caller that
  // can hold a secret — the deploy script reads the client's id back from the
  // stack outputs (`SSO_CLIENT_IDS`) and its generated secret from Cognito,
  // which it writes into the entry's `Secret` the runtime resolves.
  //
  // `supportedIdentityProviders` names only this entry's IdP, deliberately
  // omitting `COGNITO`: password accounts keep signing in through the app's
  // own form (the `auth` block), never this client.
  //
  // The callback is the block's default `redirects.callbackPath`. The
  // framework also still answers the previous `/aws-blocks/` prefix, but the
  // block sends the new path as its `redirect_uri`, and Cognito matches
  // redirect URIs exactly, so the new path is the one registered.
  const callbackUrls = sandboxMode
    ? // The sandbox front door: the frontend runs on localhost and proxies
      // `/cdk-blocks/*` to the deployed API, so this is the origin the
      // callback comes back to.
      ['http://localhost:3000/cdk-blocks/auth/callback']
    : ssoCallbackOrigins().map((origin) => `${origin}/cdk-blocks/auth/callback`);
  const client = userPool.addClient(`SsoAuthClient${suffix}`, {
    userPoolClientName: entry.primary ? 'sl-wiki-sso' : `sl-wiki-sso-${entry.providerName}`,
    generateSecret: true,
    authFlows: {
      user: false,
      userPassword: false,
      userSrp: false,
      custom: false,
      adminUserPassword: false,
    },
    oAuth: {
      flows: { authorizationCodeGrant: true },
      scopes: [
        cdk.aws_cognito.OAuthScope.OPENID,
        cdk.aws_cognito.OAuthScope.EMAIL,
        cdk.aws_cognito.OAuthScope.PROFILE,
      ],
      callbackUrls,
    },
    supportedIdentityProviders: [
      cdk.aws_cognito.UserPoolClientIdentityProvider.custom(entry.registrationName),
    ],
    preventUserExistenceErrors: true,
    enableTokenRevocation: true,
    accessTokenValidity: cdk.Duration.hours(1),
    // Matches the `sso` block's 30-day session horizon — a refresh token that
    // outlives the session it serves would just be an unusable credential.
    refreshTokenValidity: cdk.Duration.days(30),
  });
  // `custom()` above is a plain string to CloudFormation, so nothing tells it
  // the client needs the IdP to exist first. Without this the first deploy
  // races and fails on "provider does not exist".
  client.node.addDependency(idp);
  return { entry, idp, client, suffix };
});

// The deploy script writes each federation app client's secret to the name
// `ssoAppClientSecretName` derives, while `federation.ts` leaves the name to
// the block's default. Checked here, against what the stack actually creates,
// so that a block update which changed the default fails this synth rather
// than letting the deploy write a secret the runtime never reads.
const secretNames = new Set(
  blocksStack.node
    .findAll()
    .filter(
      (node): node is cdk.CfnResource =>
        cdk.CfnResource.isCfnResource(node) && node.cfnResourceType === 'AWS::SecretsManager::Secret',
    )
    .map((secret) => (secret as cdk.aws_secretsmanager.CfnSecret).name),
);
for (const { entry } of ssoRegistrations) {
  const name = ssoAppClientSecretName({ name: entry.providerName, primary: entry.primary }, stackName);
  if (!secretNames.has(name)) {
    throw new Error(
      `Expected a Secrets Manager secret named ${name} for the ${entry.providerName} federation app client, found none.`,
    );
  }
}

/**
 * The origins whose `/cdk-blocks/auth/callback` the pool may redirect back to.
 *
 * Cognito matches redirect URIs exactly, so the deployed origin must be known
 * at synth. The deploy script resolves it from the running stack (the same
 * lookup that fills `MCP_PUBLIC_ORIGIN`), and the file's `callbackOrigins`
 * exists for the case the lookup cannot serve — a custom domain in front, or
 * a developer registering `http://localhost:3000` to run the flow locally.
 */
function ssoCallbackOrigins(): string[] {
  const explicit = ssoCallbackOriginsFromConfig();
  if (explicit.length > 0) return explicit;
  const resolved = (process.env.MCP_PUBLIC_ORIGIN ?? '').trim().replace(/\/+$/, '');
  if (resolved !== '') return [resolved];
  throw new Error(
    'SSO is configured (sso.config.json) but no callback origin is known. The deploy script ' +
      'resolves one from the running stack; deploying a brand-new stack with SSO in the same ' +
      'command is the one case it cannot serve. Deploy once with the idps emptied, then again ' +
      'with them — or set callbackOrigins in sso.config.json explicitly.',
  );
}

const mcpReadScope = new cdk.aws_cognito.ResourceServerScope({
  scopeName: 'read',
  scopeDescription: 'Search the Wiki and read pages',
});
const mcpWriteScope = new cdk.aws_cognito.ResourceServerScope({
  scopeName: 'write',
  scopeDescription: 'Create, update and delete pages',
});
// `slwiki` is the audience half of the token check: Cognito access tokens carry
// no `aud`, so the pair (`client_id`, `scope`) is what tells the server a token
// was issued for it and not for something else on the same pool.
const mcpResourceServer = userPool.addResourceServer('McpResourceServer', {
  identifier: 'slwiki',
  userPoolResourceServerName: 'sl-wiki MCP',
  scopes: [mcpReadScope, mcpWriteScope],
});

// A public client: no secret, authorization code with PKCE, and no direct
// authentication flow — the only way to a token is through the browser and the
// pool's own sign-in screen.
//
// Every flow has to be named and refused explicitly. Leaving `authFlows` out
// emits no `ExplicitAuthFlows` at all, and Cognito's own default for that is
// SRP and custom-challenge authentication *enabled* — the opposite of what the
// sentence above claims. Spelling them out is what makes it true.
const mcpClient = userPool.addClient('McpClient', {
  userPoolClientName: 'sl-wiki-mcp',
  generateSecret: false,
  authFlows: {
    user: false,
    userPassword: false,
    userSrp: false,
    custom: false,
    adminUserPassword: false,
  },
  oAuth: {
    flows: { authorizationCodeGrant: true },
    scopes: [
      cdk.aws_cognito.OAuthScope.resourceServer(mcpResourceServer, mcpReadScope),
      cdk.aws_cognito.OAuthScope.resourceServer(mcpResourceServer, mcpWriteScope),
    ],
    // Both spellings of loopback are registered because RFC 8252 tells a
    // native client to accept either, and which one it builds is not ours to
    // choose.
    callbackUrls: [
      `http://localhost:${MCP_CALLBACK_PORT}/callback`,
      `http://127.0.0.1:${MCP_CALLBACK_PORT}/callback`,
      // claude.ai's custom connectors, registered as "Use your own OAuth
      // client" with this client's id and no secret. Cognito's dynamic client
      // registration and client id metadata documents are not turned on.
      'https://claude.ai/api/mcp/auth_callback',
    ],
  },
  // Named explicitly rather than left to CDK's auto-detection, whose answer
  // depends on construct order. `COGNITO` serves password accounts; the
  // external IdP entries are what let a federated user authorize an MCP client
  // at the same hosted screen. With more than one entry the hosted UI draws
  // its chooser here — accepted, because MCP sign-in runs on the classic
  // hosted UI anyway and the chooser is the only way to say which IdP.
  supportedIdentityProviders: [
    cdk.aws_cognito.UserPoolClientIdentityProvider.COGNITO,
    ...ssoRegistrations.map(({ entry }) =>
      cdk.aws_cognito.UserPoolClientIdentityProvider.custom(entry.registrationName),
    ),
  ],
  preventUserExistenceErrors: true,
  enableTokenRevocation: true,
  accessTokenValidity: cdk.Duration.hours(1),
  refreshTokenValidity: cdk.Duration.days(30),
});
for (const { idp } of ssoRegistrations) mcpClient.node.addDependency(idp);

setBackendEnv('MCP_USER_POOL_ID', userPool.userPoolId);
setBackendEnv('MCP_CLIENT_ID', mcpClient.userPoolClientId);
setBackendEnv('MCP_AUTH_DOMAIN', mcpDomain.baseUrl());

// The bearer door reads a federated account's IdP groups back from the pool
// (`bearer-auth.ts`), because an access token does not carry them. Read-only,
// and only on this pool. The role is shared with the assistant's AgentCore
// Runtime, which therefore holds the same read; nothing there calls it.
blocksStack.executionRole.addToPrincipalPolicy(
  new cdk.aws_iam.PolicyStatement({
    actions: ['cognito-idp:AdminGetUser'],
    resources: [userPool.userPoolArn],
  }),
);

// A passkey unlocked with the device's fingerprint, face or PIN counts as the
// second factor, so a pool that requires MFA still lets it in alone. This is
// not optional: Cognito refuses a pool that requires MFA, offers passkeys as a
// first factor and counts them as a single factor. The auth block configures
// the relying party but has no option for this, nor has the CDK `UserPool`; the
// CloudFormation property is the pool's own setting, set here as is. It needs
// the Essentials feature plan, which the pool is on.
//
// Read off the pool rather than recomputed: the block sets the relying party
// exactly when `resources.ts` turned passkeys on, so the two cannot disagree.
const cfnUserPool = userPool.node.defaultChild as cdk.aws_cognito.CfnUserPool;
if (cfnUserPool.webAuthnRelyingPartyId !== undefined) {
  cfnUserPool.webAuthnFactorConfiguration = 'MULTI_FACTOR_WITH_USER_VERIFICATION';
}

// The address clients actually reach, stated rather than inferred (see
// `PUBLIC_ORIGIN` in `bearer-auth.ts`). Behind the CloudFront door `Hosting`
// creates, the request already carries the address the client called; what it
// cannot carry is a domain put in front of the distribution by anything else,
// and without the right address the OAuth metadata names an endpoint nobody
// connected to. It cannot be read off the distribution here: that would make
// the Lambda depend on the distribution which depends on the API which depends
// on the Lambda.
const publicOrigin = process.env.MCP_PUBLIC_ORIGIN;
if (publicOrigin !== undefined && publicOrigin !== '') {
  setBackendEnv('MCP_PUBLIC_ORIGIN', publicOrigin);
} else if (!sandboxMode) {
  // Not fatal: the rest of the Wiki works, and on the first deploy this is
  // expected — the distribution does not exist yet, and `scripts/deploy.ts`
  // deploys a second time with the address as soon as it does. Only MCP
  // discovery is affected, and it fails in a way that is hard to read
  // backwards, so it is called out here.
  console.warn(
    '[sl-wiki] MCP_PUBLIC_ORIGIN is not set. Until it is, the MCP OAuth metadata names the API ' +
      'Gateway URL rather than the CloudFront/custom domain, and MCP clients fail to connect. ' +
      'On the first deploy `pnpm run deploy` fills this in on its own second pass; for a custom ' +
      'domain, re-deploy with MCP_PUBLIC_ORIGIN=https://<your domain>.',
  );
}

// The client id and the domain prefix differ per deployment and must not be
// committed (`CLAUDE.md`), so the registration command is assembled from the
// deploy output rather than written down anywhere.
new cdk.CfnOutput(blocksStack, 'McpClientId', {
  value: mcpClient.userPoolClientId,
  description: 'client_id to pass to an MCP client as --client-id',
});
new cdk.CfnOutput(blocksStack, 'McpSignInDomain', {
  value: mcpDomain.baseUrl(),
  description: 'Cognito hosted sign-in domain backing the MCP OAuth flow',
});
new cdk.CfnOutput(blocksStack, 'McpCallbackPort', {
  value: String(MCP_CALLBACK_PORT),
  description: 'Loopback port to pass to an MCP client as --callback-port',
});

// Unconditional, though only federation reads it: the deploy script derives
// `SSO_ISSUER_URL` from this output *before* the SSO-enabling deploy runs, so
// it has to be on the stack already by the time an operator turns SSO on.
new cdk.CfnOutput(blocksStack, 'UserPoolIssuerUrl', {
  value: userPool.userPoolProviderUrl,
  description: 'The pool as an OIDC issuer — what the deploy script sets SSO_ISSUER_URL to',
});
for (const { entry, client, suffix } of ssoRegistrations) {
  new cdk.CfnOutput(blocksStack, `SsoAuthClientId${suffix}`, {
    value: client.userPoolClientId,
    description: `Federation app client (${entry.providerName}) — the deploy script stores its secret in Secrets Manager`,
  });
}
if (ssoRegistrations.length > 0) {
  // One value for every IdP: the redirect target is the pool, not the entry.
  new cdk.CfnOutput(blocksStack, 'SsoIdpRedirectUri', {
    value: `${mcpDomain.baseUrl()}/oauth2/idpresponse`,
    description: 'Redirect URI to register at the external IdP',
  });
}

// Add static site hosting only when deploying (not in sandbox mode)
if (!sandboxMode) {
  const hosting = new Hosting(blocksStack, 'Hosting', {
    root: join(__dirname, '..'),
    buildCommand: 'pnpm run build',
    buildOutputDir: 'dist',
    api: blocksStack,
    // A web ACL of our own: `webAclArn` takes precedence over `enabled`, so the
    // block creates none of its own (which would fail outside us-east-1).
    ...(frontDoorWebAcl
      ? { frontDoor: { features: { waf: { enabled: true, webAclArn: frontDoorWebAcl.webAclArn } } } }
      : {}),
  });
  if (entryGuard) lockApiToFrontDoor(blocksStack, hosting.distribution, entryGuard);
  // Monitoring stays at the block's default (on). CloudFront publishes its
  // metrics only in us-east-1, so the block puts the 5xx alarm and its topic in
  // a companion stack there, which is why the stack above names its account and
  // region. The topic is subscribed out of band, once, using the stack output
  // `MonitoringTopicArnUsEast1`: an address written here would be published,
  // and the subscription outlives later deploys of the unchanged topic. The
  // synth keeps warning that the topic has no subscriber, as the block cannot
  // see one made out of band.
  //
  // The block also creates a topic in this region, with no alarm of its own on
  // it. The backend's alarms and the Bedrock budget go there (see
  // `monitoring.ts`); it is subscribed out of band too, from the topic ARN the
  // block outputs as `HostingMonitoringTopicArn…`.
  const regionalTopics = (hosting.monitoring?.alarmTopics ?? []).filter(
    (topic) => cdk.Stack.of(topic) === blocksStack,
  );
  if (regionalTopics.length !== 1) {
    throw new Error(`Expected exactly one Hosting alarm topic in the stack's region, found ${regionalTopics.length}.`);
  }
  addBackendMonitoring(blocksStack, { topic: regionalTopics[0]! });
}