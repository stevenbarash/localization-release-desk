import 'server-only';

export function localTestConfig() {
  if (process.env.VERCEL || process.env.VERCEL_DEPLOYMENT_ID || process.env.WORKFLOW_TARGET_WORLD !== 'local') return;
  return process.env.DESK_LOCAL_TEST_FLAG_FILE;
}
