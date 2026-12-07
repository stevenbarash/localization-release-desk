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
const source = { revision: 1, english: 'Return within 14 days of delivery. Final Sale items are excluded.',
  anchor: 'delivery', days: 14, exclusion: 'Final Sale' };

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

const reasoningUsage = {
  inputTokens: { total: 240 },
  outputTokens: { total: 768, text: 0, reasoning: 768 },
  raw: { detail: privateDetail },
};

test('a reasoning-only response at the token limit leaves no draft and logs only safe usage', async t => {
  setEnv(t, 'GATEWAY_MODEL_ID', 'stealth/tinsel-alpha');
  setEnv(t, 'AI_GATEWAY_API_KEY', 'offline-sdk-test-key');
  const info = t.mock.method(console, 'info', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', () => Response.json({
    content: [{ type: 'reasoning', text: privateDetail }],
    finishReason: { unified: 'length', raw: privateDetail },
    usage: reasoningUsage,
  }));
  await assert.rejects(generateTranslation(source), error => {
    assert.deepEqual(classifyGenerationFailure(error), { code: 'incomplete_output', name: 'AI_NoOutputGeneratedError' });
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(info.mock.calls.map(({ arguments: args }) => args), [['Draft generation response', {
    modelId: 'stealth/tinsel-alpha',
    maxOutputTokens: 8192,
    finishReason: 'length',
    inputTokens: 240,
    outputTokens: 768,
    reasoningTokens: 768,
    textTokens: 0,
  }]]);
});

test('truncated JSON and malformed completed output stay distinct', async t => {
  setEnv(t, 'GATEWAY_MODEL_ID', 'openai/gpt-5');
  setEnv(t, 'AI_GATEWAY_API_KEY', 'offline-sdk-test-key');
  t.mock.method(console, 'info', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected transport call');
  });
  fetch.mock.mockImplementationOnce(() => Response.json({
    content: [{ type: 'text', text: '{"russian":"Можно вернуть то' }],
    finishReason: { unified: 'length' },
    usage: reasoningUsage,
  }));
  fetch.mock.mockImplementationOnce(() => Response.json({
    content: [{ type: 'text', text: JSON.stringify({ russian: 'Можно вернуть товар.', reviewerNote: ' ' }) }],
    finishReason: { unified: 'stop' },
    usage: reasoningUsage,
  }), 1);
  await assert.rejects(generateTranslation(source), error => {
    assert.deepEqual(classifyGenerationFailure(error), { code: 'incomplete_output', name: 'AI_NoObjectGeneratedError' });
    return true;
  });
  await assert.rejects(generateTranslation(source), error => {
    assert.deepEqual(classifyGenerationFailure(error), { code: 'invalid_output', name: 'AI_NoObjectGeneratedError' });
    return true;
  });
});

test('unexpected provider finish reasons and counts do not enter diagnostics', async t => {
  setEnv(t, 'GATEWAY_MODEL_ID', 'openai/gpt-5');
  setEnv(t, 'AI_GATEWAY_API_KEY', 'offline-sdk-test-key');
  const info = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', () => Response.json({
    content: [],
    finishReason: { unified: privateDetail, raw: privateDetail },
    usage: {
      inputTokens: { total: -1 },
      outputTokens: { total: 1.5, reasoning: privateDetail, text: 0 },
    },
  }));
  await assert.rejects(generateTranslation(source), NoOutputGeneratedError.isInstance);
  assert.deepEqual(info.mock.calls.map(({ arguments: args }) => args), [['Draft generation response', {
    modelId: 'openai/gpt-5',
    maxOutputTokens: 768,
    finishReason: 'unknown',
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    textTokens: 0,
  }]]);
});

const validCopy = {
  russian: 'Верните товар в течение 14 дней с момента доставки. Товары Final Sale возврату не подлежат.',
  reviewerNote: 'The 14-day window starts at delivery. Final Sale items cannot be returned.',
};
for (const [modelId, cap, reasoning] of [['stealth/tinsel-alpha', 8192, 1000], ['openai/gpt-5', 768, 200]]) {
  test(`${modelId} returns a schema-validated draft in one call with its bounded output budget`, async t => {
    setEnv(t, 'GATEWAY_MODEL_ID', modelId);
    setEnv(t, 'AI_GATEWAY_API_KEY', 'offline-sdk-test-key');
    t.mock.method(console, 'info', () => {});
    const fetch = t.mock.method(globalThis, 'fetch', (_input, init) => {
      const { maxOutputTokens } = JSON.parse(init.body);
      const text = 120;
      if (maxOutputTokens < reasoning + text) return Response.json({
        content: [],
        finishReason: { unified: 'length' },
        usage: { inputTokens: { total: 357 }, outputTokens: { total: 0, reasoning: 0, text: 0 } },
      });
      return Response.json({
        content: [{ type: 'reasoning', text: privateDetail }, { type: 'text', text: JSON.stringify(validCopy) }],
        finishReason: { unified: 'stop' },
        usage: { inputTokens: { total: 357 }, outputTokens: { total: reasoning + text, reasoning, text } },
        providerMetadata: { gateway: { generationId: 'gen_test' } },
      });
    });
    const { durationMs, ...draft } = await generateTranslation(source);
    assert.deepEqual(draft, { ...validCopy, modelId, generationId: 'gen_test' });
    assert.ok(durationMs >= 0);
    assert.equal(fetch.mock.callCount(), 1);
    const request = JSON.parse(fetch.mock.calls[0].arguments[1].body);
    assert.equal(request.maxOutputTokens, cap);
    assert.equal(request.responseFormat.type, 'json');
    const { properties, required } = request.responseFormat.schema;
    assert.deepEqual(required, ['russian', 'reviewerNote']);
    assert.equal(properties.russian.maxLength, 1200);
    assert.equal(properties.reviewerNote.maxLength, 360);
  });
}
