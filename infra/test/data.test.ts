import { Match } from 'aws-cdk-lib/assertions';
import schema from '../../app/src/core/schema.json';
import { STAGES } from '../lib/config';
import { CLICK_CONSUMER_TIMEOUT } from '../lib/data-stack';
import { STAGE_NAMES, synthStage } from './helpers';

describe.each(STAGE_NAMES)('Data stack (%s)', (stage) => {
  const { data } = synthStage(stage);
  const cfg = STAGES[stage];

  test('single table: pk/sk, on-demand, PITR, TTL, customer-managed key, sparse byDay index', () => {
    data.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: `links-${stage}`,
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
      Replicas: [Match.objectLike({
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        DeletionProtectionEnabled: cfg.retainData,
        SSESpecification: { KMSMasterKeyId: Match.anyValue() },
      })],
      GlobalSecondaryIndexes: [{
        IndexName: 'byDay',
        KeySchema: [{ AttributeName: 'gsi1pk', KeyType: 'HASH' }, { AttributeName: 'clicks', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['code', 'uniques'] },
      }],
    });
  });

  test('the local table script and the CDK table read the same key schema', () => {
    // app/scripts/local-tables.ts builds DynamoDB Local tables from the same JSON file the stack imports.
    expect(schema.table).toEqual({ partitionKey: 'pk', sortKey: 'sk', ttlAttribute: 'ttl', byDayIndex: { name: 'byDay', partitionKey: 'gsi1pk', sortKey: 'clicks' } });
  });

  test('stateful resources are retained and protected in prod, cleaned up in dev', () => {
    const policy = cfg.retainData ? 'Retain' : 'Delete';
    data.hasResource('AWS::DynamoDB::GlobalTable', { Properties: Match.objectLike({ TableName: `links-${stage}` }), DeletionPolicy: policy });
    data.hasResource('AWS::KMS::Key', { DeletionPolicy: policy });
    data.hasResource('AWS::SecretsManager::Secret', { DeletionPolicy: policy });
  });

  test('click queue: KMS, TLS only, DLQ after 5 receives, visibility at least 6x the consumer timeout', () => {
    data.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: `links-${stage}-clicks`,
      KmsMasterKeyId: Match.anyValue(),
      KmsDataKeyReusePeriodSeconds: 3600,
      RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 5 },
      VisibilityTimeout: Match.anyValue(),
    });
    const queue = Object.values(data.findResources('AWS::SQS::Queue')).find((q) => q.Properties.QueueName === `links-${stage}-clicks`)!;
    expect(queue.Properties.VisibilityTimeout).toBeGreaterThanOrEqual(6 * CLICK_CONSUMER_TIMEOUT.toSeconds());
    data.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
    });
  });

  test('one rotating KMS key, usable by CloudWatch for the encrypted alarm topic', () => {
    data.resourceCountIs('AWS::KMS::Key', 1);
    data.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
      KeyPolicy: { Statement: Match.arrayWith([Match.objectLike({
        Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      })]) },
    });
    data.hasResourceProperties('AWS::SNS::Topic', { TopicName: `links-${stage}-alarms`, KmsMasterKeyId: Match.anyValue() });
  });

  test('no alarm subscription address is baked into the template', () => {
    data.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  test('prod Data stack has termination protection', () => {
    const stack = synthStage(stage).stacks.find((s) => s.stackName === `Links-${stage}-Data`)!;
    expect(stack.terminationProtection).toBe(cfg.retainData);
  });
});
