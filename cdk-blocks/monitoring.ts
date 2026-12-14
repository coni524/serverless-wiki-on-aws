import * as cdk from 'aws-cdk-lib';

/**
 * Backend alarms, sent to the alarm topic Hosting already creates in the
 * application's region.
 *
 * Hosting's monitoring covers the front door only (the CloudFront 5xx rate, in
 * its us-east-1 companion stack). It also creates a regional topic and its KMS
 * key, with no alarm of its own on them; the alarms here use that topic rather
 * than a second one, so no extra key is paid for. The topic is subscribed out of
 * band, like the us-east-1 one, because an address written here would be
 * published.
 *
 * Every alarm fires on the first occurrence (a count of at least one in a
 * five-minute period) and treats missing data as fine: traffic is low and
 * uneven, so a rate would swing on a handful of requests, and an idle period
 * is not an outage.
 *
 * There is no API Gateway 5XX alarm. API Gateway publishes its metrics by API
 * name, and every CDK Blocks REST API is named `Blocks API`, so the alarm
 * would also count a sandbox or another app in the same account and region.
 * The alarms here watch failures inside the handler function instead, where
 * the dimension is the function itself. That leaves two gaps: a failure in API
 * Gateway alone, before or after the function runs, and a raw route (the MCP
 * endpoint, the federated sign-in routes) that answers 5xx, which is neither a
 * failed invocation nor an RPC error. Only the CloudFront 5xx rate sees those,
 * and as a rate it can miss a single failure among successful requests.
 */

/**
 * The monthly Amazon Bedrock budget, in USD. The budget notifies when the
 * month's actual spend passes 80% of it, or the forecast passes all of it.
 */
export const BEDROCK_MONTHLY_BUDGET_USD = 10;

/**
 * Logged by `requestSync` when the search index job could not be enqueued.
 * The page is saved but stays stale in search, and nothing is put on the
 * dead-letter queue, so the log line is the only trace. Kept in step with
 * the message in `search-index.ts`.
 */
export const SEARCH_SYNC_ENQUEUE_FAILED = 'Could not request a search index update';

export type BackendMonitoringProps = {
  /** The topic every alarm and the budget notify. */
  topic: cdk.aws_sns.ITopic;
};

export function addBackendMonitoring(stack: cdk.Stack & {
  readonly handlerLogGroup: cdk.aws_logs.ILogGroup;
}, props: BackendMonitoringProps): cdk.aws_cloudwatch.Alarm[] {
  const { topic } = props;
  const action = new cdk.aws_cloudwatch_actions.SnsAction(topic);
  const period = cdk.Duration.minutes(5);
  const alarms: cdk.aws_cloudwatch.Alarm[] = [];

  const alarm = (id: string, description: string, metric: cdk.aws_cloudwatch.IMetric): void => {
    const created = new cdk.aws_cloudwatch.Alarm(stack, id, {
      alarmDescription: description,
      metric,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cdk.aws_cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cdk.aws_cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    created.addAlarmAction(action);
    alarms.push(created);
  };

  // ─── The handler function ───────────────────────────────────────────────────
  // Found by its log group, which the stack exposes, and exhaustively: if a
  // future version of the blocks gives the log group to more functions or none,
  // synth fails here instead of deploying alarms that watch the wrong function.
  // Read from the function's CloudFormation resource: the `logGroup` getter of
  // a function without an explicit log group creates a log retention custom
  // resource as a side effect, which would add one to every other function.
  const handlerLogGroupName = stack.resolve(stack.handlerLogGroup.logGroupName);
  const handlers = stack.node.findAll().filter((node): node is cdk.aws_lambda.Function => {
    if (!(node instanceof cdk.aws_lambda.Function)) return false;
    const config = (node.node.defaultChild as cdk.aws_lambda.CfnFunction).loggingConfig;
    const logGroup = config && !cdk.Tokenization.isResolvable(config)
      ? (config as cdk.aws_lambda.CfnFunction.LoggingConfigProperty).logGroup
      : undefined;
    return logGroup !== undefined && JSON.stringify(stack.resolve(logGroup)) === JSON.stringify(handlerLogGroupName);
  });
  if (handlers.length !== 1) {
    throw new Error(`Expected exactly one handler function for the alarms, found ${handlers.length}.`);
  }
  const handler = handlers[0]!;
  alarm('HandlerErrorsAlarm', 'The handler function failed an invocation.', handler.metricErrors({ period, statistic: 'Sum' }));
  alarm('HandlerThrottlesAlarm', 'The handler function was throttled.', handler.metricThrottles({ period, statistic: 'Sum' }));
  // A method that throws is answered as a JSON-RPC error inside an HTTP 200,
  // and the invocation succeeds, so neither metric above counts it. The blocks
  // write this metric for every failed call; `5xx` leaves out the expected
  // rejections such as an unauthenticated call.
  alarm(
    'RpcServerErrorsAlarm',
    'An RPC method failed with a server error (answered as HTTP 200, so not in the Lambda Errors metric).',
    new cdk.aws_cloudwatch.Metric({
      namespace: 'CDKBlocks',
      metricName: 'RpcErrors',
      dimensionsMap: { FunctionName: handler.functionName, StatusClass: '5xx' },
      period,
      statistic: 'Sum',
    }),
  );

  // ─── Background jobs ────────────────────────────────────────────────────────
  // Every AsyncJob creates its dead-letter queue as a child named `dlq`; a
  // message there is a job that failed all its deliveries. Found in the tree,
  // as the blocks expose the queues only on the job objects of the backend module.
  const deadLetterQueues = stack.node
    .findAll()
    .filter((node): node is cdk.aws_sqs.Queue => node instanceof cdk.aws_sqs.Queue && node.node.id === 'dlq');
  if (deadLetterQueues.length === 0) {
    throw new Error('Expected the background jobs to have dead-letter queues, found none.');
  }
  for (const queue of deadLetterQueues) {
    const job = queue.node.scope?.node.id ?? '';
    const pascal = job.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_m, _sep, c: string) => c.toUpperCase());
    alarm(
      `${pascal}DeadLetterAlarm`,
      `The background job ${job} failed every delivery; the message waits in its dead-letter queue.`,
      queue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum' }),
    );
  }

  // Only the handler's log group is filtered. The assistant's page tools call
  // the same `requestSync` inside the AgentCore runtime, which logs elsewhere,
  // so a failure to enqueue from there is not counted.
  const enqueueFailures = new cdk.aws_logs.MetricFilter(stack, 'SearchSyncEnqueueFailures', {
    logGroup: stack.handlerLogGroup,
    filterPattern: cdk.aws_logs.FilterPattern.literal(`"${SEARCH_SYNC_ENQUEUE_FAILED}"`),
    metricNamespace: stack.stackName,
    metricName: 'SearchSyncEnqueueFailures',
    metricValue: '1',
  });
  alarm(
    'SearchSyncEnqueueFailuresAlarm',
    'A saved page could not be queued for the search index, so it stays stale in search until its next edit.',
    enqueueFailures.metric({ period, statistic: 'Sum' }),
  );

  // ─── Amazon Bedrock spend ───────────────────────────────────────────────────
  // The assistant's model calls are billed per token and have no cap of their
  // own. An AWS Budgets budget on the Bedrock services notifies the same topic;
  // the topic and its key admit Budgets, pinned to this account.
  const budgetSourceArn = `arn:${stack.partition}:budgets::${stack.account}:*`;
  // A topic policy, once there is one, replaces the topic's default policy, so
  // the alarms' own publisher is admitted here as well.
  topic.addToResourcePolicy(
    new cdk.aws_iam.PolicyStatement({
      principals: [new cdk.aws_iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [topic.topicArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': stack.account },
        ArnLike: { 'aws:SourceArn': `arn:${stack.partition}:cloudwatch:${stack.region}:${stack.account}:alarm:*` },
      },
    }),
  );
  topic.addToResourcePolicy(
    new cdk.aws_iam.PolicyStatement({
      principals: [new cdk.aws_iam.ServicePrincipal('budgets.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [topic.topicArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': stack.account },
        ArnLike: { 'aws:SourceArn': budgetSourceArn },
      },
    }),
  );
  if (!topic.masterKey) {
    throw new Error('Expected the alarm topic to be encrypted with a key of its own.');
  }
  topic.masterKey.addToResourcePolicy(
    new cdk.aws_iam.PolicyStatement({
      principals: [new cdk.aws_iam.ServicePrincipal('budgets.amazonaws.com')],
      actions: ['kms:GenerateDataKey*', 'kms:Decrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: { 'aws:SourceAccount': stack.account },
        ArnLike: { 'aws:SourceArn': budgetSourceArn },
      },
    }),
  );
  const subscribers = [{ subscriptionType: 'SNS', address: topic.topicArn }];
  const budget = new cdk.aws_budgets.CfnBudget(stack, 'BedrockBudget', {
    budget: {
      budgetName: `${stack.stackName}-bedrock`,
      budgetType: 'COST',
      timeUnit: 'MONTHLY',
      budgetLimit: { amount: BEDROCK_MONTHLY_BUDGET_USD, unit: 'USD' },
      costFilters: { Service: ['Amazon Bedrock', 'Amazon Bedrock AgentCore'] },
      // Usage before credits and refunds: with the defaults, an account that
      // pays with credits shows no spend and the budget never notifies.
      costTypes: { includeCredit: false, includeRefund: false },
    },
    notificationsWithSubscribers: [
      {
        notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' },
        subscribers,
      },
      {
        notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' },
        subscribers,
      },
    ],
  });
  // Created after the policies that let it publish, so that neither the
  // creation nor a first notification meets a topic that refuses it.
  const topicPolicy = topic.node.tryFindChild('Policy');
  if (topicPolicy) budget.node.addDependency(topicPolicy);
  budget.node.addDependency(topic.masterKey);

  return alarms;
}
