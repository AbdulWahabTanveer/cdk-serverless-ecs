import { CfnOutput, Duration, RemovalPolicy, Size, Stack, StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { APP_DIR, StageConfig } from './config';
import { Alarms, FIVE_MINUTES, ONE_MINUTE } from './constructs/alarms';
import { AlbWaf } from './constructs/waf';
import { DataStack } from './data-stack';
import { grantSecretRead, grantTable } from './grants';
import { acceptFinding } from './nag';

export interface FargateStackProps extends StackProps {
  readonly config: StageConfig;
  readonly data: DataStack;
}

const CONTAINER_PORT = 8080;

/**
 * I didn't use ApplicationLoadBalancedFargateService. It's shorter, but it hides the settings I care
 * about here: read-only root, egress rules, health check timings, deployment alarms.
 */
export class FargateStack extends Stack {
  constructor(scope: Construct, id: string, props: FargateStackProps) {
    super(scope, id, props);
    const { config, data } = props;
    const prefix = `links-${config.stage}`;
    const removalPolicy = config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(config.vpcCidr),
      availabilityZones: config.availabilityZones,
      natGateways: config.natGateways,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      // Free, and they keep DynamoDB traffic and ECR image layers (served from S3) off the NAT bill.
      gatewayEndpoints: {
        DynamoDb: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB },
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
      },
    });
    const flowLogs = new logs.LogGroup(this, 'FlowLogs', { retention: config.logRetentionDays, removalPolicy });
    vpc.addFlowLog('FlowLog', { destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogs), trafficType: ec2.FlowLogTrafficType.REJECT });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: prefix,
      vpc,
      containerInsightsV2: config.fargate.containerInsights === 'enhanced' ? ecs.ContainerInsights.ENHANCED : ecs.ContainerInsights.ENABLED,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      family: `${prefix}-api`,
      cpu: config.fargate.cpu,
      memoryLimitMiB: config.fargate.memoryMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    const appLogs = new logs.LogGroup(this, 'AppLogs', { logGroupName: `/links/${config.stage}/fargate`, retention: config.logRetentionDays, removalPolicy });

    const ipSalt = secretsmanager.Secret.fromSecretCompleteArn(this, 'IpSalt', data.ipSalt.secretArn);
    const container = taskDefinition.addContainer('api', {
      image: ecs.ContainerImage.fromAsset(APP_DIR, { platform: Platform.LINUX_ARM64 }),
      portMappings: [{ containerPort: CONTAINER_PORT, name: 'http' }],
      readonlyRootFilesystem: true,
      user: '1000:1000',
      stopTimeout: Duration.seconds(30),
      linuxParameters: new ecs.LinuxParameters(this, 'Linux', { initProcessEnabled: true }),
      environment: {
        TABLE_NAME: data.table.tableName,
        IDEMPOTENCY_TABLE_NAME: data.idempotencyTable.tableName,
        CLICK_QUEUE_URL: data.clickQueue.queueUrl,
        JWT_ISSUER: config.auth.issuer,
        JWT_AUDIENCE: config.auth.audience.join(','),
        JWKS_URL: config.auth.jwksUrl,
        POWERTOOLS_SERVICE_NAME: 'links',
        POWERTOOLS_LOG_LEVEL: 'INFO',
      },
      // Imported by ARN above, or ECS's automatic grant would write to the Data stack's key policy (see grantSecretRead).
      secrets: { IP_HASH_SALT: ecs.Secret.fromSecretsManager(ipSalt) },
      healthCheck: {
        command: ['CMD', 'node', '-e', `fetch('http://127.0.0.1:${CONTAINER_PORT}/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`],
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(10),
      },
      // Non-blocking drops log lines when CloudWatch is slow. The default blocks the app instead.
      logging: ecs.LogDrivers.awsLogs({ logGroup: appLogs, streamPrefix: 'api', mode: ecs.AwsLogDriverMode.NON_BLOCKING, maxBufferSize: Size.mebibytes(25) }),
    });

    grantTable(taskDefinition.taskRole, data.table, data.key, ['GetItem', 'PutItem', 'Query']);
    grantTable(taskDefinition.taskRole, data.idempotencyTable, data.key, ['GetItem', 'PutItem', 'UpdateItem', 'DeleteItem']);
    data.clickQueue.grantSendMessages(taskDefinition.taskRole);
    grantSecretRead(taskDefinition.obtainExecutionRole(), ipSalt, data.key);
    acceptFinding(taskDefinition, 'ECS2', 'The environment holds only non-secret configuration (table names, queue URL, JWT issuer). The one secret, the IP salt, is injected from Secrets Manager.');
    acceptFinding(taskDefinition.obtainExecutionRole(), 'IAM5[Resource::*]', 'ecr:GetAuthorizationToken, added for the image pull, does not support resource-level permissions; image pulls themselves are scoped to the asset repository.');

    const albSg = new ec2.SecurityGroup(this, 'AlbSg', { vpc, description: 'Public ALB: HTTPS and the HTTP redirect', allowAllOutbound: false });
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS from anywhere');
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP, redirected to HTTPS');
    acceptFinding(albSg, 'EC23', 'Public, internet-facing load balancer: 443 and the 80->443 redirect are open to the internet by design; WAF filters what reaches the listener.');

    const accessLogs = new s3.Bucket(this, 'AlbLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED, // ALB log delivery supports SSE-S3 only
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(config.retainData ? 90 : 14) }],
      // Even in dev: autoDeleteObjects brings a custom-resource Lambda, and the lifecycle rule empties the bucket anyway.
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acceptFinding(accessLogs, 'S1', 'This bucket holds the ALB access logs; logging access to the log bucket itself would need another bucket and adds no audit value here.');

    const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: prefix,
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      dropInvalidHeaderFields: true,
      deletionProtection: config.retainData,
      idleTimeout: Duration.seconds(60), // the container's keepAliveTimeout (65 s) must stay above this
    });
    loadBalancer.logAccessLogs(accessLogs, 'alb');

    const https = loadBalancer.addListener('Https', {
      port: 443,
      certificates: [elbv2.ListenerCertificate.fromArn(config.fargate.certificateArn)],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      open: false,
    });
    loadBalancer.addRedirect({ sourcePort: 80, targetPort: 443, open: false });

    const serviceSg = new ec2.SecurityGroup(this, 'ServiceSg', { vpc, description: 'Tasks: 8080 from the ALB only; egress HTTPS only', allowAllOutbound: false });
    serviceSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'AWS APIs and the JWKS endpoint');

    const service = new ecs.FargateService(this, 'Service', {
      serviceName: `${prefix}-api`,
      cluster,
      taskDefinition,
      desiredCount: config.fargate.minTasks,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [serviceSg],
      assignPublicIp: false,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: Duration.seconds(30),
      enableExecuteCommand: false,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
    });

    const targetGroup = https.addTargets('Api', {
      port: CONTAINER_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service.loadBalancerTarget({ containerName: container.containerName, containerPort: CONTAINER_PORT })],
      healthCheck: {
        path: '/healthz', interval: Duration.seconds(10), timeout: Duration.seconds(5),
        healthyThresholdCount: 2, unhealthyThresholdCount: 3, healthyHttpCodes: '200',
      },
      deregistrationDelay: Duration.seconds(30),
    });
    // addTargets also opens 8080 from the ALB on both security groups.

    new AlbWaf(this, 'Waf', {
      name: prefix,
      resourceArn: loadBalancer.loadBalancerArn,
      rateLimitPer5Min: config.wafRateLimitPer5Min,
      retainLogs: config.retainData,
      logRetentionDays: config.logRetentionDays,
    });

    // This service mostly waits on DynamoDB, so request count is the one that should act first.
    const scaling = service.autoScaleTaskCount({ minCapacity: config.fargate.minTasks, maxCapacity: config.fargate.maxTasks });
    scaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60, scaleOutCooldown: Duration.seconds(60), scaleInCooldown: Duration.seconds(180) });
    scaling.scaleOnRequestCount('Requests', {
      targetGroup, requestsPerTarget: 1000, // per minute; a guess on the low side, not load-tested
      scaleOutCooldown: Duration.seconds(60), scaleInCooldown: Duration.seconds(180),
    });

    const alarms = new Alarms(this, 'Alarms', { topic: data.alarmTopic, prefix: `${prefix}-fargate` });
    const lb = loadBalancer.metrics;
    const tg = targetGroup.metrics;
    const errors5xx = new cloudwatch.MathExpression({
      label: '5xx (targets + load balancer)',
      expression: 'FILL(t, 0) + FILL(l, 0)',
      usingMetrics: {
        t: tg.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: ONE_MINUTE, statistic: 'Sum' }),
        l: lb.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: ONE_MINUTE, statistic: 'Sum' }),
      },
      period: ONE_MINUTE,
    });
    const api5xx = alarms.add('Api5xx', {
      metric: errors5xx,
      threshold: config.alarms.serverErrorsPerMinute,
      description: `More than ${config.alarms.serverErrorsPerMinute} 5xx responses a minute in 3 of the last 5 minutes.`,
      runbook: 'bad-release.md',
    });
    alarms.add('ApiLatencyP99', {
      metric: tg.targetResponseTime({ period: FIVE_MINUTES, statistic: 'p99' }),
      threshold: config.alarms.p99LatencyMs / 1000, evaluationPeriods: 3, datapointsToAlarm: 3,
      description: `p99 target response time above ${config.alarms.p99LatencyMs} ms for 15 minutes.`,
      runbook: 'bad-release.md',
    });
    alarms.add('UnhealthyTargets', {
      metric: tg.unhealthyHostCount({ period: ONE_MINUTE, statistic: 'Maximum' }),
      threshold: 1,
      description: 'At least one task is failing ALB health checks.',
      runbook: 'bad-release.md',
    });
    alarms.add('RunningBelowMinimum', {
      metric: new cloudwatch.Metric({
        namespace: 'ECS/ContainerInsights', metricName: 'RunningTaskCount', statistic: 'Minimum', period: ONE_MINUTE,
        dimensionsMap: { ClusterName: cluster.clusterName, ServiceName: service.serviceName },
      }),
      threshold: config.fargate.minTasks, comparison: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      description: `Fewer than ${config.fargate.minTasks} tasks running.`,
      runbook: 'bad-release.md',
    });
    alarms.add('CpuAtMaxScale', {
      metric: service.metricCpuUtilization({ period: FIVE_MINUTES, statistic: 'Average' }),
      threshold: 85, evaluationPeriods: 3, datapointsToAlarm: 3,
      description: 'CPU above 85% for 15 minutes: autoscaling is at its maximum or not keeping up.',
      runbook: 'bad-release.md',
    });
    // The circuit breaker only sees tasks that never get healthy. This catches a healthy task that returns 5xx.
    service.enableDeploymentAlarms([api5xx.alarmName], { behavior: ecs.AlarmBehavior.ROLLBACK_ON_ALARM });

    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${prefix}-fargate`,
      defaultInterval: Duration.hours(3),
      widgets: [
        [alarms.statusWidget()],
        [
          new cloudwatch.GraphWidget({ title: 'Requests and 5xx', width: 12, left: [lb.requestCount({ statistic: 'Sum' })], right: [errors5xx] }),
          new cloudwatch.GraphWidget({
            title: 'Target response time (s)', width: 12,
            left: ['p50', 'p90', 'p99'].map((s) => tg.targetResponseTime({ statistic: s })),
          }),
        ],
        [
          new cloudwatch.GraphWidget({ title: 'CPU and memory (%)', width: 12, left: [service.metricCpuUtilization(), service.metricMemoryUtilization()] }),
          new cloudwatch.GraphWidget({
            title: 'Tasks: healthy targets / desired', width: 12,
            left: [tg.healthyHostCount({ statistic: 'Minimum' }), tg.unhealthyHostCount({ statistic: 'Maximum' })],
          }),
        ],
      ],
    });

    new CfnOutput(this, 'LoadBalancerDns', { value: loadBalancer.loadBalancerDnsName, description: 'Point the service\'s DNS name (CNAME or alias) here' });
  }
}
