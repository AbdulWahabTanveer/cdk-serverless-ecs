import { Match } from 'aws-cdk-lib/assertions';
import { functionActions, STAGE_NAMES, synthStage } from './helpers';

describe.each(STAGE_NAMES)('Workers stack (%s)', (stage) => {
  const { workers: t } = synthStage(stage);

  test('the click consumer reads the queue in batches, reports partial failures and caps its concurrency', () => {
    t.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 50,
      MaximumBatchingWindowInSeconds: 5,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 5 },
    });
  });

  test('the consumer writes counters only; the report job queries the byDay index and writes reports only', () => {
    expect(functionActions(t, 'RecordClicks')).toEqual(expect.arrayContaining(['dynamodb:PutItem', 'dynamodb:UpdateItem', 'sqs:ReceiveMessage', 'sqs:DeleteMessage']));
    expect(functionActions(t, 'RecordClicks')).not.toContain('dynamodb:Query');
    const report = Object.entries(t.findResources('AWS::IAM::Policy')).find(([id]) => id.startsWith('DailyReportRoleDefaultPolicy'))![1];
    const query = report.Properties.PolicyDocument.Statement.find((s: { Action: unknown }) => s.Action === 'dynamodb:Query');
    expect(JSON.stringify(query.Resource)).toContain('/index/byDay');
  });

  test('daily report: 00:15 UTC, retried, failures parked in an encrypted DLQ', () => {
    t.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(15 0 * * ? *)',
      ScheduleExpressionTimezone: 'Etc/UTC',
      State: 'ENABLED',
      Target: Match.objectLike({
        RetryPolicy: { MaximumRetryAttempts: 3, MaximumEventAgeInSeconds: 7200 },
        DeadLetterConfig: { Arn: Match.anyValue() },
      }),
    });
    t.hasResourceProperties('AWS::SQS::Queue', { QueueName: `links-${stage}-schedule-dlq`, KmsMasterKeyId: Match.anyValue() });
  });

  test('alarms on DLQ depth, backlog age, consumer errors and a failed report', () => {
    const names = Object.values(t.findResources('AWS::CloudWatch::Alarm')).map((a) => a.Properties.AlarmName).sort();
    expect(names).toEqual(['ClickBacklog', 'ClickDlqNotEmpty', 'DailyReportFailed', 'RecordClicksErrors'].map((n) => `links-${stage}-workers-${n}`));
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `links-${stage}-workers-ClickDlqNotEmpty`, MetricName: 'ApproximateNumberOfMessagesVisible', Threshold: 1, EvaluationPeriods: 1,
    });
  });
});
