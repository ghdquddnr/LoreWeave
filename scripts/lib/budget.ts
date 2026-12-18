// 측정 스크립트의 비용 한도 (M5-PLAN 4절). 누적 비용이 한도에 닿으면 다음 호출을 보내지 않는다.
// 동시에 보낸 호출은 끝까지 기다리므로 한도를 호출 몇 개만큼 넘을 수 있다 (호출 하나는 $0.01 안팎).
// 사용량을 모르는 호출(사용량 없는 응답, 거절이 아닌 오류)은 0원이 아니라 호출 상한으로 셈하고 건수를 따로 센다.

import { costUsd, type Usage } from '../../src/core/ai/cost.ts';
import { MAX_OUTPUT_TOKENS, REJECTED_KINDS, toAiError, type AiClient } from '../../src/main/ai-client.ts';
import { callCostBound } from './reserve.ts';

export interface BudgetClient extends AiClient {
  /** 지금까지 쓴 비용 (USD). unknown()이 0보다 크면 그 호출들은 실비가 아니라 상한이 들어 있다 */
  spent(): number;
  /** 사용량을 몰라 상한으로 셈한 호출 수 */
  unknown(): number;
}

/** 비용 출력 뒤에 붙인다 */
export const unknownNote = (n: number, what = '상한으로 셈했습니다') => (n ? ` (사용량을 모르는 호출 ${n}건은 ${what})` : '');

export class BudgetExceeded extends Error {
  constructor(limit: number, spent: number) {
    super(`비용 한도 $${limit.toFixed(2)}에 닿아 멈췄습니다 (지금까지 $${spent.toFixed(4)})`);
  }
}

export function withBudget(client: AiClient, model: string, limitUsd: number): BudgetClient {
  let spent = 0;
  let unknown = 0;
  const addBound = (call: Parameters<AiClient['json']>[0]) => {
    spent += callCostBound(model, call, call.maxOutputTokens ?? MAX_OUTPUT_TOKENS);
    unknown++;
  };
  return {
    check: (m) => client.check(m),
    spent: () => spent,
    unknown: () => unknown,
    async json(call) {
      if (spent >= limitUsd) throw new BudgetExceeded(limitUsd, spent);
      try {
        const result = await client.json(call);
        if (result.usageMissing) addBound(call);
        else spent += costUsd(model, result.usage);
        return result;
      } catch (e) {
        const usage = (e as { usage?: Usage }).usage;
        if (usage) spent += costUsd(model, usage);
        else if (!REJECTED_KINDS.has(toAiError(e).kind)) addBound(call);
        throw e;
      }
    },
  };
}
