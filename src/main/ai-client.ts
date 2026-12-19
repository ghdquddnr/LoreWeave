// OpenAI 호출 (M3-PLAN 2·4절). Responses API + Structured Outputs.
// 재시도·시간 제한·취소는 SDK에 맡긴다. 오류는 작가가 읽을 수 있는 문구로 바꾼다.

import OpenAI, { APIConnectionError, APIError } from 'openai';
import type { Usage } from '../core/ai/cost.ts';

export interface JsonCall {
  model: string;
  system: string;
  user: string;
  schema: { name: string; schema: Record<string, unknown> };
  signal?: AbortSignal;
  /** 출력 토큰 상한 (추론 토큰 포함, 기본 MAX_OUTPUT_TOKENS) */
  maxOutputTokens?: number;
}

export interface JsonResult {
  data: unknown;
  usage: Usage;
  /** 응답에 사용량이 없었다. usage의 0은 쓰지 않은 것이 아니라 모르는 것이다 */
  usageMissing?: boolean;
  /** 실제로 응답한 모델 버전 */
  modelVersion: string;
  latencyMs: number;
}

export interface AiClient {
  /** 키가 맞고 모델을 쓸 수 있는지 확인한다 (생성 호출 없음, 비용 없음) */
  check(model: string): Promise<void>;
  json(call: JsonCall): Promise<JsonResult>;
}

/** 작가에게 보일 오류. kind로 분석을 멈출지(키 문제) 다음 화로 넘어갈지 정한다 */
export class AiError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'model' | 'network' | 'rate-limit' | 'incomplete' | 'other',
  ) {
    super(message);
  }
}

/** 요청을 받아들이지 않은 오류(키·모델·한도). 나머지 화도 실패할 것이므로 멈추고, 처리 전에 거절돼 '응답 없는 요청'으로도 세지 않는다 */
export const REJECTED_KINDS = new Set<AiError['kind']>(['auth', 'model', 'rate-limit']);

const REQUEST_TIMEOUT_MS = 120_000;
export const MAX_OUTPUT_TOKENS = 16_000;

export function toAiError(e: unknown): AiError {
  if (e instanceof AiError) return e;
  if (e instanceof APIConnectionError) return new AiError('OpenAI에 연결할 수 없습니다. 인터넷 연결을 확인하세요.', 'network');
  if (e instanceof APIError) {
    if (e.status === 401) return new AiError('API 키가 올바르지 않습니다. 설정에서 키를 확인하세요.', 'auth');
    if (e.status === 403 || e.status === 404) return new AiError('이 API 키로는 선택한 모델을 쓸 수 없습니다.', 'model');
    if (e.status === 429) return new AiError('요청 한도나 잔액을 넘었습니다. 잠시 뒤 다시 하거나 OpenAI 결제 상태를 확인하세요.', 'rate-limit');
    return new AiError(`OpenAI 오류 (${e.status ?? '알 수 없음'}): ${e.message}`, 'other');
  }
  return new AiError(e instanceof Error ? e.message : String(e), 'other');
}

const OPENAI_API_URL = 'https://api.openai.com/v1';
/** SDK가 읽어 전송 대상이나 청구를 바꾸는 환경 변수. SDK를 올릴 때 다시 확인한다 */
const TARGET_ENV = ['OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_CUSTOM_HEADERS'];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * 보낼 주소. 화면은 OpenAI로 보낸다고 말하므로, 주변 환경 변수가 대상·청구를 바꾸려 하면 조용히 무시하지 않고 보내지 않는다.
 * 예외는 개발 실행(devRun)의 loopback OPENAI_BASE_URL 하나뿐이다 (E2E의 가짜 서버)
 */
function targetUrl(env: NodeJS.ProcessEnv, devRun: boolean): string {
  const set = TARGET_ENV.filter((name) => env[name]?.trim());
  if (set.length === 0) return OPENAI_API_URL;
  const base = env['OPENAI_BASE_URL']?.trim();
  if (devRun && set.length === 1 && base && URL.canParse(base) && LOOPBACK_HOSTS.has(new URL(base).hostname)) return base;
  throw new AiError(`OpenAI에 아무것도 보내지 않았습니다. 환경 변수 ${set.join(', ')} 때문에 전송 대상이나 청구가 달라질 수 있습니다. 환경 변수를 지우고 앱을 다시 시작하세요.`, 'other');
}

/** fetch를 바꿔 끼울 수 있게 둔다 (테스트에서 네트워크 없이 확인). 연결 확인·분석·검사가 모두 여기서 클라이언트를 만든다 */
export function createOpenAiClient(apiKey: string, options: { fetch?: typeof fetch; maxRetries?: number; env?: NodeJS.ProcessEnv; devRun?: boolean } = {}): AiClient {
  const { env = process.env, devRun = false, ...rest } = options;
  // null은 SDK의 환경 변수 기본값을 끈다 (undefined는 끄지 않는다). logLevel은 OPENAI_LOG가 요청 내용을 콘솔에 쓰지 않게 고정한다
  const client = new OpenAI({ apiKey, baseURL: targetUrl(env, devRun), organization: null, project: null, adminAPIKey: null, logLevel: 'warn', timeout: REQUEST_TIMEOUT_MS, maxRetries: 3, ...rest });
  return {
    async check(model) {
      try {
        await client.models.retrieve(model);
      } catch (e) {
        throw toAiError(e);
      }
    },
    async json({ model, system, user, schema, signal, maxOutputTokens }) {
      const started = performance.now();
      let res: OpenAI.Responses.Response;
      try {
        res = await client.responses.create(
          {
            model,
            input: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            text: { format: { type: 'json_schema', name: schema.name, schema: schema.schema, strict: true } },
            reasoning: { effort: 'low' },
            max_output_tokens: maxOutputTokens ?? MAX_OUTPUT_TOKENS,
          },
          { signal },
        );
      } catch (e) {
        throw toAiError(e);
      }
      const u = res.usage;
      const known = typeof u?.input_tokens === 'number' && typeof u.output_tokens === 'number';
      const usage: Usage = {
        inputTokens: u?.input_tokens ?? 0,
        cachedTokens: u?.input_tokens_details?.cached_tokens ?? 0,
        cacheWriteTokens: (u?.input_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens ?? 0,
        outputTokens: u?.output_tokens ?? 0,
      };
      if (res.status !== 'completed') {
        throw Object.assign(new AiError(`응답이 끝나지 않았습니다 (${res.incomplete_details?.reason ?? res.status})`, 'incomplete'), known ? { usage } : {});
      }
      let data: unknown;
      try {
        data = JSON.parse(res.output_text);
      } catch {
        throw Object.assign(new AiError('응답을 JSON으로 읽을 수 없습니다', 'incomplete'), known ? { usage } : {});
      }
      return { data, usage, modelVersion: res.model, latencyMs: Math.round(performance.now() - started), ...(known ? {} : { usageMissing: true }) };
    },
  };
}
