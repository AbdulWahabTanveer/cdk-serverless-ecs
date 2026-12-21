import { CfnElement, Duration, Stack, StackProps, TimeZone } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { StageConfig } from './config';
import { Alarms, FIVE_MINUTES, ONE_MINUTE } from './constructs/alarms';
import { ServiceFunction } from './constructs/service-function';
import { CLICK_CONSUMER_TIMEOUT, DataStack } from './data-stack';
import { acceptKmsWriteActions, grantTable } from './grants';
import { acceptFinding } from './nag';
import * as iam from 'aws-cdk-lib/aws-iam';

export interface WorkersStackProps extends StackProps {
  readonly config: StageConfig;
  readonly data: DataStack;
}

/**
 * The asynchronous half, shared by both front doors: the click consumer on the SQS queue and the
 * scheduled daily report. Whichever front door served a redirect, its click is counted here.
 */
export class WorkersStack extends Stack {
  readonly recordClicks: ServiceFunction;
  readonly dailyReport: ServiceFunction;
  readonly alarms: Alarms;

  constructor(scope: Construct, id: string, props: WorkersStackProps) {
    super(scope, id, props);
    const { config, data } = props;
    const env = { TABLE_NAME: data.table.tableName };

    this.recordClicks = new ServiceFunction(this, 'RecordClicks', {
      config, entry: 'record-clicks', environment: env,
      description: 'Aggregates click events from SQS into per-day and total counters',
      timeout: CLICK_CONSUMER_TIMEOUT, memoryMb: 256,
    });
    grantTable(this.recordClicks.fn, data.table, data.key, ['PutItem', 'UpdateItem']);
    this.recordClicks.fn.addEventSource(new SqsEventSource(data.clickQueue, {
      batchSize: 50,
      maxBatchingWindow: Duration.seconds(5),
      reportBatchItemFailures: true,
      // A backlog drains at a pace DynamoDB on-demand absorbs without throttling, and the consumer
      // never takes the account's whole concurrency away from the API functions.
      maxConcurrency: 5,
    }));

    this.dailyReport = new ServiceFunction(this, 'DailyReport', {
      config, entry: 'daily-report', environment: env,
      description: 'Freezes the previous UTC day\'s top links into a report item',
      timeout: Duration.seconds(60), memoryMb: 256,
    });
    grantTable(this.dailyReport.fn, data.table, data.key, ['Query'], { index: 'byDay' });
    grantTable(this.dailyReport.fn, data.table, data.key, ['PutItem']);

    // A failed invocation is retried by the scheduler, then parked here instead of disappearing.
    const scheduleDlq = new sqs.Queue(this, 'ScheduleDlq', {
      queueName: `links-${config.stage}-schedule-dlq`,
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: data.key,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    acceptFinding(scheduleDlq, 'SQS3', 'This queue is the dead-letter queue of the daily report schedule target, which cdk-nag cannot see; a DLQ does not get a DLQ of its own.');

    // A role for this one schedule. LambdaInvoke grants invoke on the function and its versions (arn:*).
    const scheduleRole = new iam.Role(this, 'ScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: 'EventBridge Scheduler: invoke the daily report function, park failures in its DLQ',
    });
    const fnLogicalId = this.getLogicalId(this.dailyReport.fn.node.defaultChild as CfnElement);
    acceptFinding(scheduleRole, `IAM5[Resource::<${fnLogicalId}.Arn>:*]`, 'lambda:InvokeFunction on the daily report function and its qualified ARNs (<arn>:*), as Function.grantInvoke writes it; no other function is reachable.');
    data.key.grantEncryptDecrypt(scheduleRole); // the DLQ is encrypted with the stage key
    acceptKmsWriteActions(scheduleRole);
    new scheduler.Schedule(this, 'DailyReportSchedule', {
      scheduleName: `links-${config.stage}-daily-report`,
      description: 'Build yesterday\'s top-links report, 15 minutes after midnight UTC',
      schedule: scheduler.ScheduleExpression.cron({ minute: '15', hour: '0', timeZone: TimeZone.ETC_UTC }),
      target: new targets.LambdaInvoke(this.dailyReport.fn, {
        input: scheduler.ScheduleTargetInput.fromObject({}),
        retryAttempts: 3,
        maxEventAge: Duration.hours(2),
        deadLetterQueue: scheduleDlq,
        role: scheduleRole,
      }),
    });

    this.alarms = new Alarms(this, 'Alarms', { topic: data.alarmTopic, prefix: `links-${config.stage}-workers` });
    this.alarms.add('ClickDlqNotEmpty', {
      metric: data.clickDlq.metricApproximateNumberOfMessagesVisible({ period: FIVE_MINUTES, statistic: 'Maximum' }),
      threshold: 1, evaluationPeriods: 1, datapointsToAlarm: 1,
      description: 'Click messages failed five times and are parked in the DLQ.',
      runbook: 'dlq-redrive.md',
    });
    this.alarms.add('ClickBacklog', {
      metric: data.clickQueue.metricApproximateAgeOfOldestMessage({ period: FIVE_MINUTES, statistic: 'Maximum' }),
      threshold: 900, evaluationPeriods: 3, datapointsToAlarm: 3,
      description: 'The oldest click has waited more than 15 minutes: the consumer is failing or too slow.',
      runbook: 'dlq-redrive.md',
    });
    this.alarms.add('RecordClicksErrors', {
      metric: this.recordClicks.fn.metricErrors({ period: ONE_MINUTE, statistic: 'Sum' }),
      threshold: 1,
      description: 'The click consumer is failing whole batches (timeouts or crashes, not single bad messages).',
      runbook: 'dlq-redrive.md',
    });
    this.alarms.add('DailyReportFailed', {
      metric: scheduleDlq.metricApproximateNumberOfMessagesVisible({ period: FIVE_MINUTES, statistic: 'Maximum' }),
      threshold: 1, evaluationPeriods: 1, datapointsToAlarm: 1,
      description: 'The daily report failed after all scheduler retries.',
      runbook: 'dlq-redrive.md',
    });

    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `links-${config.stage}-workers`,
      defaultInterval: Duration.hours(6),
      widgets: [
        [this.alarms.statusWidget()],
        [
          new cloudwatch.GraphWidget({
            title: 'Click queue', width: 12,
            left: [data.clickQueue.metricNumberOfMessagesSent({ statistic: 'Sum' }), data.clickQueue.metricNumberOfMessagesDeleted({ statistic: 'Sum' })],
            right: [data.clickQueue.metricApproximateAgeOfOldestMessage({ statistic: 'Maximum' })],
          }),
          new cloudwatch.GraphWidget({
            title: 'Dead-letter queues', width: 12,
            left: [data.clickDlq.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' }), scheduleDlq.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' })],
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'Click consumer', width: 12,
            left: [this.recordClicks.fn.metricInvocations(), this.recordClicks.fn.metricErrors(), this.recordClicks.fn.metricThrottles()],
            right: [this.recordClicks.fn.metricDuration({ statistic: 'p99' })],
          }),
          new cloudwatch.GraphWidget({
            title: 'Clicks recorded / failed (Powertools metrics)', width: 12,
            left: ['ClicksRecorded', 'ClicksFailed'].map((m) => new cloudwatch.Metric({
              namespace: 'Links', metricName: m, statistic: 'Sum', dimensionsMap: { service: 'links' },
            })),
          }),
        ],
      ],
    });
  }
}
