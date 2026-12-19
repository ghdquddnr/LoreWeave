// OpenAI 클라이언트와 설정. 네트워크 없이 fetch를 바꿔 끼워 요청 모양, 사용량, 오류 문구를 확인한다.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AiError, createOpenAiClient } from '../../src/main/ai-client.ts';
import { DEFAULT_APPEARANCE } from '../../src/core/appearance.ts';
import { readSettings, updateSettings } from '../../src/main/settings.ts';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function fakeFetch(handler: Handler): { fetch: typeof fetch; requests: { url: string; body: unknown }[] } {
  const requests: { url: string; body: unknown }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetch: fn, requests };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });

const responseBody = (status: string, text: string) => ({
  id: 'resp_1',
  object: 'response',
  created_at: 0,
  status,
  model: 'gpt-6-luna-2026-09',
  incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: {
    input_tokens: 1200,
    input_tokens_details: { cached_tokens: 300, cache_write_tokens: 100 },
    output_tokens: 900,
    output_tokens_details: { reasoning_tokens: 200 },
    total_tokens: 2100,
  },
});

const call = {
  model: 'gpt-6-luna',
  system: '시스템',
  user: '<chapter n="1">본문</chapter>',
  schema: { name: 'chapter_extraction', schema: { type: 'object' } },
};

test('json: 요청 모양 (Structured Outputs strict, 추론 low)과 사용량 해석', async () => {
  const f = fakeFetch(() => json(200, responseBody('completed', '{"summary":"요약"}')));
  const result = await createOpenAiClient('sk-test', { fetch: f.fetch }).json(call);
  assert.deepEqual(result.data, { summary: '요약' });
  assert.equal(result.modelVersion, 'gpt-6-luna-2026-09');
  assert.deepEqual(result.usage, { inputTokens: 1200, cachedTokens: 300, cacheWriteTokens: 100, outputTokens: 900 });
  const body = f.requests[0]!.body as Record<string, unknown>;
  assert.match(f.requests[0]!.url, /\/responses$/);
  assert.equal(body['model'], 'gpt-6-luna');
  assert.deepEqual(body['input'], [
    { role: 'system', content: '시스템' },
    { role: 'user', content: '<chapter n="1">본문</chapter>' },
  ]);
  assert.deepEqual(body['text'], { format: { type: 'json_schema', name: 'chapter_extraction', schema: { type: 'object' }, strict: true } });
  assert.deepEqual(body['reasoning'], { effort: 'low' });
});

test('json: 끝나지 않은 응답은 incomplete 오류 (사용량은 함께 남긴다)', async () => {
  const f = fakeFetch(() => json(200, responseBody('incomplete', '{"summ')));
  await assert.rejects(createOpenAiClient('sk-test', { fetch: f.fetch }).json(call), (e: unknown) => {
    assert.ok(e instanceof AiError);
    assert.equal(e.kind, 'incomplete');
    assert.equal((e as AiError & { usage: { outputTokens: number } }).usage.outputTokens, 900);
    return true;
  });
});

const errorBody = (message: string) => ({ error: { message, type: 'error', code: null, param: null } });

test('오류 문구: 401 키, 404 모델, 429 한도, 연결 실패', async () => {
  const cases: [number, AiError['kind'], RegExp][] = [
    [401, 'auth', /API 키가 올바르지 않습니다/],
    [404, 'model', /모델을 쓸 수 없습니다/],
    [429, 'rate-limit', /한도나 잔액/],
  ];
  for (const [status, kind, message] of cases) {
    const f = fakeFetch(() => json(status, errorBody('x')));
    await assert.rejects(createOpenAiClient('sk-test', { fetch: f.fetch, maxRetries: 0 }).check('gpt-6-luna'), (e: unknown) => {
      assert.ok(e instanceof AiError);
      assert.equal(e.kind, kind);
      assert.match(e.message, message);
      return true;
    });
  }
  const offline = fakeFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(createOpenAiClient('sk-test', { fetch: offline.fetch, maxRetries: 0 }).check('gpt-6-luna'), (e: unknown) => {
    assert.ok(e instanceof AiError);
    return e.kind === 'network';
  });
});

test('check: 모델 조회만 한다 (생성 호출 없음)', async () => {
  const f = fakeFetch(() => json(200, { id: 'gpt-6-luna', object: 'model', created: 0, owned_by: 'openai' }));
  await createOpenAiClient('sk-test', { fetch: f.fetch }).check('gpt-6-luna');
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0]!.url, /\/models\/gpt-6-luna$/);
});

test('설정: 기본값, 모르는 모델은 기본 모델로, 깨진 파일은 기본값, 바꾼 값은 합쳐 저장', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loreweave-settings-'));
  try {
    assert.deepEqual(await readSettings(dir), { lastProject: null, aiModel: 'gpt-6-luna', aiSendConsent: false, appearance: DEFAULT_APPEARANCE });
    await writeFile(join(dir, 'settings.json'), '{ 깨짐');
    assert.equal((await readSettings(dir)).aiModel, 'gpt-6-luna');
    await updateSettings(dir, { lastProject: 'D:/원고' });
    await updateSettings(dir, { aiModel: 'gpt-6.1-sol' });
    assert.deepEqual(await readSettings(dir), { lastProject: 'D:/원고', aiModel: 'gpt-6.1-sol', aiSendConsent: false, appearance: DEFAULT_APPEARANCE });
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ aiModel: 'gpt-unknown' }));
    assert.equal((await readSettings(dir)).aiModel, 'gpt-6-luna');
    assert.doesNotMatch(await readFile(join(dir, 'settings.json'), 'utf8'), /key/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 전송 대상·청구: 주변 환경 변수로 OpenAI가 아닌 곳에 보내거나 다른 조직·프로젝트에 청구되지 않는다. 모두 fake fetch라 밖으로 나가는 것은 없다
const SECRET = 'SECRET-VALUE';
function recording() {
  const sent: { url: string; headers: Headers }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    sent.push({ url, headers: new Headers(init?.headers) });
    return json(200, url.endsWith('/responses') ? responseBody('completed', '{}') : { id: 'gpt-6-luna', object: 'model', created: 0, owned_by: 'openai' });
  }) as typeof fetch;
  return { fetch: fn, sent };
}
const probeCall = { model: 'gpt-6-luna', system: 's', user: 'u', schema: { name: 'x', schema: {} } };

test('전송 대상: 환경 변수가 없으면 확인·생성 모두 api.openai.com에 저장한 키로만 보낸다 (조직·프로젝트 헤더 없음)', async () => {
  const f = recording();
  const client = createOpenAiClient('sk-synthetic', { fetch: f.fetch, env: {} });
  await client.check('gpt-6-luna');
  await client.json(probeCall);
  assert.deepEqual(f.sent.map((r) => r.url), ['https://api.openai.com/v1/models/gpt-6-luna', 'https://api.openai.com/v1/responses']);
  for (const r of f.sent) {
    assert.equal(r.headers.get('authorization'), 'Bearer sk-synthetic');
    assert.equal(r.headers.get('openai-organization'), null);
    assert.equal(r.headers.get('openai-project'), null);
  }
});

test('전송 대상: 대상·청구를 바꾸는 환경 변수가 있으면 만들 때 거절하고 아무것도 보내지 않는다. 값은 안내에 넣지 않는다', () => {
  const f = recording();
  for (const [name, value] of [
    ['OPENAI_BASE_URL', `https://${SECRET}.invalid/v1`],
    ['OPENAI_BASE_URL', 'http://127.0.0.1:1/v1'],
    ['OPENAI_ORG_ID', SECRET],
    ['OPENAI_PROJECT_ID', SECRET],
    ['OPENAI_CUSTOM_HEADERS', `Authorization: ${SECRET}`],
  ] as const) {
    assert.throws(
      () => createOpenAiClient('sk-synthetic', { fetch: f.fetch, env: { [name]: value } }),
      (e: unknown) => e instanceof AiError && e.message.includes(name) && e.message.includes('아무것도 보내지 않았습니다') && !e.message.includes(SECRET),
      name,
    );
  }
  assert.equal(f.sent.length, 0);
});

test('전송 대상: 개발 실행에서만 loopback 가짜 서버를 쓴다. loopback이 아니거나 다른 변수가 함께 있으면 거절한다', async () => {
  for (const base of ['http://127.0.0.1:4567/v1', 'http://localhost:4567/v1', 'http://[::1]:4567/v1']) {
    const f = recording();
    await createOpenAiClient('sk-synthetic', { fetch: f.fetch, devRun: true, env: { OPENAI_BASE_URL: base } }).check('gpt-6-luna');
    assert.equal(f.sent[0]!.url, `${base}/models/gpt-6-luna`);
  }
  const f = recording();
  for (const env of [
    { OPENAI_BASE_URL: 'https://proxy.invalid/v1' },
    { OPENAI_BASE_URL: 'http://127.0.0.1.invalid/v1' },
    { OPENAI_BASE_URL: 'http://127.0.0.1@proxy.invalid/v1' },
    { OPENAI_BASE_URL: 'not a url' },
    { OPENAI_BASE_URL: 'http://127.0.0.1:4567/v1', OPENAI_PROJECT_ID: 'p' },
    { OPENAI_ORG_ID: 'o' },
  ]) {
    assert.throws(() => createOpenAiClient('sk-synthetic', { fetch: f.fetch, devRun: true, env }), AiError, JSON.stringify(env));
  }
  assert.equal(f.sent.length, 0);
});

test('전송 대상: SDK가 읽는 다른 환경 변수(관리자 키·로그·웹훅·API 키)가 실제 환경에 있어도 대상·인증·청구는 그대로다', async () => {
  const names = ['OPENAI_ADMIN_KEY', 'OPENAI_API_KEY', 'OPENAI_LOG', 'OPENAI_WEBHOOK_SECRET'];
  const before = names.map((n) => [n, process.env[n]] as const);
  for (const n of names) process.env[n] = n === 'OPENAI_LOG' ? 'debug' : SECRET;
  try {
    const f = recording();
    const client = createOpenAiClient('sk-synthetic', { fetch: f.fetch, env: process.env });
    await client.check('gpt-6-luna');
    await client.json(probeCall);
    for (const r of f.sent) {
      assert.ok(r.url.startsWith('https://api.openai.com/v1/'));
      assert.ok(![...r.headers.values()].some((v) => v.includes(SECRET)));
      assert.equal(r.headers.get('authorization'), 'Bearer sk-synthetic');
    }
  } finally {
    for (const [n, v] of before) if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
});
