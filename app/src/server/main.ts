import { DynamoDBPersistenceLayer } from '@aws-lambda-powertools/idempotency/dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LinksApi } from '../core/api.js';
import { SqsClickPublisher } from '../core/sqs-publisher.js';
import { LinkStore } from '../core/store.js';
import { allowAll, jwtAuthorizer } from './auth.js';
import { createApp } from './app.js';

// Configuration comes from the task definition: plain values as environment variables, the IP salt
// injected by ECS from Secrets Manager. Locally, docker-compose.yml sets the same names.
const logger = new Logger({ serviceName: 'links' });

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    logger.error(`${name} is not set`);
    process.exit(1);
  }
  return value;
}

const dynamodb = new DynamoDBClient({});
const store = new LinkStore(DynamoDBDocumentClient.from(dynamodb, { marshallOptions: { removeUndefinedValues: true } }), env('TABLE_NAME'));
const salt = env('IP_HASH_SALT');

const api = new LinksApi({
  store,
  logger,
  idempotency: new DynamoDBPersistenceLayer({ tableName: env('IDEMPOTENCY_TABLE_NAME'), awsSdkV3Client: dynamodb }),
  clicks: new SqsClickPublisher(new SQSClient({}), env('CLICK_QUEUE_URL')),
  salt: async () => salt,
});

let authorize = allowAll;
if (process.env.AUTH_DISABLED === 'true') {
  logger.warn('AUTH_DISABLED=true: write and stats routes are open. Local development only.');
} else {
  authorize = jwtAuthorizer({
    issuer: env('JWT_ISSUER'),
    audience: env('JWT_AUDIENCE').split(','),
    jwksUrl: env('JWKS_URL'),
  });
}

const port = Number(process.env.PORT ?? 8080);
const { server, drain } = createApp({ api, authorize, logger });
server.listen(port, () => logger.info('listening', { port }));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    logger.info('shutting down', { signal });
    // stopTimeout in the task definition is 30 s; give up a little before ECS sends SIGKILL.
    setTimeout(() => process.exit(1), 25_000).unref();
    await drain();
    process.exit(0);
  });
}
