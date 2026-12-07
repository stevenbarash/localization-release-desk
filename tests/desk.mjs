import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

async function listen(server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return server.address().port;
}

export async function startDesk(t, cms, { deterministicDrafts = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'desk-workflow-'));
  const control = join(directory, 'flag');
  const setFlag = value => writeFileSync(control, value);
  setFlag('on');
  let cmsBehavior;
  const traffic = [];
  const gateway = createServer(async (req, res) => {
    try {
      const name = req.url.split('/').at(-1);
      const body = JSON.parse(await new Response(req).text());
      if (['lookup_receipt', 'publish_translation'].includes(name)) {
        traffic.push({ name, payload: body });
        if (cmsBehavior === 'unconfirmed' && name === 'publish_translation') {
          res.writeHead(503).end();
          return;
        }
      }
      const outcome = await cms.rpc(name, body);
      if (outcome?.status === 'published' && cmsBehavior === 'flag-provider-down-after-commit') setFlag('provider-error');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome));
    } catch {
      res.writeHead(502).end();
    }
  });
  const cmsPort = await listen(gateway);
  const socket = createServer();
  const port = await listen(socket);
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  const url = `http://127.0.0.1:${port}`;
  const reviewerCode = crypto.randomUUID();
  const env = {
    PATH: process.env.PATH,
    XDG_DATA_HOME: directory, // Isolate the SDK's local Vercel CLI and OIDC token caches.
    __NEXT_PROCESSED_ENV: '1', // Do not load a developer's linked .env.local in these tests.
    NEXT_TELEMETRY_DISABLED: '1',
    WORKFLOW_TARGET_WORLD: 'local', WORKFLOW_LOCAL_DATA_DIR: directory, WORKFLOW_LOCAL_BASE_URL: url,
    // With the deterministic shortcut off, the real SDK fails locally before
    // transport: this child has neither a Gateway key nor an OIDC token.
    ...(deterministicDrafts ? { DESK_LOCAL_TEST_FLAG_FILE: control } : { GATEWAY_MODEL_ID: 'openai/gpt-4.1-mini' }),
    CMS_URL: `http://127.0.0.1:${cmsPort}`, CMS_SERVER_KEY: cms.key,
    DEMO_REVIEWER_CODE: reviewerCode, SESSION_SIGNING_SECRET: crypto.randomUUID(),
  };
  let stop;
  const start = async () => {
    const next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)],
      { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(next, 'exit');
    stop = async () => { if (next.exitCode === null) next.kill(); await exited; };
    let ready = false;
    for await (const line of createInterface({ input: next.stdout })) {
      if (/Ready/i.test(line)) { ready = true; break; }
    }
    assert.ok(ready, 'local Next server started');
  };
  t.after(async () => {
    await stop?.();
    gateway.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await start();

  async function request(path, { cookie, method = 'GET', body, origin = url } = {}) {
    return fetch(url + path, { method, signal: AbortSignal.timeout(12_000),
      headers: { ...(cookie && { cookie }), ...(method === 'POST' && { origin, 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
  async function session() {
    const res = await request('/api/session', { method: 'POST', body: { code: reviewerCode } });
    assert.equal(res.status, 201);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { caseId } = await res.json();
    return { caseId, cookie,
      get: path => request(path, { cookie }),
      post: (path, body, origin) => request(path, { method: 'POST', body, cookie, origin }),
    };
  }
  return { url, reviewerCode, session, request, traffic, setFlag, setCmsBehavior: behavior => { cmsBehavior = behavior; },
    restart: async () => { await stop(); await start(); } };
}
