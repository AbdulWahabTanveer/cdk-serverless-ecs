import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Handlers read their configuration at import time, so every test file gets a fresh module graph.
    isolate: true,
    env: {
      POWERTOOLS_TRACE_ENABLED: 'false',
      POWERTOOLS_LOG_LEVEL: 'SILENT',
      POWERTOOLS_METRICS_NAMESPACE: 'Links',
      POWERTOOLS_SERVICE_NAME: 'links',
      AWS_REGION: 'us-east-1',
      // Never let a test pick up real credentials from this machine; every AWS call is mocked or local.
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_SESSION_TOKEN: '',
      AWS_PROFILE: '',
      AWS_CONFIG_FILE: '/nonexistent',
      AWS_SHARED_CREDENTIALS_FILE: '/nonexistent',
    },
  },
});
