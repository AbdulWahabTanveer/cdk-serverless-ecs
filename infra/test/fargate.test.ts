import { Match } from 'aws-cdk-lib/assertions';
import { STAGES } from '../lib/config';
import { STAGE_NAMES, synthStage } from './helpers';

describe.each(STAGE_NAMES)('Fargate stack (%s)', (stage) => {
  const { fargate: t } = synthStage(stage);
  const cfg = STAGES[stage];

  test('VPC: public and private subnets per AZ, NAT per config, free gateway endpoints, rejected-traffic flow logs', () => {
    t.resourceCountIs('AWS::EC2::Subnet', cfg.availabilityZones.length * 2);
    t.resourceCountIs('AWS::EC2::NatGateway', cfg.natGateways);
    const endpoints = Object.values(t.findResources('AWS::EC2::VPCEndpoint'));
    expect(endpoints.map((e) => e.Properties.VpcEndpointType ?? 'Gateway')).toEqual(['Gateway', 'Gateway']);
    expect(JSON.stringify(endpoints)).toContain('dynamodb');
    t.hasResourceProperties('AWS::EC2::FlowLog', { TrafficType: 'REJECT' });
  });

  test('task: Graviton, read-only root filesystem, non-root, init process, health check, non-blocking logs', () => {
    t.hasResourceProperties('AWS::ECS::TaskDefinition', {
      RequiresCompatibilities: ['FARGATE'],
      Cpu: String(cfg.fargate.cpu),
      Memory: String(cfg.fargate.memoryMiB),
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      ContainerDefinitions: [Match.objectLike({
        ReadonlyRootFilesystem: true,
        User: '1000:1000',
        LinuxParameters: { InitProcessEnabled: true },
        StopTimeout: 30,
        HealthCheck: Match.objectLike({ Command: Match.arrayWith(['CMD', 'node']) }),
        LogConfiguration: Match.objectLike({ LogDriver: 'awslogs', Options: Match.objectLike({ mode: 'non-blocking' }) }),
        PortMappings: [Match.objectLike({ ContainerPort: 8080 })],
      })],
    });
  });

  test('the salt comes from Secrets Manager, auth is always on, and nothing secret sits in the environment', () => {
    const container = Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0]!.Properties.ContainerDefinitions[0];
    expect(container.Secrets).toEqual([expect.objectContaining({ Name: 'IP_HASH_SALT', ValueFrom: expect.anything() })]);
    const env = Object.fromEntries(container.Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    expect(env).toMatchObject({ JWT_ISSUER: cfg.auth.issuer, JWT_AUDIENCE: cfg.auth.audience.join(','), JWKS_URL: cfg.auth.jwksUrl });
    expect(env).not.toHaveProperty('AUTH_DISABLED');
    expect(env).not.toHaveProperty('IP_HASH_SALT');
  });

  test('service: private subnets, no public IP, never below capacity, circuit breaker and alarm-based rollback', () => {
    t.hasResourceProperties('AWS::ECS::Service', {
      LaunchType: 'FARGATE',
      DesiredCount: cfg.fargate.minTasks,
      NetworkConfiguration: { AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'DISABLED' }) },
      DeploymentConfiguration: {
        MinimumHealthyPercent: 100,
        MaximumPercent: 200,
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        Alarms: { AlarmNames: [Match.anyValue()], Enable: true, Rollback: true },
      },
      EnableExecuteCommand: false,
    });
    t.hasResourceProperties('AWS::ECS::Cluster', {
      ClusterSettings: [{ Name: 'containerInsights', Value: cfg.fargate.containerInsights }],
    });
  });

  test('ALB: HTTPS with a modern TLS policy, HTTP redirected, invalid headers dropped, access logs on', () => {
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443, Protocol: 'HTTPS', SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
      Certificates: [{ CertificateArn: cfg.fargate.certificateArn }],
    });
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80, DefaultActions: [Match.objectLike({ Type: 'redirect', RedirectConfig: Match.objectLike({ Port: '443', Protocol: 'HTTPS' }) })],
    });
    const attrs = Object.values(t.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))[0]!.Properties.LoadBalancerAttributes;
    const kv = Object.fromEntries(attrs.map((a: { Key: string; Value: string }) => [a.Key, a.Value]));
    expect(kv).toMatchObject({
      'routing.http.drop_invalid_header_fields.enabled': 'true', 'access_logs.s3.enabled': 'true',
      'deletion_protection.enabled': String(cfg.retainData), 'idle_timeout.timeout_seconds': '60',
    });
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      TargetType: 'ip', Port: 8080, HealthCheckPath: '/healthz', Matcher: { HttpCode: '200' },
      TargetGroupAttributes: Match.arrayWith([{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }]),
    });
  });

  test('security groups: the internet reaches the ALB only; tasks accept 8080 from the ALB and send HTTPS only', () => {
    const groups = t.findResources('AWS::EC2::SecurityGroup');
    const alb = Object.entries(groups).find(([id]) => id.startsWith('AlbSg'))![1];
    expect(alb.Properties.SecurityGroupIngress.map((r: { FromPort: number; CidrIp: string }) => [r.FromPort, r.CidrIp]).sort())
      .toEqual([[443, '0.0.0.0/0'], [80, '0.0.0.0/0']]);
    const svc = Object.entries(groups).find(([id]) => id.startsWith('ServiceSg'))![1];
    expect(svc.Properties.SecurityGroupIngress ?? []).toEqual([]);
    expect(svc.Properties.SecurityGroupEgress).toEqual([expect.objectContaining({ CidrIp: '0.0.0.0/0', FromPort: 443, ToPort: 443, IpProtocol: 'tcp' })]);
    t.hasResourceProperties('AWS::EC2::SecurityGroupIngress', { FromPort: 8080, ToPort: 8080, SourceSecurityGroupId: Match.anyValue() });
  });

  test('WAF on the ALB: managed rule groups, a per-IP rate limit, logs with the Authorization header redacted', () => {
    t.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL', DefaultAction: { Allow: {} },
      Rules: Match.arrayWith([
        Match.objectLike({ Name: 'AWSManagedRulesAmazonIpReputationList', Priority: 1 }),
        Match.objectLike({ Name: 'AWSManagedRulesCommonRuleSet', Priority: 2 }),
        Match.objectLike({ Name: 'AWSManagedRulesKnownBadInputsRuleSet', Priority: 3 }),
        Match.objectLike({ Name: 'RateLimitPerIp', Action: { Block: {} }, Statement: { RateBasedStatement: { Limit: cfg.wafRateLimitPer5Min, AggregateKeyType: 'IP' } } }),
      ]),
    });
    t.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    t.hasResourceProperties('AWS::WAFv2::LoggingConfiguration', { RedactedFields: [{ SingleHeader: { Name: 'authorization' } }] });
    t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: `aws-waf-logs-links-${stage}` });
  });

  test('autoscaling between min and max on CPU and on requests per target', () => {
    t.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', { MinCapacity: cfg.fargate.minTasks, MaxCapacity: cfg.fargate.maxTasks });
    const metrics = Object.values(t.findResources('AWS::ApplicationAutoScaling::ScalingPolicy'))
      .map((p) => p.Properties.TargetTrackingScalingPolicyConfiguration.PredefinedMetricSpecification.PredefinedMetricType).sort();
    expect(metrics).toEqual(['ALBRequestCountPerTarget', 'ECSServiceAverageCPUUtilization']);
  });

  test('the same alarm set as the serverless front door, plus task health', () => {
    const names = Object.values(t.findResources('AWS::CloudWatch::Alarm')).map((a) => a.Properties.AlarmName).sort();
    expect(names).toEqual(['Api5xx', 'ApiLatencyP99', 'CpuAtMaxScale', 'RunningBelowMinimum', 'UnhealthyTargets'].map((n) => `links-${stage}-fargate-${n}`));
    t.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: `links-${stage}-fargate-ApiLatencyP99`, Threshold: cfg.alarms.p99LatencyMs / 1000 });
    t.hasResourceProperties('AWS::CloudWatch::Dashboard', { DashboardName: `links-${stage}-fargate` });
  });

  test('the task role reaches DynamoDB and SQS only; the execution role reads the salt and pulls the image', () => {
    const policies = Object.entries(t.findResources('AWS::IAM::Policy'));
    const actions = (prefix: string) => policies.filter(([id]) => id.startsWith(prefix))
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) => [s.Action].flat()));
    const task = actions('TaskTaskRoleDefaultPolicy');
    expect(new Set(task.map((a: string) => a.split(':')[0]))).toEqual(new Set(['dynamodb', 'kms', 'sqs']));
    expect(task).not.toContain('secretsmanager:GetSecretValue');
    expect(actions('TaskExecutionRoleDefaultPolicy')).toEqual(expect.arrayContaining(['secretsmanager:GetSecretValue', 'ecr:BatchGetImage', 'logs:PutLogEvents']));
  });
});
