// 사용량을 모르는 응답이 측정 장부에서 0원이 되어 한도를 우회하지 않는지 (합성 클라이언트, API 호출 없음)
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AiError, MAX_OUTPUT_TOKENS, type AiClient, type JsonCall, type JsonResult } from '../../src/main/ai-client.ts';
import { BudgetExceeded, withBudget } from '../../scripts/lib/budget.ts';
import { rawRecorder, RawRecordError } from '../../scripts/lib/raw-record.ts';
import { readRaw } from '../../scripts/lib/raw-replay.ts';
import { BudgetRefused, callCostBound, withReservation } from '../../scripts/lib/reserve.ts';

const MODEL = 'gpt-6-luna';
const call: JsonCall = { model: MODEL, system: '', user: '본문', schema: { name: 's', schema: {} } };
const bound = callCostBound(MODEL, call, MAX_OUTPUT_TOKENS);

/** ai-client가 사용량 없는 응답에 돌려주는 모양 (usage는 0, usageMissing) */
function missingUsage() {
  const sent = { calls: 0 };
  const client: AiClient = {
    async check() {},
    async json(): Promise<JsonResult> {
      sent.calls++;
      return { data: { findings: [] }, usage: { inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, usageMissing: true, modelVersion: 'x', latencyMs: 1 };
    },
  };
  return { client, sent };
}

test('예약 장부: 사용량 없는 정상 응답은 예약액 전부를 지출로 남기고 다음 호출을 거절한다', async () => {
  const { client, sent } = missingUsage();
  const ai = withReservation(client, { model: MODEL, limitUsd: bound * 1.5 });
  const result = await ai.json(call);
  assert.deepEqual(result.data, { findings: [] });
  assert.equal(ai.ledger().spent, bound);
  assert.equal(ai.ledger().unknownUsage, 1);
  await assert.rejects(ai.json(call), BudgetRefused);
  assert.equal(sent.calls, 1);
});

test('후불 한도: 사용량 없는 응답과 비용을 모르는 오류는 상한으로 세고, 거절된 요청은 세지 않는다', async () => {
  const { client, sent } = missingUsage();
  const ai = withBudget(client, MODEL, bound / 2);
  await ai.json(call);
  assert.equal(ai.spent(), bound);
  assert.equal(ai.unknown(), 1);
  await assert.rejects(ai.json(call), BudgetExceeded);
  assert.equal(sent.calls, 1);

  for (const [kind, expected] of [['network', 1], ['rate-limit', 0], ['auth', 0], ['model', 0]] as const) {
    const failing = withBudget({ async check() {}, async json() { throw new AiError('실패', kind); } }, MODEL, 1);
    await assert.rejects(failing.json(call));
    assert.equal(failing.unknown(), expected, kind);
    assert.equal(failing.spent(), expected * bound, kind);
  }
});

test('원래 응답 기록: 사용량 없는 응답에는 0 usage를 남기지 않고, 기록 실패 때도 장부가 예약액을 남긴다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lw-usage-'));
  try {
    const ok = rawRecorder(dir, 'v');
    ok.startRun('real-1', []);
    await ok.wrap(missingUsage().client).json(call);
    const entry = readRaw(join(dir, 'real-1.jsonl')).attempts[0]!;
    assert.equal(entry.outcome, 'response');
    assert.equal('usage' in entry, false);

    const broken = rawRecorder(dir, 'v', (_path, value) => {
      if ((value as { outcome?: string }).outcome === 'response') throw new Error('디스크 가득 참');
    });
    broken.startRun('real-2', []);
    const ai = withReservation(broken.wrap(missingUsage().client), { model: MODEL, limitUsd: bound * 1.5 });
    await assert.rejects(ai.json(call), RawRecordError);
    assert.equal(ai.ledger().spent, bound);
    assert.equal(ai.ledger().unknownUsage, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
