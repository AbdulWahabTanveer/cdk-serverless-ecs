// Creates the two tables in DynamoDB Local with the same keys, index and TTL as infra/lib/data-stack.ts
// (both read src/core/schema.json). Runs directly with Node 24 type stripping:
//   node app/scripts/local-tables.ts [endpoint]
import { CreateTableCommand, DynamoDBClient, ResourceInUseException, UpdateTimeToLiveCommand } from '@aws-sdk/client-dynamodb';
import { pathToFileURL } from 'node:url';
import schema from '../src/core/schema.json' with { type: 'json' };

export const LOCAL_TABLES = { links: 'links-local', idempotency: 'links-local-idempotency' };

export async function createLocalTables(endpoint: string): Promise<void> {
  const db = new DynamoDBClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
  const { table: t, idempotencyTable: i } = schema;
  const create = async (input: ConstructorParameters<typeof CreateTableCommand>[0], ttl: string) => {
    try {
      await db.send(new CreateTableCommand(input));
    } catch (err) {
      if (!(err instanceof ResourceInUseException)) throw err;
    }
    await db.send(new UpdateTimeToLiveCommand({ TableName: input.TableName, TimeToLiveSpecification: { AttributeName: ttl, Enabled: true } }));
  };
  await create({
    TableName: LOCAL_TABLES.links,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: t.partitionKey, AttributeType: 'S' }, { AttributeName: t.sortKey, AttributeType: 'S' },
      { AttributeName: t.byDayIndex.partitionKey, AttributeType: 'S' }, { AttributeName: t.byDayIndex.sortKey, AttributeType: 'N' },
    ],
    KeySchema: [{ AttributeName: t.partitionKey, KeyType: 'HASH' }, { AttributeName: t.sortKey, KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [{
      IndexName: t.byDayIndex.name,
      KeySchema: [{ AttributeName: t.byDayIndex.partitionKey, KeyType: 'HASH' }, { AttributeName: t.byDayIndex.sortKey, KeyType: 'RANGE' }],
      Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['code', 'uniques'] },
    }],
  }, t.ttlAttribute);
  await create({
    TableName: LOCAL_TABLES.idempotency,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: i.partitionKey, AttributeType: 'S' }],
    KeySchema: [{ AttributeName: i.partitionKey, KeyType: 'HASH' }],
  }, i.ttlAttribute);
  db.destroy();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const endpoint = process.argv[2] ?? `http://127.0.0.1:${process.env.DDB_PORT ?? 18000}`;
  await createLocalTables(endpoint);
  process.stdout.write(`tables ready at ${endpoint}\n`);
}
