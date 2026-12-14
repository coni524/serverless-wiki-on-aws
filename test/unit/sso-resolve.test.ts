/**
 * How the deploy script stores the federation app client secrets, with the
 * AWS clients stubbed: the stack's outputs are given, Cognito answers with a
 * client secret, and Secrets Manager either takes the value or does not have
 * the secret yet.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { ResourceNotFoundException, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

import { resolveSso } from '../../cdk-blocks/scripts/sso-resolve.js';

const originalCwd = process.cwd();
const originalCognitoSend = CognitoIdentityProviderClient.prototype.send;
const originalSecretsSend = SecretsManagerClient.prototype.send;
let dir: string;

// The config file is read from the working directory, once per process.
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'sso-resolve-'));
  writeFileSync(
    join(dir, 'sso.config.json'),
    JSON.stringify({
      idps: [
        { name: 'sso', issuerUrl: 'https://login.example.test/tenant/v2.0', clientId: 'idp-one' },
        { name: 'onelogin', issuerUrl: 'https://sub.onelogin.test/oidc/2', clientId: 'idp-two' },
      ],
    }),
  );
  process.chdir(dir);
});

after(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
  CognitoIdentityProviderClient.prototype.send = originalCognitoSend;
  SecretsManagerClient.prototype.send = originalSecretsSend;
});

beforeEach(() => {
  for (const name of ['SSO_CLIENT_IDS', 'SSO_ISSUER_URL', 'SSO_GROUPS_CLAIM']) delete process.env[name];
});

const outputs = new Map([
  ['UserPoolIssuerUrl', 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_example'],
  ['SsoAuthClientId', 'app-client-one'],
  ['SsoAuthClientIdOnelogin', 'app-client-two'],
]);

/** Stubs both clients; `missing` names the secrets Secrets Manager does not have. */
function stubAws(missing: ReadonlySet<string>): { written: Map<string, string> } {
  const written = new Map<string, string>();
  CognitoIdentityProviderClient.prototype.send = (async (command: { input: { ClientId: string } }) => ({
    UserPoolClient: { ClientSecret: `secret-of-${command.input.ClientId}` },
  })) as unknown as typeof originalCognitoSend;
  SecretsManagerClient.prototype.send = (async (command: { input: { SecretId: string; SecretString: string } }) => {
    const { SecretId, SecretString } = command.input;
    if (missing.has(SecretId)) {
      throw new ResourceNotFoundException({ message: 'Secrets Manager cannot find the specified secret.', $metadata: {} });
    }
    written.set(SecretId, SecretString);
    return {};
  }) as unknown as typeof originalSecretsSend;
  return { written };
}

test('every secret is written, as a plain string, to the name synth checks', async () => {
  const { written } = stubAws(new Set());
  assert.strictEqual(await resolveSso('stack', outputs), true);
  assert.deepStrictEqual(
    Object.fromEntries(written),
    {
      'stack-sl-wiki-sso-app-client-secret': 'secret-of-app-client-one',
      'stack-sl-wiki-sso-app-client-secret-onelogin': 'secret-of-app-client-two',
    },
  );
});

test('a secret the stack does not have yet asks for the second pass and spares the others', async () => {
  const { written } = stubAws(new Set(['stack-sl-wiki-sso-app-client-secret']));
  assert.strictEqual(await resolveSso('stack', outputs), false);
  assert.deepStrictEqual([...written.keys()], ['stack-sl-wiki-sso-app-client-secret-onelogin']);
  // The providers stay declared through the pass that creates the secret.
  assert.deepStrictEqual(JSON.parse(process.env.SSO_CLIENT_IDS ?? '{}'), {
    sso: 'app-client-one',
    onelogin: 'app-client-two',
  });
  assert.strictEqual(process.env.SSO_ISSUER_URL, outputs.get('UserPoolIssuerUrl'));
});

test('any other write failure stops the deploy and says to run it again', async () => {
  stubAws(new Set());
  SecretsManagerClient.prototype.send = (async () => {
    throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
  }) as unknown as typeof originalSecretsSend;
  await assert.rejects(resolveSso('stack', outputs), /Re-run the deploy/);
});
