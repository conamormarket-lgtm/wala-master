const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ensureProjectEnv } = require('./firebaseRuntimeProject');

test('preserves a project already supplied by Firebase', () => {
  const env = { GCLOUD_PROJECT: 'existing', FIREBASE_CONFIG: 'invalid-unused' };
  assert.equal(ensureProjectEnv(env), 'existing');
});
for (const key of ['GOOGLE_CLOUD_PROJECT', 'GCP_PROJECT']) {
  test(`accepts the existing ${key} runtime project`, () => {
    const env = { [key]: 'runtime-project' };
    assert.equal(ensureProjectEnv(env), 'runtime-project');
    assert.equal(env.GCLOUD_PROJECT, 'runtime-project');
  });
}
test('restores the legacy key from FIREBASE_CONFIG without altering other values', () => {
  const env = { FIREBASE_CONFIG: JSON.stringify({ projectId: 'sistema-gestion-3b225' }), KENTA_COLLECTION_SOURCE_TENANT: 'con-amor' };
  const before = { ...env };
  assert.equal(ensureProjectEnv(env), 'sistema-gestion-3b225');
  assert.deepEqual(env, { ...before, GCLOUD_PROJECT: 'sistema-gestion-3b225' });
});
test('fails closed when the project is missing or malformed', () => {
  for (const env of [{}, { FIREBASE_CONFIG: '{}' }, { FIREBASE_CONFIG: '{' }]) {
    assert.throws(() => ensureProjectEnv(env));
    assert.equal(env.GCLOUD_PROJECT, undefined);
  }
});
