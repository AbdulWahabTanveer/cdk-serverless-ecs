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

/** AWS wants the queue's visibility timeout at six times this or more. */
export const CLICK_CONSUMER_TIMEOUT = Duration.seconds(30);

/** Everything stateful, in its own stack so deploying a function never touches a table. */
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

    // The alarm topic is why this can't be the AWS managed key: CloudWatch isn't allowed to use that one.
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
        // Sorted by clicks, so a day's top links are one Query.
        indexName: t.byDayIndex.name,
        partitionKey: { name: t.byDayIndex.partitionKey, type: dynamodb.AttributeType.STRING },
        sortKey: { name: t.byDayIndex.sortKey, type: dynamodb.AttributeType.NUMBER },
        projectionType: dynamodb.ProjectionType.INCLUDE,
        nonKeyAttributes: ['code', 'uniques'],
      }],
    });

    // Records live 24 hours, so there's nothing to retain. Powertools has its own key layout, hence a second table.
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
      // The default is five minutes. An hour means far fewer KMS calls to pay for.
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

    this.ipSalt = new secretsmanager.Secret(this, 'IpSalt', {
      secretName: `links/${config.stage}/ip-salt`,
      description: 'HMAC salt for per-day visitor ids; raw IP addresses are never stored',
      encryptionKey: this.key,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy,
    });
    acceptFinding(this.ipSalt, 'SMG4', 'Automatic rotation would reset visitor ids mid-day and double-count uniques. The salt is rotated deliberately, at midnight UTC, as described in docs/runbooks/deploy.md.');

    this.alarmTopic = new sns.Topic(this, 'Alarms', {
      topicName: `links-${config.stage}-alarms`,
      masterKey: this.key,
      enforceSSL: true,
    });
    // cdk deploy -c alarmEmail=... keeps the address out of the repo.
    const email = this.node.tryGetContext('alarmEmail');
    if (email) this.alarmTopic.addSubscription(new EmailSubscription(String(email)));
  }
}
