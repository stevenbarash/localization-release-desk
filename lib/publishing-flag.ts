import 'server-only';
import { createClient, Reason } from '@vercel/flags-core';
import { readFile } from 'node:fs/promises';
import { localTestConfig } from './workflow-environment';

const flag = 'publishing-enabled';

export async function publishingEnabled() {
  const localConfig = localTestConfig();
  const key = localConfig ? 'vf_server_local-test' : process.env.FLAGS;
  if (!key) return false;

  // Queue invocations do not carry browser flag versions. Read a fresh remote datafile
  // each time; a bundled definition or an earlier positive decision cannot allow writes.
  const client = createClient(key, {
    stream: false, polling: false, vercel: false, buildStep: false, disableMetrics: true,
    fetch: localConfig ? async () => {
      const value = (await readFile(localConfig, 'utf8')).trim();
      if (value !== 'on' && value !== 'off') return new Response(null, { status: 403 });
      return Response.json({ environment: 'development', projectId: 'local-test',
        definitions: { [flag]: { variants: [false, true], environments: { development: value === 'on' ? 1 : 0 } } },
      });
    } : (input, init) => fetch(input, { ...init, cache: 'no-store' }),
  });
  const decision = await client.evaluate<boolean>(flag, false);
  return decision.reason !== Reason.ERROR && decision.metrics?.source === 'remote' && decision.value === true;
}
