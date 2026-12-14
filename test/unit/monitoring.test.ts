/**
 * The backend alarms, synthesized on a small stand-in for the application
 * stack: the handler function with the log group the stack
 * exposes, two background jobs' dead-letter queues, and an encrypted alarm
 * topic like the one Hosting creates.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { addBackendMonitoring, SEARCH_SYNC_ENQUEUE_FAILED } from '../../cdk-blocks/monitoring.js';

// Region only: a twelve-digit account id would trip the commit hook's patterns.
const env = { region: 'ap-northeast-1' };

function standIn(options: { extraHandler?: boolean } = {}): cdk.Stack & {
  handlerLogGroup: cdk.aws_logs.ILogGroup;
} {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'App', { env });
  const handlerLogGroup = new cdk.aws_logs.LogGroup(stack, 'HandlerLogs');
  const handler = (id: string) =>
    new cdk.aws_lambda.Function(stack, id, {
      runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: cdk.aws_lambda.Code.fromInline('exports.handler = async () => {};'),
      logGroup: handlerLogGroup,
    });
  handler('Handler');
  if (options.extraHandler) handler('Another');
  // Another function, with its own log group, that the alarms must leave alone.
  new cdk.aws_lambda.Function(stack, 'Unrelated', {
    runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
    handler: 'index.handler',
    code: cdk.aws_lambda.Code.fromInline('exports.handler = async () => {};'),
  });
  for (const job of ['search-index', 'reclaim']) {
    // As AsyncJob does it: the job's construct holds `queue` and `dlq`.
    const parent = new Construct(stack, job);
    const dlq = new cdk.aws_sqs.Queue(parent, 'dlq');
    new cdk.aws_sqs.Queue(parent, 'queue', { deadLetterQueue: { queue: dlq, maxReceiveCount: 3 } });
  }
  return Object.assign(stack, { handlerLogGroup });
}

function alarmTopic(stack: cdk.Stack): cdk.aws_sns.Topic {
  return new cdk.aws_sns.Topic(stack, 'AlarmTopic', { masterKey: new cdk.aws_kms.Key(stack, 'AlarmTopicKey') });
}

test('every alarm notifies the given topic', () => {
  const stack = standIn();
  const topic = alarmTopic(stack);
  const alarms = addBackendMonitoring(stack, { topic });
  const template = Template.fromStack(stack);

  // Handler errors and throttles, RPC 5xx, two dead-letter queues, and the
  // search sync enqueue failures.
  assert.strictEqual(alarms.length, 6);
  template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
  template.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', { Namespace: 'AWS/ApiGateway' }, 0);
  template.allResourcesProperties('AWS::CloudWatch::Alarm', {
    AlarmActions: [{ Ref: stack.getLogicalId(topic.node.defaultChild as cdk.CfnElement) }],
    TreatMissingData: 'notBreaching',
    Threshold: 1,
  });
});

test('the handler alarms watch the function that writes to the handler log group', () => {
  const stack = standIn();
  addBackendMonitoring(stack, { topic: alarmTopic(stack) });
  const template = Template.fromStack(stack);
  const handlerRef = { Ref: Match.stringLikeRegexp('^Handler') };
  for (const metricName of ['Errors', 'Throttles']) {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/Lambda',
      MetricName: metricName,
      Dimensions: [{ Name: 'FunctionName', Value: handlerRef }],
    });
  }
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Namespace: 'CDKBlocks',
    MetricName: 'RpcErrors',
    Dimensions: [
      { Name: 'FunctionName', Value: handlerRef },
      { Name: 'StatusClass', Value: '5xx' },
    ],
  });
});

test('finding the handler adds nothing to the other functions', () => {
  const stack = standIn();
  addBackendMonitoring(stack, { topic: alarmTopic(stack) });
  // The `logGroup` getter of a function without one creates a log retention
  // custom resource; the lookup must not call it.
  Template.fromStack(stack).resourceCountIs('Custom::LogRetention', 0);
});

test('synth fails rather than guess when the handler cannot be told apart', () => {
  const stack = standIn({ extraHandler: true });
  assert.throws(() => addBackendMonitoring(stack, { topic: alarmTopic(stack) }), /exactly one handler function/);
});

test('the topic keeps admitting CloudWatch once Budgets is added to its policy', () => {
  const stack = standIn();
  addBackendMonitoring(stack, { topic: alarmTopic(stack) });
  const template = Template.fromStack(stack);
  template.hasResourceProperties('AWS::SNS::TopicPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({ Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: 'sns:Publish' }),
        Match.objectLike({ Principal: { Service: 'budgets.amazonaws.com' }, Action: 'sns:Publish' }),
      ]),
    },
  });
  // Every service statement, in the topic policy and the key policy, is
  // pinned to this account and to the service's own resources.
  const serviceStatements = [
    ...Object.values(template.findResources('AWS::SNS::TopicPolicy')).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement,
    ),
    ...Object.values(template.findResources('AWS::KMS::Key')).flatMap((key) => key.Properties.KeyPolicy.Statement),
  ].filter((statement) => statement.Principal?.Service);
  assert.deepStrictEqual(
    serviceStatements.map((statement) => statement.Principal.Service).sort(),
    ['budgets.amazonaws.com', 'budgets.amazonaws.com', 'cloudwatch.amazonaws.com'],
  );
  for (const statement of serviceStatements) {
    assert.ok(statement.Condition?.StringEquals?.['aws:SourceAccount'], JSON.stringify(statement));
    assert.ok(statement.Condition?.ArnLike?.['aws:SourceArn'], JSON.stringify(statement));
  }
});

test('the budget covers the Bedrock services and waits for the policies', () => {
  const stack = standIn();
  addBackendMonitoring(stack, { topic: alarmTopic(stack) });
  const template = Template.fromStack(stack);
  template.hasResourceProperties('AWS::Budgets::Budget', {
    Budget: Match.objectLike({
      BudgetType: 'COST',
      TimeUnit: 'MONTHLY',
      CostFilters: { Service: ['Amazon Bedrock', 'Amazon Bedrock AgentCore'] },
      // Credits must not hide the usage the budget is there to report.
      CostTypes: { IncludeCredit: false, IncludeRefund: false },
    }),
    NotificationsWithSubscribers: [
      Match.objectLike({ Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 80 }) }),
      Match.objectLike({ Notification: Match.objectLike({ NotificationType: 'FORECASTED', Threshold: 100 }) }),
    ],
  });
  const [budget] = Object.values(template.findResources('AWS::Budgets::Budget'));
  const dependsOn: string[] = budget!.DependsOn ?? [];
  assert.ok(dependsOn.some((id) => id.startsWith('AlarmTopicPolicy')), JSON.stringify(dependsOn));
  assert.ok(dependsOn.some((id) => id.startsWith('AlarmTopicKey')), JSON.stringify(dependsOn));
});

test('the metric filter matches the line search-index.ts logs', () => {
  const source = readFileSync(new URL('../../cdk-blocks/search-index.ts', import.meta.url), 'utf8');
  assert.ok(source.includes(SEARCH_SYNC_ENQUEUE_FAILED), 'search-index.ts no longer logs the watched message');
});
