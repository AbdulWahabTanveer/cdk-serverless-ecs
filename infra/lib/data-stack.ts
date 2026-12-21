import { Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import schema from '../../app/src/core/schema.json';
import { StageConfig } from './config';
import { acceptFinding } from './nag';

export interface DataStackProps extends StackProps {
  readonly config: StageConfig;
}

/** The click consumer's timeout; the queue's visibility timeout must be at least six times this (AWS guidance for Lambda + SQS). */
export const CLICK_CONSUMER_TIMEOUT = Duration.seconds(30);

/**
 * Everything stateful, shared by both front doors: the table, the idempotency table, the click
 * queue, the IP salt and the alarm topic, all under one customer-managed key per stage. Kept apart
 * from the compute stacks so a routine deploy of a function never touches a table, and termination
 * protection can sit on this stack alone in prod.
 */
export class DataStack extends Stack {
  readonly key: kms.Key;
  readonly table: dynamodb.TableV2;
  readonly idempotencyTable: dynamodb.TableV2;
  readonly clickQueue: sqs.Queue;
  readonly clickDlq: sqs.Queue;
  readonly ipSalt: secretsmanager.Secret;
  readonly alarmTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, { ...props, terminationProtection: props.config.retainData });
    const { config } = props;
    const removalPolicy = config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    // One key per stage: data in each account can be audited and revoked on its own. It is also what
    // lets CloudWatch publish to an encrypted SNS topic (the AWS managed SNS key cannot be shared with CloudWatch).
    this.key = new kms.Key(this, 'Key', {
      alias: `alias/links-${config.stage}`,
      description: `links ${config.stage}: tables, queues, alarm topic, secret`,
      enableKeyRotation: true,
      removalPolicy,
      pendingWindow: Duration.days(config.retainData ? 30 : 7),
    });
    this.key.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'CloudWatchAlarmsPublishToEncryptedTopic',
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      resources: ['*'], // in a key policy, "*" means this key
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
    }));

    const t = schema.table;
    this.table = new dynamodb.TableV2(this, 'Links', {
      tableName: `links-${config.stage}`,
      partitionKey: { name: t.partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: t.sortKey, type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.customerManagedKey(this.key),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: t.ttlAttribute,
      deletionProtection: config.retainData,
      removalPolicy,
      contributorInsightsSpecification: { enabled: config.stage === 'prod' },
      globalSecondaryIndexes: [{
        // Sparse: only per-day counter items carry gsi1pk. Sorted by clicks, so the top links of a day are one Query.
        indexName: t.byDayIndex.name,
        partitionKey: { name: t.byDayIndex.partitionKey, type: dynamodb.AttributeType.STRING },
        sortKey: { name: t.byDayIndex.sortKey, type: dynamodb.AttributeType.NUMBER },
        projectionType: dynamodb.ProjectionType.INCLUDE,
        nonKeyAttributes: ['code', 'uniques'],
      }],
    });

    // Powertools idempotency records: short-lived and rebuilt by retries, so the table is not retained.
    // PITR stays on anyway: the table is tiny, so it costs next to nothing and keeps the posture uniform.
    this.idempotencyTable = new dynamodb.TableV2(this, 'Idempotency', {
      tableName: `links-${config.stage}-idempotency`,
      partitionKey: { name: schema.idempotencyTable.partitionKey, type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.customerManagedKey(this.key),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: schema.idempotencyTable.ttlAttribute,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const queueDefaults = {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: this.key,
      // Reuse a data key for an hour instead of five minutes: far fewer KMS calls per message.
      dataKeyReuse: Duration.hours(1),
      enforceSSL: true,
    };
    this.clickDlq = new sqs.Queue(this, 'ClickDlq', {
      ...queueDefaults,
      queueName: `links-${config.stage}-clicks-dlq`,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });
    this.clickQueue = new sqs.Queue(this, 'ClickQueue', {
      ...queueDefaults,
      queueName: `links-${config.stage}-clicks`,
      visibilityTimeout: Duration.seconds(CLICK_CONSUMER_TIMEOUT.toSeconds() * 6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.clickDlq, maxReceiveCount: 5 },
    });

    // The salt for visitor ids. Never rotated automatically: rotating it mid-day would count every
    // visitor of that day twice. Rotation is a deliberate, documented change (docs/runbooks).
    this.ipSalt = new secretsmanager.Secret(this, 'IpSalt', {
      secretName: `links/${config.stage}/ip-salt`,
      description: 'HMAC salt for per-day visitor ids; raw IP addresses are never stored',
      encryptionKey: this.key,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy,
    });
    acceptFinding(this.ipSalt, 'SMG4', 'Automatic rotation would reset visitor ids mid-day and double-count uniques. The salt is rotated deliberately, at midnight UTC, by the runbook in docs/runbooks/deploy.md.');

    this.alarmTopic = new sns.Topic(this, 'Alarms', {
      topicName: `links-${config.stage}-alarms`,
      masterKey: this.key,
      enforceSSL: true,
    });
    // Subscribe at deploy time so no address is kept in the repository: cdk deploy -c alarmEmail=...
    const email = this.node.tryGetContext('alarmEmail');
    if (email) this.alarmTopic.addSubscription(new EmailSubscription(String(email)));
  }
}
