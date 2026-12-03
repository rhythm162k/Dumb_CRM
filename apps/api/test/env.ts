export const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/?replicaSet=crm&directConnection=true';

export const TEST_MONGODB_DB = process.env.TEST_MONGODB_DB ?? 'crm_test';

if (!/^[a-zA-Z0-9_-]+_test$/.test(TEST_MONGODB_DB)) {
  throw new Error('Refusing to run tests: TEST_MONGODB_DB must end with _test');
}
