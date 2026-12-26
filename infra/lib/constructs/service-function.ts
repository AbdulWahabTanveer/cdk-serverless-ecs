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

/** The role is made here, not by CDK, so it doesn't get AWSLambdaBasicExecutionRole: it can write to its own log group and nothing else. */
export class ServiceFunction extends Construct {
  readonly fn: NodejsFunction;

  constructor(scope: Construct, id: string, props: ServiceFunctionProps) {
    super(scope, id);
    const { config } = props;
    const name = `links-${config.stage}-${props.entry}`;

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/lambda/${name}`,
      retention: config.logRetentionDays,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `${name}: logs to its own log group; everything else is granted by the stack`,
    });
    logGroup.grantWrite(role);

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
      role,
      logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel.INFO,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      tracing: lambda.Tracing.ACTIVE,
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
        sourceMapMode: SourceMapMode.DEFAULT,
        // Bundle the AWS SDK too, so production runs the version the tests ran.
        externalModules: [],
      },
    });

    acceptFinding(role, 'IAM5[Resource::*]',
      'Only xray:PutTraceSegments and xray:PutTelemetryRecords (added by active tracing) use "*": X-Ray has no resource-level permissions for them.');
    acceptFinding(this.fn, 'L1',
      'Pinned to Node.js 24 so Lambda, the container image (node:24) and CI run the same major; LAMBDA_RUNTIME in lib/config.ts moves all of them together.');
  }
}
