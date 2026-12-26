// The account IDs, certificate ARNs and issuers are placeholders. This has never been deployed.
import * as path from 'path';
import { Runtime } from 'aws-cdk-lib/aws-lambda';

export type StageName = 'dev' | 'prod';

export interface StageConfig {
  readonly stage: StageName;
  readonly account: string;
  readonly region: string;
  /** Written down so synth works without credentials (cdk.context.json has the matching lookup result). */
  readonly availabilityZones: string[];
  readonly vpcCidr: string;
  readonly natGateways: number;
  readonly retainData: boolean;
  readonly logRetentionDays: number;

  readonly auth: { readonly issuer: string; readonly audience: string[]; readonly jwksUrl: string };

  readonly lambda: {
    readonly memoryMb: number;
  };
  /** Requests per second for the whole stage. */
  readonly api: { readonly rateLimit: number; readonly burstLimit: number };

  readonly fargate: {
    readonly cpu: 256 | 512 | 1024;
    readonly memoryMiB: number;
    readonly minTasks: number;
    readonly maxTasks: number;
    readonly certificateArn: string;
    readonly containerInsights: 'enabled' | 'enhanced';
  };

  readonly alarms: {
    readonly p99LatencyMs: number;
    readonly serverErrorsPerMinute: number;
  };
  /** Per client IP. */
  readonly wafRateLimitPer5Min: number;

  readonly github: {
    readonly environment: string;
    /** AWS allows one GitHub OIDC provider per account, so an account that has one must reuse it. */
    readonly existingOidcProviderArn?: string;
  };
}

export const STAGES: Record<StageName, StageConfig> = {
  dev: {
    stage: 'dev',
    account: '111111111111',
    region: 'us-east-1',
    availabilityZones: ['us-east-1a', 'us-east-1b'],
    vpcCidr: '10.40.0.0/16',
    natGateways: 1,
    retainData: false,
    logRetentionDays: 14,
    auth: { issuer: 'https://auth.dev.example.com/', audience: ['links-api'], jwksUrl: 'https://auth.dev.example.com/.well-known/jwks.json' },
    lambda: { memoryMb: 512 },
    api: { rateLimit: 50, burstLimit: 100 },
    fargate: {
      cpu: 256, memoryMiB: 512, minTasks: 1, maxTasks: 2,
      certificateArn: 'arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000001',
      containerInsights: 'enabled',
    },
    alarms: { p99LatencyMs: 1500, serverErrorsPerMinute: 5 },
    wafRateLimitPer5Min: 1000,
    github: { environment: 'dev' },
  },
  prod: {
    stage: 'prod',
    account: '222222222222',
    region: 'us-east-1',
    availabilityZones: ['us-east-1a', 'us-east-1b', 'us-east-1c'],
    vpcCidr: '10.50.0.0/16',
    natGateways: 3,
    retainData: true,
    logRetentionDays: 90,
    auth: { issuer: 'https://auth.example.com/', audience: ['links-api'], jwksUrl: 'https://auth.example.com/.well-known/jwks.json' },
    lambda: { memoryMb: 1024 },
    api: { rateLimit: 500, burstLimit: 1000 },
    fargate: {
      cpu: 512, memoryMiB: 1024, minTasks: 2, maxTasks: 10,
      certificateArn: 'arn:aws:acm:us-east-1:222222222222:certificate/00000000-0000-0000-0000-000000000002',
      containerInsights: 'enhanced',
    },
    alarms: { p99LatencyMs: 800, serverErrorsPerMinute: 10 },
    wafRateLimitPer5Min: 2000,
    github: { environment: 'prod' },
  },
};

export const REPO = { owner: 'AbdulWahabTanveer', name: 'cdk-serverless-ecs' } as const;

// Move together with app/Dockerfile and the workflows.
export const LAMBDA_RUNTIME = Runtime.NODEJS_24_X;
export const NODE_TARGET = 'node24';

/** The `cdk bootstrap` default. */
export const CDK_QUALIFIER = 'hnb659fds';

export const APP_DIR = path.join(__dirname, '..', '..', 'app');
