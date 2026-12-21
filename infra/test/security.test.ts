// Posture checks across every stack of both stages. These are deliberately blunt: they fail on any
// new resource that does not meet the bar, not only on the ones written so far.
import { App, Validations } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { STAGES } from '../lib/config';
import { buildStage } from '../lib/stage';
import { actionsOf, appContext, STAGE_NAMES, statements, synthStage } from './helpers';

// The only actions allowed on Resource "*", each because the service has no resource-level permissions for it.
const ALLOWED_ON_ANY_RESOURCE = new Set(['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'ecr:GetAuthorizationToken']);

describe.each(STAGE_NAMES)('security posture (%s)', (stage) => {
  const s = synthStage(stage);
  const templates: [string, Template][] = [['data', s.data], ['workers', s.workers], ['serverless', s.serverless], ['fargate', s.fargate], ['deploy', s.deploy]];

  test.each(templates)('%s: no wildcard actions, and "*" resources only where a service offers nothing narrower', (_name, t) => {
    for (const { owner, statement } of statements(t)) {
      if (statement.Effect !== 'Allow') continue;
      for (const action of actionsOf(statement)) {
        expect([owner, action]).not.toEqual([owner, '*']);
        expect([owner, action]).not.toEqual([owner, expect.stringMatching(/:\*$/)]);
      }
      if (statement.Resource === '*') {
        for (const action of actionsOf(statement)) expect({ owner, action, allowed: ALLOWED_ON_ANY_RESOURCE.has(action) }).toEqual({ owner, action, allowed: true });
      }
    }
  });

  test.each(templates)('%s: no AWS managed policies on any role', (_name, t) => {
    for (const [id, role] of Object.entries(t.findResources('AWS::IAM::Role'))) {
      // One exception: aws-cdk-lib's own provider that strips the default security group's rules
      // (Vpc restrictDefaultSecurityGroup). Its role comes with AWSLambdaBasicExecutionRole.
      if (id.startsWith('CustomVpcRestrictDefaultSGCustomResourceProviderRole')) continue;
      const managed = JSON.stringify(role.Properties.ManagedPolicyArns ?? []);
      expect(managed).not.toContain('arn:aws:iam::aws:policy');
      expect(managed).not.toMatch(/iam::aws:policy/);
    }
  });

  test.each(templates)('%s: S3 buckets block public access, encrypt, and refuse plain HTTP', (_name, t) => {
    for (const [id, b] of Object.entries(t.findResources('AWS::S3::Bucket'))) {
      expect(b.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
      expect(b.Properties.BucketEncryption).toBeDefined();
      const policy = Object.values(t.findResources('AWS::S3::BucketPolicy')).find((p) => JSON.stringify(p.Properties.Bucket).includes(id));
      expect(JSON.stringify(policy?.Properties.PolicyDocument)).toContain('"aws:SecureTransport":"false"');
    }
  });

  test.each(templates)('%s: queues and topics are KMS-encrypted; tables use the customer-managed key', (_name, t) => {
    for (const type of ['AWS::SQS::Queue', 'AWS::SNS::Topic']) {
      for (const [id, r] of Object.entries(t.findResources(type))) expect({ id, key: !!r.Properties.KmsMasterKeyId }).toEqual({ id, key: true });
    }
    for (const table of Object.values(t.findResources('AWS::DynamoDB::GlobalTable'))) {
      expect(table.Properties.SSESpecification).toEqual({ SSEEnabled: true, SSEType: 'KMS' });
      expect(table.Properties.Replicas[0].PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    }
  });

  test.each(templates)('%s: every log group has a retention', (_name, t) => {
    for (const lg of Object.values(t.findResources('AWS::Logs::LogGroup'))) expect(lg.Properties.RetentionInDays).toBeGreaterThan(0);
  });

  test.each(templates)('%s: nothing is open to the internet except the ALB on 80 and 443', (name, t) => {
    const open = [
      ...Object.values(t.findResources('AWS::EC2::SecurityGroup')).flatMap((g) => g.Properties.SecurityGroupIngress ?? []),
      ...Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')).map((r) => r.Properties),
    ].filter((r: { CidrIp?: string; CidrIpv6?: string }) => r.CidrIp === '0.0.0.0/0' || r.CidrIpv6 === '::/0');
    if (name === 'fargate') expect(open.map((r: { FromPort: number }) => r.FromPort).sort()).toEqual([443, 80]);
    else expect(open).toEqual([]);
  });

  test('cdk-nag AwsSolutions: no finding without a written reason', () => {
    const app = new App({ context: appContext });
    buildStage(app, STAGES[stage]);
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    expect(() => app.synth()).not.toThrow();
  });
});

test('prod is stricter than dev', () => {
  const { dev, prod } = STAGES;
  expect(prod.retainData && !dev.retainData).toBe(true);
  expect(prod.natGateways).toBe(prod.availabilityZones.length);
  expect(prod.fargate.minTasks).toBeGreaterThanOrEqual(2);
  expect(prod.logRetentionDays).toBeGreaterThan(dev.logRetentionDays);
  expect(prod.alarms.p99LatencyMs).toBeLessThan(dev.alarms.p99LatencyMs);
  expect(prod.account).not.toBe(dev.account);
});
