// 연속성 검사 실행 (M4-PLAN 1·4절). 작가가 [이 화 검사]를 눌렀을 때만 실행한다.
//   - 이 화와 앞 화(파일 이름 번호가 더 작은 화)가 모두 분석돼 있어야 한다. 아니면 먼저 분석한다 (M3)
//   - 앞 화 분석이 하나라도 실패하면 검사하지 않는다 (빠진 사실로 검사하면 놓친 오류가 "문제 없음"처럼 보인다)
//   - 이 화 문장과 근거 문장이 원고에 없는 결과는 저장하지 않는다 (ADR 0001 결정 2)
//   - 검사를 준비한 원고 버전(이 화와 앞 화의 파일 해시)과, 보낼 때·근거를 읽을 때·저장할 때의 버전이 다르면 저장하지 않는다
//     (옛 입력으로 받은 결과를 새 원고로 검증하면 맞는 결과가 버려지거나 위치가 어긋난다). 이미 저장된 결과는 그대로 둔다
//   - 나눠 검사할 때 묶음 하나라도 실패하거나 취소하면, 아직 보내지 않은 묶음은 보내지 않고 그 화는 저장하지 않는다 (이미 보낸 묶음은 기다려 기록한다)
//   - 화 파일은 읽기만 한다

import { costUsd, estimateCheckCost, estimateExtractionTokens } from '../core/ai/cost.ts';
import {
  candidateFacts,
  CHECK_BATCH_SIZE,
  MIN_CONFIDENCE,
  DETECT_PROMPT_VERSION,
  DETECT_SCHEMA,
  DETECT_SYSTEM,
  detectionInput,
  parseDetection,
  selectFacts,
  type Finding,
  type PriorAnalysis,
  type Selection,
} from '../core/ai/detection.ts';
import { mergeFindings, quoteKey, verifyFindings, type PriorLines } from '../core/ai/verify.ts';
import { chapterNumber } from '../core/project/chapters.ts';
import { REJECTED_KINDS, toAiError, type AiClient } from './ai-client.ts';
import type { AiStore } from './ai-db.ts';
import { analysisStates, analyzeChapters, chapterLines, estimate, type AnalysisState, type AnalyzeProgress } from './analyzer.ts';
import { chapterFileNames, chapterHash } from './project-files.ts';

export type CheckState = AnalysisState;

/** 화마다 검사 상태: 없음 / 검사 뒤 그대로 / 검사 뒤 바뀜 (이 화나 근거로 넘긴 앞 화의 본문이 바뀌거나, 앞 화·같은 번호 파일이 늘거나 줄어듦) */
export async function checkStates(root: string, store: AiStore): Promise<Record<string, CheckState>> {
  const files = await chapterFileNames(root);
  const hashes = new Map(await Promise.all(files.map(async (f) => [f, await chapterHash(root, f)] as const)));
  const checked = store.checkedHashes();
  const states: Record<string, CheckState> = {};
  for (const file of files) {
    const c = checked.get(file);
    if (!c) states[file] = 'none';
    else if (relatedSetDiffers(files, file, c.inputs)) states[file] = 'stale';
    else states[file] = [{ file, contentHash: c.contentHash }, ...c.inputs].every((i) => hashes.get(i.file) === i.contentHash) ? 'fresh' : 'stale';
  }
  return states;
}

/**
 * 검사 문맥에 드는 파일의 지금 집합(번호가 이 화 이하인 파일 전부, 이 화 포함)이 검사한 때의 집합(이 화 + inputs)과 다르면 그 차이 나는 파일 이름.
 * 새로 생긴 앞 화, 같은 번호의 다른 파일, 사라진 파일이 해당한다. 번호 없는 파일이나 뒤 화는 문맥이 아니다. 이름 집합으로 비교해 목록 순서는 상관없다
 */
export function relatedSetDifference(files: string[], file: string, inputs: { file: string }[]): string | null {
  const n = chapterNumber(file);
  if (n === null) return null;
  const now = new Set(files.filter((f) => chapterNumber(f) !== null && chapterNumber(f)! <= n));
  const then = new Set([file, ...inputs.map((i) => i.file)]);
  for (const f of now) if (!then.has(f)) return f;
  for (const f of then) if (!now.has(f)) return f;
  return null;
}
const relatedSetDiffers = (files: string[], file: string, inputs: { file: string }[]) => relatedSetDifference(files, file, inputs) !== null;

/** 검사할 화의 앞 화들 (화 순서). 번호가 없거나, 앞 화가 없거나, 번호가 겹치면 검사할 수 없다 */
async function priorFiles(root: string, file: string): Promise<string[]> {
  const n = chapterNumber(file);
  if (n === null) throw new Error('파일 이름에 화 번호가 없어 검사할 수 없습니다');
  const files = (await chapterFileNames(root)).filter((f) => chapterNumber(f) !== null && chapterNumber(f)! <= n);
  const byNumber = new Map<number, string[]>();
  for (const f of files) byNumber.set(chapterNumber(f)!, [...(byNumber.get(chapterNumber(f)!) ?? []), f]);
  const same = [...byNumber.values()].find((fs) => fs.length > 1);
  if (same) throw new Error(`화 번호가 같은 파일이 있어 검사할 수 없습니다: ${same.join(', ')}`);
  const priors = files.filter((f) => f !== file).sort((a, b) => chapterNumber(a)! - chapterNumber(b)!);
  if (priors.length === 0) throw new Error('앞 화가 없어 검사할 수 없습니다');
  return priors;
}

export interface CheckPlan {
  /** 검사 전에 분석할 화 (분석 안 됨 또는 분석 뒤 바뀜) */
  analyze: string[];
  priors: number;
  /** 앞 화 사실이 많아 나눠 검사할 횟수 (어림, 1이면 나누지 않음) */
  batches: number;
  /** 분석과 검사를 합친 예상 비용 (상한) */
  costUsd: number;
}

/** 앞 화 사실 한 줄이 입력에서 차지하는 글자 수 (detectionInput의 형식과 같게 센다) */
const factChars = (f: { entity: string; predicate: string; value: string; quote: string }) =>
  `- ${f.entity} | ${f.predicate} | ${f.value} | 원문: "${f.quote}"\n`.length;
/** 화마다 붙는 <facts chapter="N"> 줄 */
const FACT_BLOCK_CHARS = 40;
/** 분석 전인 화의 사실 수를 어림할 때 사실 한 줄의 글자 수 */
const FACT_CHARS_GUESS = 60;

export async function planCheck(root: string, store: AiStore | null, file: string, model: string): Promise<CheckPlan> {
  const priors = await priorFiles(root, file);
  const states = store ? await analysisStates(root, store) : {};
  const analyze = [...priors, file].filter((f) => states[f] !== 'fresh');
  const extraction = analyze.length ? (await estimate(root, analyze, model)).costUsd : 0;
  // 검사 입력 상한: 앞 화 사실 전부 (분석 전인 화는 추출 출력 상한만큼) + 나눠 검사하는 묶음마다 이 화 본문
  let factCount = 0;
  let factTotal = 0;
  for (const prior of priors) {
    const a = analyze.includes(prior) ? null : store!.analysis(prior);
    const chars = a
      ? a.facts.reduce((n, f) => n + factChars(f), 0)
      : estimateExtractionTokens((await chapterLines(root, prior)).lines.join('\n').length).output;
    factTotal += FACT_BLOCK_CHARS + chars;
    factCount += a ? a.facts.length : Math.ceil(chars / FACT_CHARS_GUESS);
  }
  const batches = Math.max(1, Math.ceil(factCount / CHECK_BATCH_SIZE));
  const chapterChars = (await chapterLines(root, file)).lines.join('\n').length + 200;
  // 묶음마다 출력 상한도 따로 든다
  const check = estimateCheckCost(model, factTotal + batches * chapterChars) + (batches - 1) * estimateCheckCost(model, 0);
  return { analyze, priors: priors.length, batches, costUsd: extraction + check };
}

export interface CheckOutcome {
  /** 검사 전에 분석했으면 그 결과 */
  analysis: AnalyzeProgress | null;
  checked: boolean;
  /** 패널에 보이는 결과 수 (확신도가 MIN_CONFIDENCE 이상) */
  findings: number;
  /** 확신도가 낮아 숨긴 결과 수 */
  lowConfidence: number;
  dropped: number;
  /** 분석과 검사에 쓴 비용 */
  costUsd: number;
  /** 분석·검사에서 사용량을 모르는 호출. costUsd에 없다 */
  unpriced: number;
  /** 검사하지 못했으면 그 이유 */
  stopped: string | null;
}

export interface CheckOptions {
  root: string;
  store: AiStore;
  client: AiClient;
  model: string;
  signal: AbortSignal;
  onProgress?(progress: AnalyzeProgress): void;
  now?(): Date;
  /** 앞 화 사실을 줄이는 방법 (M5 측정용, 기본은 줄이지 않음) */
  selection?: Selection;
  /** 사실이 이보다 많으면 나눠 검사한다 (기본 CHECK_BATCH_SIZE, Infinity면 나누지 않음) */
  batchSize?: number;
  /** 판단 프롬프트 (M9 측정용, 기본은 제품의 DETECT_SYSTEM·DETECT_PROMPT_VERSION) */
  prompt?: { system: string; version: string };
}

/** 모델에 보내기 직전의 검사 요청. 분석이 모두 끝난 뒤에만 만든다 */
export interface PreparedCheck {
  file: string;
  target: { lines: string[]; hash: string };
  priors: string[];
  /** 검사에 쓴 앞 화와 분석할 때의 화 파일 해시 */
  inputs: { file: string; contentHash: string }[];
  facts: ReturnType<typeof candidateFacts>;
  batches: ReturnType<typeof candidateFacts>[];
  /** 묶음마다 보낼 사용자 입력 (detectionInput) */
  users: string[];
}

/** 저장된 분석으로 검사 요청을 만든다. 모델을 부르지 않는다. 분석이 없거나 본문이 바뀌었으면 그 이유를 돌려준다 */
export async function prepareCheck(
  file: string,
  o: Pick<CheckOptions, 'root' | 'store' | 'selection' | 'batchSize'>,
): Promise<PreparedCheck | string> {
  const priors = await priorFiles(o.root, file);
  const target = await chapterLines(o.root, file);
  const targetAnalysis = o.store.analysis(file);
  if (!targetAnalysis || targetAnalysis.contentHash !== target.hash) return '분석한 뒤 본문이 바뀌었습니다. 다시 검사하세요';
  const priorAnalyses: PriorAnalysis[] = [];
  const inputs: { file: string; contentHash: string }[] = [];
  for (const prior of priors) {
    const a = o.store.analysis(prior);
    if (!a) return `분석하지 않은 앞 화가 있습니다: ${prior}`;
    priorAnalyses.push({ chapter: chapterNumber(prior)!, entities: a.entities, facts: a.facts });
    inputs.push({ file: prior, contentHash: a.contentHash });
  }
  const facts = selectFacts(candidateFacts(targetAnalysis.entities, priorAnalyses), o.selection ?? 'all');
  // 사실이 많으면 batchSize개씩 나눠 따로 검사하고 결과를 합친다 (M5: 입력이 길면 모델이 모순을 덜 알아본다)
  const size = o.batchSize ?? CHECK_BATCH_SIZE;
  const batches = facts.length > size ? Array.from({ length: Math.ceil(facts.length / size) }, (_, i) => facts.slice(i * size, (i + 1) * size)) : [facts];
  return { file, target, priors, inputs, facts, batches, users: batches.map((b) => detectionInput(file, target.lines, b)) };
}

/** 나눈 묶음을 동시에 보내는 수 */
const BATCH_CONCURRENCY = 2;

export async function checkChapter(file: string, o: CheckOptions): Promise<CheckOutcome> {
  const now = o.now ?? (() => new Date());
  const outcome: CheckOutcome = { analysis: null, checked: false, findings: 0, lowConfidence: 0, dropped: 0, costUsd: 0, unpriced: 0, stopped: null };
  const stop = (reason: string) => ({ ...outcome, stopped: reason });

  const plan = await planCheck(o.root, o.store, file, o.model);
  if (plan.analyze.length) {
    const progress = await analyzeChapters(plan.analyze, o);
    outcome.analysis = progress;
    outcome.costUsd += progress.costUsd;
    outcome.unpriced += progress.unpriced;
    if (progress.stopped) return stop(progress.stopped);
    if (progress.failed.length) return stop(`분석하지 못한 화가 있어 검사하지 않았습니다: ${progress.failed.map((f) => f.file).join(', ')}`);
  }
  if (o.signal.aborted) return stop('취소했습니다');

  const prepared = await prepareCheck(file, o);
  if (typeof prepared === 'string') return stop(prepared);
  const result = await runPreparedCheck(prepared, o);
  outcome.costUsd += result.costUsd;
  outcome.unpriced += result.unpriced;
  return result.stopped ? stop(result.stopped) : { ...outcome, ...result, costUsd: outcome.costUsd, unpriced: outcome.unpriced };
}

/** 만들어 둔 검사 요청을 보내고 결과를 확인·저장한다. 묶음 하나라도 실패하면 저장하지 않는다 */
/** 원고가 검사를 준비한 때와 달라졌을 때의 이유 */
export const CHANGED_BEFORE_SEND = '검사를 준비한 뒤 원고가 바뀌었습니다. 다시 검사하세요';
export const CHANGED_DURING_CHECK = '검사하는 동안 원고가 바뀌었거나 없어졌습니다. 다시 검사하세요';

/**
 * 이 화와 앞 화의 지금 파일 해시가 검사를 준비한 때(prepared.target.hash, prepared.inputs)와 같은가. 다르거나 파일이 없으면 그 파일 이름.
 * 외부 수정과 동시에 일어나는 경우까지 원자적으로 막지는 않는다. 확인하는 시점들 사이의 변경을 잡는다
 */
export async function changedFile(root: string, prepared: Pick<PreparedCheck, 'file' | 'target' | 'inputs'>): Promise<string | null> {
  // 파일 집합: 준비한 뒤 앞 화·같은 번호 파일이 생기거나 사라졌으면 해시가 모두 같아도 오래된 입력이다 (읽는 동안의 변경까지 막지는 못한다)
  const setDiff = relatedSetDifference(await chapterFileNames(root), prepared.file, prepared.inputs);
  if (setDiff) return setDiff;
  if ((await chapterHash(root, prepared.file)) !== prepared.target.hash) return prepared.file;
  for (const i of prepared.inputs) if ((await chapterHash(root, i.file)) !== i.contentHash) return i.file;
  return null;
}

export async function runPreparedCheck(
  prepared: PreparedCheck,
  o: CheckOptions,
): Promise<Pick<CheckOutcome, 'checked' | 'findings' | 'lowConfidence' | 'dropped' | 'costUsd' | 'unpriced' | 'stopped'>> {
  const now = o.now ?? (() => new Date());
  const { file, target, priors, inputs, facts } = prepared;
  const prompt = o.prompt ?? { system: DETECT_SYSTEM, version: DETECT_PROMPT_VERSION };
  // 보내기 전: 준비한 뒤 원고가 바뀌었으면 보내지 않는다
  if (await changedFile(o.root, prepared)) return { checked: false, findings: 0, lowConfidence: 0, dropped: 0, costUsd: 0, unpriced: 0, stopped: CHANGED_BEFORE_SEND };
  const outcome = { checked: false, findings: 0, lowConfidence: 0, dropped: 0, costUsd: 0, unpriced: 0, stopped: null as string | null };

  /** 묶음 하나를 검사한다. 실패하면 그 이유를 돌려준다 */
  const detect = async (user: string): Promise<{ findings: Finding[]; modelVersion: string } | string> => {
    const started = performance.now();
    try {
      const result = await o.client.json({
        model: o.model,
        system: prompt.system,
        user,
        schema: DETECT_SCHEMA,
        signal: o.signal,
      });
      if (result.usageMissing) outcome.unpriced++;
      else {
        const cost = costUsd(o.model, result.usage);
        outcome.costUsd += cost;
        checkCost += cost;
        o.store.logCall({ at: now().toISOString(), file, model: o.model, ok: true, usage: result.usage, costUsd: cost, latencyMs: Math.round(performance.now() - started), kind: 'check' });
      }
      try {
        return { findings: parseDetection(result.data), modelVersion: result.modelVersion };
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    } catch (e) {
      const usage = (e as { usage?: Parameters<typeof costUsd>[1] }).usage;
      if (usage) {
        const cost = costUsd(o.model, usage);
        outcome.costUsd += cost;
        checkCost += cost;
        o.store.logCall({ at: now().toISOString(), file, model: o.model, ok: false, usage, costUsd: cost, latencyMs: Math.round(performance.now() - started), kind: 'check' });
      } else if (!REJECTED_KINDS.has(toAiError(e).kind)) outcome.unpriced++;
      return o.signal.aborted ? '취소했습니다' : toAiError(e).message;
    }
  };
  let checkCost = 0;
  const results: Awaited<ReturnType<typeof detect>>[] = [];
  const queue = [...prepared.users.entries()];
  // 묶음 하나라도 실패했거나 취소했으면 아직 시작하지 않은 묶음은 보내지 않는다 (어차피 저장하지 않으므로 비용만 든다).
  // 이미 보낸 묶음은 끝까지 기다려 호출 기록과 비용을 남긴다
  let failedFirst: string | null = null;
  await Promise.all(
    Array.from({ length: Math.min(BATCH_CONCURRENCY, queue.length) }, async () => {
      // 각 worker의 첫 묶음은 위의 시작 전 확인 직후라 다시 확인하지 않는다
      for (let first = true; ; first = false) {
        if (failedFirst !== null || o.signal.aborted || queue.length === 0) return;
        // 새 묶음을 보내기 직전에 이 화와 앞 화가 아직 준비한 때와 같은지 다시 본다. 다르거나 없으면 남은 묶음을 모두 보내지 않는다.
        // 파일을 읽는 동안(await) 다른 worker의 실패·취소가 생길 수 있어, 확인 뒤 전송 바로 앞에서 상태를 다시 본다.
        // 이 확인과 전송 사이의 변경까지 막지는 못한다(TOCTOU): 그 경우는 저장 전 확인(CHANGED_DURING_CHECK)이 저장만 막는다
        if (!first && (await changedFile(o.root, prepared).catch(() => CHANGED_DURING_CHECK))) failedFirst ??= CHANGED_DURING_CHECK;
        if (failedFirst !== null || o.signal.aborted) return;
        const next = queue.shift();
        if (!next) return;
        const r = await detect(next[1]);
        results[next[0]] = r;
        if (typeof r === 'string') failedFirst ??= r;
      }
    }),
  );
  if (failedFirst !== null) return { ...outcome, stopped: failedFirst };
  // 취소 뒤에 늦게 성공한 응답도 새 검사로 저장하지 않는다
  if (o.signal.aborted) return { ...outcome, stopped: '취소했습니다' };
  const done = results as { findings: Finding[]; modelVersion: string }[];

  // 근거로 들 수 있는 화는 사실을 넘긴 앞 화뿐이다. 근거 줄은 보낸 입력과 같은 버전(prepared.inputs의 해시)이어야 한다
  const priorLines: PriorLines = new Map();
  const sentHash = new Map(inputs.map((i) => [i.file, i.contentHash]));
  for (const n of new Set(facts.map((f) => f.chapter))) {
    const prior = priors.find((f) => chapterNumber(f) === n)!;
    let read: { lines: string[]; hash: string };
    try {
      read = await chapterLines(o.root, prior);
    } catch {
      return { ...outcome, stopped: CHANGED_DURING_CHECK };
    }
    if (read.hash !== sentHash.get(prior)) return { ...outcome, stopped: CHANGED_DURING_CHECK };
    priorLines.set(n, { file: prior, lines: read.lines });
  }
  const verified = verifyFindings(
    done.flatMap((d) => d.findings),
    target.lines,
    priorLines,
  );
  const keyed = verified.findings.map((f) => ({ ...f, key: quoteKey(target.lines[f.target.line]!.slice(f.target.start, f.target.end)) }));
  const findings = mergeFindings(keyed);
  // 응답을 기다리거나 근거를 읽는 동안 이 화나 앞 화가 바뀌었으면 저장하지 않는다 (이 화는 입력 때의 줄로 검증했다)
  if (await changedFile(o.root, prepared)) return { ...outcome, stopped: CHANGED_DURING_CHECK };
  // 근거 화를 읽는 동안(비동기) 취소했을 수 있다. 마지막 await 뒤, 저장 바로 앞에서 다시 확인한다
  if (o.signal.aborted) return { ...outcome, stopped: '취소했습니다' };
  o.store.saveCheck({
    file,
    contentHash: target.hash,
    model: o.model,
    modelVersion: done[0]!.modelVersion,
    promptVersion: prompt.version,
    factCount: facts.length,
    dropped: verified.dropped.length,
    costUsd: checkCost,
    createdAt: now().toISOString(),
    inputs,
    findings,
  });
  const shown = findings.filter((f) => f.confidence >= MIN_CONFIDENCE).length;
  return { ...outcome, checked: true, findings: shown, lowConfidence: findings.length - shown, dropped: verified.dropped.length };
}
