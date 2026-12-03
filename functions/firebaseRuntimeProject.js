// Firebase v1's Firestore wrapper still requires this legacy environment key.
// Cloud Functions may omit it after configuration updates and rejects setting
// it through the API. Use the existing Firebase project configuration instead.
function ensureProjectEnv(env) {
  if (env.GCLOUD_PROJECT) return env.GCLOUD_PROJECT;
  let project = env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT;
  if (!project) project = JSON.parse(env.FIREBASE_CONFIG || '{}').projectId;
  if (typeof project !== 'string' || !project.trim()) {
    throw new Error('Firebase runtime project is not configured');
  }
  env.GCLOUD_PROJECT = project.trim();
  return env.GCLOUD_PROJECT;
}

module.exports = { ensureProjectEnv };
