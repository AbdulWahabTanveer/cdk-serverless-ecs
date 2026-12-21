// Everything that differs between dev and prod, in one typed place. Each stage is its own AWS
// account. The account IDs are placeholders: replace them, or pass -c account=... at deploy time.
import * as path from 'path';
import { Runtime } from 'aws-cdk-lib/aws-lambda';

export type StageName = 'dev' | 'prod';

export interface StageConfig {
  readonly stage: StageName;
  readonly account: string;
  readonly region: string;
  /** Fixed, so synth never has to look them up (cdk.context.json holds the matching lookup result). */
  readonly availabilityZones: string[];
  readonly vpcCidr: string;
  /** NAT gateways for the Fargate VPC: 1 in dev (one AZ dependency, ~1/3 of the cost), one per AZ in prod. See docs/adr/0004-nat-strategy.md. */
  readonly natGateways: number;
  /** prod keeps data, logs and keys when a stack is deleted; dev cleans up after itself. */
  readonly retainData: boolean;
  readonly logRetentionDays: number;

  /** Who issues the JWTs for the write and stats routes. Both front doors check the same issuer and audience. */
  readonly auth: { readonly issuer: string; readonly audience: string[]; readonly jwksUrl: string };

  readonly lambda: {
    readonly memoryMb: number;
    /** Optional cap per function. Leave unset in a new account: its regional limit can be as low as 10, and reservations come out of it. */
    readonly reservedConcurrency?: number;
  };
  /** HTTP API stage throttling (requests per second, steady and burst). It is also the Lambda concurrency guard. */
  readonly api: { readonly rateLimit: number; readonly burstLimit: number };

  readonly fargate: {
    readonly cpu: 256 | 512 | 1024;
    readonly memoryMiB: number;
    readonly minTasks: number;
    readonly maxTasks: number;
    /** ACM certificate for the ALB's HTTPS listener (placeholder ARN; create or import one per account). */
    readonly certificateArn: string;
    readonly containerInsights: 'enabled' | 'enhanced';
  };

  readonly alarms: {
    /** p99 latency that pages someone, for either front door. */
    readonly p99LatencyMs: number;
    /** 5xx responses per minute before the error alarm fires. */
    readonly serverErrorsPerMinute: number;
  };
  /** WAF rate-based rule on the ALB: requests per client IP per 5 minutes. */
  readonly wafRateLimitPer5Min: number;

  readonly github: {
    /** The GitHub environment the deploy job runs in; the OIDC role trusts only this environment. */
    readonly environment: string;
    /** An account has at most one GitHub OIDC provider. Set its ARN to reuse an existing one instead of creating it. */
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

/** Node.js 24 everywhere: Lambda runtime, container base image (app/Dockerfile) and CI. Move them together. */
export const LAMBDA_RUNTIME = Runtime.NODEJS_24_X;
export const NODE_TARGET = 'node24';

/** CDK bootstrap qualifier. The deploy role may assume only the bootstrap roles with this qualifier. */
export const CDK_QUALIFIER = 'hnb659fds';

export const APP_DIR = path.join(__dirname, '..', '..', 'app');
