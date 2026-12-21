import * as path from 'path';
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat, SourceMapMode } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { APP_DIR, LAMBDA_RUNTIME, NODE_TARGET, StageConfig } from '../config';
import { acceptFinding } from '../nag';

export interface ServiceFunctionProps {
  readonly config: StageConfig;
  /** File under app/src/lambda, without the extension. */
  readonly entry: string;
  readonly description: string;
  readonly timeout: Duration;
  readonly environment?: Record<string, string>;
  readonly memoryMb?: number;
}

/**
 * Every function in the service is built the same way: ARM64, Node.js 24, bundled locally with
 * esbuild (no Docker), X-Ray active tracing, JSON logs into a log group with a retention, and its
 * own role that can write only to that log group. No AWS managed policy is attached, so the
 * function's permissions are exactly the grants its stack adds.
 */
export class ServiceFunction extends Construct {
  readonly fn: NodejsFunction;
  readonly role: iam.Role;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: ServiceFunctionProps) {
    super(scope, id);
    const { config } = props;
    const name = `links-${config.stage}-${props.entry}`;

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/lambda/${name}`,
      retention: config.logRetentionDays,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `${name}: logs to its own log group; everything else is granted by the stack`,
    });
    this.logGroup.grantWrite(this.role);

    this.fn = new NodejsFunction(this, 'Function', {
      functionName: name,
      description: props.description,
      entry: path.join(APP_DIR, 'src', 'lambda', `${props.entry}.ts`),
      projectRoot: APP_DIR,
      depsLockFilePath: path.join(APP_DIR, 'package-lock.json'),
      runtime: LAMBDA_RUNTIME,
      architecture: lambda.Architecture.ARM_64,
      memorySize: props.memoryMb ?? config.lambda.memoryMb,
      timeout: props.timeout,
      role: this.role,
      logGroup: this.logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel.INFO,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      tracing: lambda.Tracing.ACTIVE,
      reservedConcurrentExecutions: config.lambda.reservedConcurrency,
      environment: {
        POWERTOOLS_SERVICE_NAME: 'links',
        POWERTOOLS_METRICS_NAMESPACE: 'Links',
        NODE_OPTIONS: '--enable-source-maps',
        ...props.environment,
      },
      bundling: {
        target: NODE_TARGET,
        format: OutputFormat.CJS,
        minify: true,
        sourceMap: true,
        sourceMapMode: SourceMapMode.DEFAULT, // a separate .map file in the zip; INLINE doubles the bundle
        // The SDK is bundled rather than taken from the runtime, so the code runs on the exact SDK
        // version the tests ran against. It costs a few milliseconds of cold start.
        externalModules: [],
        forceDockerBundling: false,
      },
    });

    acceptFinding(this.role, 'IAM5[Resource::*]',
      'Only xray:PutTraceSegments and xray:PutTelemetryRecords (added by active tracing) use "*": X-Ray has no resource-level permissions for them.');
    acceptFinding(this.fn, 'L1',
      'Pinned to Node.js 24 so Lambda, the container image (node:24) and CI run the same major; LAMBDA_RUNTIME in lib/config.ts moves all of them together.');
  }
}
