import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface AlarmSpec {
  readonly metric: cloudwatch.IMetric;
  readonly threshold: number;
  readonly description: string;
  /** Number of periods to look at, and how many of them must breach (M of N). Defaults: 3 of 5. */
  readonly evaluationPeriods?: number;
  readonly datapointsToAlarm?: number;
  readonly comparison?: cloudwatch.ComparisonOperator;
  /** Runbook in docs/runbooks, linked from the alarm so the person paged knows where to start. */
  readonly runbook: string;
}

const RUNBOOKS = 'https://github.com/AbdulWahabTanveer/cdk-serverless-ecs/blob/main/docs/runbooks';

/**
 * Creates alarms that notify the stage's alarm topic on ALARM and on OK, and keeps a list of them
 * for the dashboard's alarm status widget. Missing data never alarms: a quiet API is not an outage.
 */
export class Alarms extends Construct {
  readonly all: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, private readonly props: { topic: sns.ITopic; prefix: string }) {
    super(scope, id);
  }

  add(id: string, spec: AlarmSpec): cloudwatch.Alarm {
    const alarm = new cloudwatch.Alarm(this, id, {
      alarmName: `${this.props.prefix}-${id}`,
      alarmDescription: `${spec.description} Runbook: ${RUNBOOKS}/${spec.runbook}`,
      metric: spec.metric,
      threshold: spec.threshold,
      evaluationPeriods: spec.evaluationPeriods ?? 5,
      datapointsToAlarm: spec.datapointsToAlarm ?? 3,
      comparisonOperator: spec.comparison ?? cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const action = new SnsAction(this.props.topic);
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
    this.all.push(alarm);
    return alarm;
  }

  statusWidget(): cloudwatch.AlarmStatusWidget {
    return new cloudwatch.AlarmStatusWidget({ title: 'Alarms', alarms: this.all, width: 24, height: 3 });
  }
}

export const ONE_MINUTE = Duration.minutes(1);
export const FIVE_MINUTES = Duration.minutes(5);
