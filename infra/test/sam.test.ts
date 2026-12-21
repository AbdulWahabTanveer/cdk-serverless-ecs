// sam/template.yaml is the SAM version of the serverless half. `make sam-validate` checks it is a valid
// template; this checks it has not drifted from the code it describes.
import * as fs from 'fs';
import * as path from 'path';
import schema from '../../app/src/core/schema.json';

const template = fs.readFileSync(path.join(__dirname, '..', '..', 'sam', 'template.yaml'), 'utf8');
const handlers = fs.readdirSync(path.join(__dirname, '..', '..', 'app', 'src', 'lambda'))
  .filter((f) => f.endsWith('.ts') && !['runtime.ts', 'http.ts'].includes(f))
  .map((f) => f.replace(/\.ts$/, ''));

test('every Lambda handler in app/src/lambda has a function in the SAM template', () => {
  expect(handlers).toHaveLength(6);
  for (const h of handlers) {
    expect(template).toContain(`EntryPoints: [src/lambda/${h}.ts]`);
    expect(template).toContain(`Handler: ${h}.handler`);
  }
});

test('the SAM table uses the same keys, index and TTL as the CDK table and DynamoDB Local', () => {
  const t = schema.table;
  for (const s of [
    `{ AttributeName: ${t.partitionKey}, KeyType: HASH }`, `{ AttributeName: ${t.sortKey}, KeyType: RANGE }`,
    `IndexName: ${t.byDayIndex.name}`, `{ AttributeName: ${t.byDayIndex.sortKey}, AttributeType: N }`,
    `TimeToLiveSpecification: { AttributeName: ${t.ttlAttribute}, Enabled: true }`,
    `TimeToLiveSpecification: { AttributeName: ${schema.idempotencyTable.ttlAttribute}, Enabled: true }`,
  ]) expect(template).toContain(s);
});

test('the SAM version keeps the same runtime and architecture', () => {
  expect(template).toContain('Runtime: nodejs24.x');
  expect(template).toContain('Architectures: [arm64]');
  expect(template).toContain('Auth: { Authorizer: NONE }'); // only the redirect route is public
  expect(template.match(/Authorizer: NONE/g)).toHaveLength(1);
});
