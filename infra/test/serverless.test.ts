import { Match } from 'aws-cdk-lib/assertions';
import { STAGES } from '../lib/config';
import { functionActions, STAGE_NAMES, synthStage } from './helpers';

describe.each(STAGE_NAMES)('Serverless stack (%s)', (stage) => {
  const { serverless: t } = synthStage(stage);
  const cfg = STAGES[stage];

  test('four functions: ARM64, Node.js 24, active tracing, JSON logs, not in a VPC', () => {
    t.resourceCountIs('AWS::Lambda::Function', 4);
    t.allResourcesProperties('AWS::Lambda::Function', {
      Architectures: ['arm64'],
      Runtime: 'nodejs24.x',
      TracingConfig: { Mode: 'Active' },
      LoggingConfig: Match.objectLike({ LogFormat: 'JSON', ApplicationLogLevel: 'INFO' }),
      MemorySize: cfg.lambda.memoryMb,
      Environment: { Variables: Match.objectLike({ POWERTOOLS_SERVICE_NAME: 'links', NODE_OPTIONS: '--enable-source-maps' }) },
    });
    for (const fn of Object.values(t.findResources('AWS::Lambda::Function'))) expect(fn.Properties.VpcConfig).toBeUndefined();
  });

  test('every function logs to its own log group with a retention', () => {
    t.resourceCountIs('AWS::Logs::LogGroup', 5); // four functions + the API access log
    t.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: cfg.logRetentionDays });
  });

  test('routes: only the redirect is public; everything else needs a JWT from the configured issuer', () => {
    t.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      JwtConfiguration: { Issuer: cfg.auth.issuer, Audience: cfg.auth.audience },
      IdentitySource: ['$request.header.Authorization'],
    });
    const routes = Object.values(t.findResources('AWS::ApiGatewayV2::Route')).map((r) => [r.Properties.RouteKey, r.Properties.AuthorizationType]);
    expect(Object.fromEntries(routes)).toEqual({
      'POST /links': 'JWT',
      'GET /links/{code}/stats': 'JWT',
      'GET /reports/{day}': 'JWT',
      'GET /{code}': 'NONE',
    });
  });

  test('stage: auto-deployed, throttled and access-logged as JSON', () => {
    t.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: cfg.api.rateLimit, ThrottlingBurstLimit: cfg.api.burstLimit },
      AccessLogSettings: { DestinationArn: Match.anyValue(), Format: Match.stringLikeRegexp('"routeKey":"\\$context.routeKey"') },
    });
  });

  test('each function can do exactly what its route needs', () => {
    const logs = ['logs:CreateLogStream', 'logs:PutLogEvents'];
    const xray = ['xray:PutTelemetryRecords', 'xray:PutTraceSegments'];
    const kmsRead = ['kms:Decrypt'];
    const kmsWrite = ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'];
    const sorted = (...a: string[][]) => a.flat().sort();
    expect(functionActions(t, 'GetStats')).toEqual(sorted(logs, xray, ['dynamodb:Query'], kmsRead));
    expect(functionActions(t, 'GetReport')).toEqual(sorted(logs, xray, ['dynamodb:GetItem'], kmsRead));
    expect(functionActions(t, 'Redirect')).toEqual(sorted(
      logs, xray, ['dynamodb:GetItem'], kmsWrite, ['sqs:GetQueueAttributes', 'sqs:GetQueueUrl', 'sqs:SendMessage'],
      ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'], kmsRead,
    ));
    expect(functionActions(t, 'CreateLink')).toEqual(sorted(
      logs, xray, ['dynamodb:PutItem'], kmsWrite, ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
    ));
  });

  test('the secret is decryptable only through Secrets Manager', () => {
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
        Action: 'kms:Decrypt', Condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.us-east-1.amazonaws.com' } },
      })]) },
    });
  });

  test('API Gateway may invoke each function only from this API', () => {
    const perms = Object.values(t.findResources('AWS::Lambda::Permission'));
    expect(perms).toHaveLength(4);
    for (const p of perms) {
      expect(p.Properties.Principal).toBe('apigateway.amazonaws.com');
      expect(JSON.stringify(p.Properties.SourceArn)).toContain('execute-api');
    }
  });

  test('alarms: API 5xx and p99 latency, errors and throttles per function, all to the alarm topic', () => {
    const alarms = Object.values(t.findResources('AWS::CloudWatch::Alarm'));
    const names = alarms.map((a) => a.Properties.AlarmName).sort();
    expect(names).toEqual(expect.arrayContaining([`links-${stage}-serverless-Api5xx`, `links-${stage}-serverless-ApiLatencyP99`]));
    expect(names.filter((n) => n.endsWith('Errors'))).toHaveLength(4);
    expect(names.filter((n) => n.endsWith('Throttles'))).toHaveLength(4);
    for (const a of alarms) {
      expect(a.Properties.AlarmActions).toHaveLength(1);
      expect(a.Properties.TreatMissingData).toBe('notBreaching');
      expect(JSON.stringify(a.Properties.AlarmDescription)).toMatch(/Runbook: https:\/\/github.com\/[^"]+\/docs\/runbooks\/[a-z-]+\.md"/);
    }
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `links-${stage}-serverless-ApiLatencyP99`, ExtendedStatistic: 'p99', Threshold: cfg.alarms.p99LatencyMs,
    });
  });

  test('a dashboard', () => {
    t.hasResourceProperties('AWS::CloudWatch::Dashboard', { DashboardName: `links-${stage}-serverless` });
  });
});
