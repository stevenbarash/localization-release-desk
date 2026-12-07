import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GatewayAccessPolicyDeniedError, GatewayAuthenticationError, GatewayModelNotFoundError,
  GatewayRateLimitError, GatewayResponseError,
} from '@ai-sdk/gateway';
import { APICallError, LoadAPIKeyError, NoObjectGeneratedError, NoOutputGeneratedError } from 'ai';
import { classifyGenerationFailure, generateTranslation } from '../lib/translation.ts';

const privateDetail = 'not-for-the-reviewer';
const source = { revision: 1, english: 'Return within 14 days of delivery.', anchor: 'delivery', days: 14, exclusion: 'Final Sale' };

function apiError(statusCode, code) {
  return new APICallError({
    message: privateDetail, statusCode, url: `https://provider.invalid/${privateDetail}`,
    requestBodyValues: { prompt: privateDetail }, responseBody: privateDetail,
    responseHeaders: { 'x-private': privateDetail }, data: { error: { code, message: privateDetail } },
  });
}

for (const [description, error, want] of [
  ['Gateway auth', new GatewayAuthenticationError({ message: privateDetail, cause: privateDetail }), { code: 'authentication', name: 'GatewayAuthenticationError', statusCode: 401 }],
  ['SDK key setup', new LoadAPIKeyError({ message: privateDetail }), { code: 'authentication', name: 'AI_LoadAPIKeyError' }],
  ['HTTP 401 even with a quota code in the provider payload', apiError(401, 'insufficient_quota'), { code: 'authentication', name: 'AI_APICallError', statusCode: 401 }],
  ['wrapped HTTP 401 takes priority over the quota code', new GatewayResponseError({ message: privateDetail, statusCode: 401, cause: apiError(401, 'insufficient_quota') }), { code: 'authentication', name: 'GatewayResponseError', statusCode: 401 }],
  ['rate limit', new GatewayRateLimitError({ message: privateDetail }), { code: 'quota_or_credits', name: 'GatewayRateLimitError', statusCode: 429 }],
  ['known quota code on the SDK cause', new GatewayResponseError({ message: privateDetail, statusCode: 400, cause: apiError(400, 'insufficient_credits') }), { code: 'quota_or_credits', name: 'GatewayResponseError', statusCode: 400 }],
  ['unknown provider code', apiError(400, privateDetail), { code: 'unknown', name: 'AI_APICallError', statusCode: 400 }],
  ['missing model', new GatewayModelNotFoundError({ message: privateDetail, modelId: privateDetail }), { code: 'model_unavailable', name: 'GatewayModelNotFoundError', statusCode: 404 }],
  ['model policy denial', new GatewayAccessPolicyDeniedError({ message: privateDetail, policyIds: [privateDetail] }), { code: 'model_unavailable', name: 'GatewayAccessPolicyDeniedError', statusCode: 403 }],
  ['no object', new NoObjectGeneratedError({ text: privateDetail, response: { id: privateDetail } }), { code: 'invalid_output', name: 'AI_NoObjectGeneratedError' }],
  ['no output', new NoOutputGeneratedError({ message: privateDetail }), { code: 'invalid_output', name: 'AI_NoOutputGeneratedError' }],
  ['Gateway timeout status', new GatewayResponseError({ message: privateDetail, statusCode: 408 }), { code: 'transient_provider', name: 'GatewayResponseError', statusCode: 408 }],
  ['local request deadline', new DOMException(privateDetail, 'TimeoutError'), { code: 'transient_provider', name: 'TimeoutError' }],
  ['provider unavailable', apiError(503, privateDetail), { code: 'transient_provider', name: 'AI_APICallError', statusCode: 503 }],
  ['unknown name and fake status', Object.assign(new Error(privateDetail), { name: privateDetail, statusCode: 402 }), { code: 'unknown' }],
]) {
  test(description, () => assert.deepEqual(classifyGenerationFailure(error), want));
}

function setEnv(t, name, value) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

for (const [label, model, name] of [
  ['absent', undefined, 'MissingGatewayModel'],
  ['blank', ' \n ', 'MissingGatewayModel'],
  ['malformed', 'openai /gpt-4.1-mini', 'InvalidGatewayModel'],
]) {
  test(`${label} model ID fails before transport`, async t => {
    setEnv(t, 'GATEWAY_MODEL_ID', model);
    const transport = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected transport call'); });
    await assert.rejects(generateTranslation(source), error => {
      assert.deepEqual(classifyGenerationFailure(error), { code: 'model_unavailable', name });
      return true;
    });
    assert.equal(transport.mock.callCount(), 0);
  });
}

for (const [mode, name] of [['production', 'GatewayError'], ['development', 'GatewayAuthenticationError']]) {
  test(`the SDK's ${mode} auth wrapper still identifies a pre-transport failure`, async t => {
    const cache = await mkdtemp(join(tmpdir(), 'desk-oidc-'));
    t.after(() => rm(cache, { recursive: true, force: true }));
    setEnv(t, 'XDG_DATA_HOME', cache);
    setEnv(t, 'NODE_ENV', mode);
    setEnv(t, 'GATEWAY_MODEL_ID', 'openai/gpt-4.1-mini');
    setEnv(t, 'AI_GATEWAY_API_KEY', undefined);
    setEnv(t, 'VERCEL_OIDC_TOKEN', undefined);
    const transport = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected transport call'); });
    await assert.rejects(generateTranslation(source), error => {
      assert.deepEqual(classifyGenerationFailure(error), { code: 'authentication', name });
      return true;
    });
    assert.equal(transport.mock.callCount(), 0);
  });
}

test('SDK sends the trimmed model ID once and classifies its HTTP 402 response', async t => {
  setEnv(t, 'GATEWAY_MODEL_ID', '  openai/gpt-4.1-mini \n');
  setEnv(t, 'AI_GATEWAY_API_KEY', 'offline-sdk-test-key');
  const transport = t.mock.method(globalThis, 'fetch', (_input, init) => {
    assert.equal(new Headers(init.headers).get('ai-language-model-id'), 'openai/gpt-4.1-mini');
    return Response.json({ error: { message: privateDetail, type: 'payment_required', code: 'insufficient_credits' } }, { status: 402 });
  });
  await assert.rejects(generateTranslation(source), error => {
    assert.deepEqual(classifyGenerationFailure(error), { code: 'quota_or_credits', name: 'GatewayInternalServerError', statusCode: 402 });
    return true;
  });
  assert.equal(transport.mock.callCount(), 1);
});
