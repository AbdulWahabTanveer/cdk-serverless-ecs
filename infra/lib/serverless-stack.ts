import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { StageConfig } from './config';
import { Alarms, FIVE_MINUTES, ONE_MINUTE } from './constructs/alarms';
import { ServiceFunction } from './constructs/service-function';
import { DataStack } from './data-stack';
import { acceptKmsWriteActions, grantSecretRead, grantTable } from './grants';
import { acceptFinding } from './nag';

export interface ServerlessStackProps extends StackProps {
  readonly config: StageConfig;
  readonly data: DataStack;
}

/** One function per route, so the public redirect's role can read an item and send a message and nothing else. No VPC, so no NAT. */
export class ServerlessStack extends Stack {
  constructor(scope: Construct, id: string, props: ServerlessStackProps) {
    super(scope, id, props);
    const { config, data } = props;
    const table = { TABLE_NAME: data.table.tableName };

    const createLink = new ServiceFunction(this, 'CreateLink', {
      config, entry: 'create-link', description: 'POST /links', timeout: Duration.seconds(10),
      environment: { ...table, IDEMPOTENCY_TABLE_NAME: data.idempotencyTable.tableName },
    });
    grantTable(createLink.fn, data.table, data.key, ['PutItem']);
    grantTable(createLink.fn, data.idempotencyTable, data.key, ['GetItem', 'PutItem', 'UpdateItem', 'DeleteItem']);

    const redirect = new ServiceFunction(this, 'Redirect', {
      config, entry: 'redirect', description: 'GET /{code}', timeout: Duration.seconds(5),
      environment: { ...table, CLICK_QUEUE_URL: data.clickQueue.queueUrl, IP_SALT_SECRET_ARN: data.ipSalt.secretArn },
    });
    grantTable(redirect.fn, data.table, data.key, ['GetItem']);
    data.clickQueue.grantSendMessages(redirect.fn);
    acceptKmsWriteActions(redirect.fn);
    grantSecretRead(redirect.fn, data.ipSalt, data.key);

    const getStats = new ServiceFunction(this, 'GetStats', {
      config, entry: 'get-stats', description: 'GET /links/{code}/stats', timeout: Duration.seconds(10), environment: table,
    });
    grantTable(getStats.fn, data.table, data.key, ['Query']);

    const getReport = new ServiceFunction(this, 'GetReport', {
      config, entry: 'get-report', description: 'GET /reports/{day}', timeout: Duration.seconds(10), environment: table,
    });
    grantTable(getReport.fn, data.table, data.key, ['GetItem']);
    const functions = { createLink, redirect, getStats, getReport };

    const jwt = new HttpJwtAuthorizer('Jwt', config.auth.issuer, { jwtAudience: config.auth.audience });
    const api = new apigw.HttpApi(this, 'Api', {
      apiName: `links-${config.stage}`,
      description: 'Links service, serverless front door',
      createDefaultStage: false,
    });
    const route = (path: string, method: apigw.HttpMethod, fn: ServiceFunction, auth: boolean) =>
      api.addRoutes({
        path, methods: [method],
        integration: new HttpLambdaIntegration(`${fn.node.id}Integration`, fn.fn),
        ...(auth ? { authorizer: jwt } : {}),
      });
    route('/links', apigw.HttpMethod.POST, createLink, true);
    route('/links/{code}/stats', apigw.HttpMethod.GET, getStats, true);
    route('/reports/{day}', apigw.HttpMethod.GET, getReport, true);
    const [redirectRoute] = route('/{code}', apigw.HttpMethod.GET, redirect, false);

    const accessLogs = new logs.LogGroup(this, 'AccessLogs', {
      logGroupName: `/links/${config.stage}/http-api-access`,
      retention: config.logRetentionDays,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    new apigw.HttpStage(this, 'DefaultStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      // Over the limit is a 429 before Lambda is involved, so a spike here can't starve the click consumer.
      throttle: { rateLimit: config.api.rateLimit, burstLimit: config.api.burstLimit },
      accessLogSettings: {
        destination: new apigw.LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(JSON.stringify({
          requestId: '$context.requestId', ip: '$context.identity.sourceIp', method: '$context.httpMethod',
          routeKey: '$context.routeKey', status: '$context.status', latencyMs: '$context.responseLatency',
          integrationLatencyMs: '$context.integrationLatency', integrationError: '$context.integrationErrorMessage',
          authorizerError: '$context.authorizer.error', userAgent: '$context.identity.userAgent',
        })),
      },
    });

    const alarms = new Alarms(this, 'Alarms', { topic: data.alarmTopic, prefix: `links-${config.stage}-serverless` });
    const apiMetric = (metricName: string, statistic: string, period = ONE_MINUTE) => new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway', metricName, statistic, period, dimensionsMap: { ApiId: api.apiId, Stage: '$default' },
    });
    alarms.add('Api5xx', {
      metric: apiMetric('5xx', 'Sum'),
      threshold: config.alarms.serverErrorsPerMinute,
      description: `More than ${config.alarms.serverErrorsPerMinute} 5xx responses a minute in 3 of the last 5 minutes.`,
      runbook: 'bad-release.md',
    });
    alarms.add('ApiLatencyP99', {
      metric: apiMetric('Latency', 'p99', FIVE_MINUTES),
      threshold: config.alarms.p99LatencyMs, evaluationPeriods: 3, datapointsToAlarm: 3,
      description: `p99 latency above ${config.alarms.p99LatencyMs} ms for 15 minutes.`,
      runbook: 'lambda-throttling.md',
    });
    for (const [name, f] of Object.entries(functions)) {
      const key = name[0]!.toUpperCase() + name.slice(1);
      alarms.add(`${key}Errors`, {
        metric: f.fn.metricErrors({ period: ONE_MINUTE, statistic: 'Sum' }),
        threshold: 1,
        description: `${f.fn.functionName} invocations are failing (uncaught errors or timeouts).`,
        runbook: 'bad-release.md',
      });
      alarms.add(`${key}Throttles`, {
        metric: f.fn.metricThrottles({ period: FIVE_MINUTES, statistic: 'Sum' }),
        threshold: 1, evaluationPeriods: 2, datapointsToAlarm: 2,
        description: `${f.fn.functionName} is being throttled by Lambda.`,
        runbook: 'lambda-throttling.md',
      });
    }

    const fns = Object.values(functions).map((f) => f.fn);
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `links-${config.stage}-serverless`,
      defaultInterval: Duration.hours(3),
      widgets: [
        [alarms.statusWidget()],
        [
          new cloudwatch.GraphWidget({ title: 'Requests and errors', width: 12, left: [apiMetric('Count', 'Sum')], right: [apiMetric('4xx', 'Sum'), apiMetric('5xx', 'Sum')] }),
          new cloudwatch.GraphWidget({
            title: 'Latency (ms)', width: 12,
            left: ['p50', 'p90', 'p99'].map((s) => apiMetric('Latency', s)),
            right: [apiMetric('IntegrationLatency', 'p99')],
          }),
        ],
        [
          new cloudwatch.GraphWidget({ title: 'Errors by function', width: 8, left: fns.map((f) => f.metricErrors({ label: f.functionName })) }),
          new cloudwatch.GraphWidget({ title: 'Throttles by function', width: 8, left: fns.map((f) => f.metricThrottles({ label: f.functionName })) }),
          new cloudwatch.GraphWidget({ title: 'Duration p99 by function', width: 8, left: fns.map((f) => f.metricDuration({ statistic: 'p99', label: f.functionName })) }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'Concurrent executions (max)', width: 12,
            left: fns.map((f) => f.metric('ConcurrentExecutions', { statistic: 'Maximum', label: f.functionName })),
          }),
          new cloudwatch.GraphWidget({
            title: 'Redirects and lost clicks (Powertools metrics)', width: 12,
            left: ['Redirect', 'ClickPublishFailed', 'LinkCreated'].map((m) => new cloudwatch.Metric({
              namespace: 'Links', metricName: m, statistic: 'Sum', dimensionsMap: { service: 'links' },
            })),
          }),
        ],
      ],
    });

    acceptFinding(redirectRoute!, 'APIG4', 'GET /{code} is the public redirect: anyone holding a short link must be able to follow it. Every other route has the JWT authorizer (asserted in test/serverless.test.ts).');
    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
  }
}
