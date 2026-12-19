// renderer 요청 처리. 열린 프로젝트 폴더는 main만 알고, 모든 파일 접근은 그 폴더의 `chapters/` 안으로 제한된다.

import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { MODELS } from '../core/ai/models.ts';
import { CHAPTERS_DIR } from '../core/project/chapters.ts';
import { CHANNELS, MODEL_CHANGED, STALE_PROJECT, type AiStatus, type DiscardKind, type ProjectOpened } from '../preload/api.ts';
import { createOpenAiClient, toAiError } from './ai-client.ts';
import { MIN_CONFIDENCE } from '../core/ai/detection.ts';
import { AiStore } from './ai-db.ts';
import { analysisStates, analyzeChapters, estimate } from './analyzer.ts';
import { checkChapter, checkStates, planCheck } from './checker.ts';
import { INDEX_DIR, ManuscriptIndex } from './index-db.ts';
import { indexChapterText, reindexChapter, searchIndex, syncIndex } from './indexer.ts';
import {
  chapterFileNames,
  chapterHash,
  createChapter,
  listChapters,
  looseChapterFileCount,
  readChapter,
  reissueChapterId,
  retitleChapter,
  writeChapter,
  overwriteChapter,
} from './project-files.ts';
import { canEncrypt, deleteApiKey, hasStoredApiKey, loadApiKey, saveApiKey } from './secrets.ts';
import { readSettings, readSettingsStrict, updateSettings } from './settings.ts';
import { watchChapters } from './watch.ts';

let root: string | null = null;
/** 열린 프로젝트의 색인. 만들 수 없으면(읽기 전용 폴더 등) null이고 검색만 못 한다 */
let index: ManuscriptIndex | null = null;
/** 폴더를 열 때의 색인 동기화. 검색은 이것이 끝난 뒤에 한다 */
let indexReady: Promise<void> = Promise.resolve();
let indexError: string | null = null;
/**
 * 색인이 불완전하거나 오래됐을 수 있는 이유: 초기 맞춤이 끝까지 되지 못했거나, 저장·바깥 변경의 색인 갱신이 실패했다.
 * 있으면 검색 결과(특히 "없음")를 믿을 수 없다. 다른 화의 성공한 갱신이 문제 화의 누락을 고치지 않으므로 폴더를 다시 열 때까지 유지한다
 */
let indexBroken: string | null = null;
/** AI 분석 결과 저장소. 처음 분석할 때 만든다 (AI를 쓰지 않으면 ai.db가 생기지 않는다) */
let aiStore: AiStore | null = null;
/**
 * 진행 중인 분석·검사가 쓰는 저장소. 프로젝트를 바꿔도 이 저장소는 닫지 않고, 그 작업이 이미 보낸 요청을 정산하고 끝날 때 닫는다
 * (취소 신호로 새 요청은 보내지 않는다. 늦게 온 응답의 호출 기록·비용은 원래 프로젝트의 ai.db에 남는다)
 */
let jobStore: AiStore | null = null;
/** 진행 중인 분석·검사의 취소 장치. 한 번에 하나만 */
let analyzing: AbortController | null = null;

function openAiStore(path: string, create: boolean): AiStore | null {
  if (aiStore) return aiStore;
  if (!create && !existsSync(join(path, INDEX_DIR, 'ai.db'))) return null;
  aiStore = AiStore.open(path);
  return aiStore;
}

function openIndex(path: string): void {
  index?.close();
  index = null;
  try {
    const opened = ManuscriptIndex.open(path);
    index = opened;
    indexReady = syncIndex(opened, path, (file) => {
      // 폴더를 열 때의 초기 맞춤도 다른 색인 작업과 같은 표를 받는다: 읽는 사이 저장·바깥 변경이 더 최신 본문을 색인했다면 옛 읽기는 건너뛴다.
      // 그 사이 다른 프로젝트가 열려 이 색인이 닫혔다면(index !== opened) 표를 받지 않고 건너뛴다: 같은 파일 이름의 새 프로젝트 작업이 가진 표를 가로채지 않는다
      if (index !== opened) return () => false;
      const ticket = takeIndexTicket(file);
      return () => index === opened && latestIndexTicket.get(file) === ticket;
    }).then(
      () => undefined,
      (e: Error) => {
        // 닫힌 옛 색인의 실패는 새 프로젝트의 색인 상태로 남기지 않는다
        if (index === opened) {
          indexError = e.message;
          indexBroken = e.message;
        }
      },
    );
  } catch (e) {
    indexError = e instanceof Error ? e.message : String(e);
    indexReady = Promise.resolve();
  }
}

/** 색인 갱신은 실패해도 원고 작업을 막지 않는다. 다음에 폴더를 열 때 다시 맞춰진다 */
function updateIndex(work: (index: ManuscriptIndex) => void | Promise<void>): Promise<void> {
  const current = index;
  if (!current) return Promise.resolve();
  return Promise.resolve(work(current)).catch((e: Error) => {
    // 그사이 다른 프로젝트를 열어 이 색인이 닫혔으면 새 프로젝트의 오류로 남기지 않는다
    if (index === current) {
      indexError = e.message;
      indexBroken = e.message;
    }
  });
}
let stopWatching: () => void = () => {};
/** 지금 열려 있는 감시의 표지. 새로 시작하면 바뀐다: 같은 프로젝트에서 새 화로 교체된 이전 감시와 현행 감시를 구분한다 (projectToken·root는 둘이 같다) */
let currentWatch: object | null = null;
/** 이 앱이 마지막으로 쓴 내용의 해시. 감시 이벤트가 자기 쓰기 때문이면 알리지 않는다 */
const ownWrites = new Map<string, string>();
/**
 * 색인을 쓰려는 작업(저장 처리, watcher의 바깥 변경 색인)은 본문을 얻는 시점에 화별 표를 받고, 끝났을 때 자기 표가 그 화의 마지막 표일 때만 색인에 쓴다.
 * 더 나중에 시작한 작업이 있으면 그 작업이 더 최신 본문으로 색인하므로 옛 작업은 건너뛴다. 표를 받은 작업이 아니면(자기 쓰기 이벤트 등) 표를 올리지 않아,
 * 서로 상대가 색인할 것이라 믿고 둘 다 건너뛰는 일이 없다. 전역으로 늘어나는 번호라 프로젝트를 다시 열어도 겹치지 않는다.
 */
let indexTicket = 0;
const latestIndexTicket = new Map<string, number>();
function takeIndexTicket(file: string): number {
  indexTicket += 1;
  latestIndexTicket.set(file, indexTicket);
  return indexTicket;
}

function startWatching(path: string): void {
  stopWatching();
  const mine = {};
  currentWatch = mine;
  // 같은 폴더를 다시 열어도 token이 바뀐다: 이전 watcher가 파일을 읽던 중이었다면 그 읽기가 늦게 끝나도 새 세대에 알리지 않는다
  const generation = projectToken;
  // 같은 파일의 이벤트마다 번호를 매긴다: 더 나중 이벤트의 읽기가 시작됐다면, 먼저 시작한 옛 읽기의 결과는 (더 늦게 끝나도) 알리지 않는다.
  // 나중 이벤트의 읽기가 디스크의 더 나중 상태를 읽고 그 결과를 알린다
  const latest = new Map<string, number>();
  stopWatching = watchChapters(path, (file) => {
    const seq = (latest.get(file) ?? 0) + 1;
    latest.set(file, seq);
    void chapterHash(path, file).then((hash) => {
      if (latest.get(file) !== seq || generation !== projectToken || root !== path || (hash !== null && ownWrites.get(file) === hash)) return;
      const ticket = takeIndexTicket(file);
      void updateIndex((i) => reindexChapter(i, path, file, () => latestIndexTicket.get(file) === ticket));
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(CHANNELS.chapterChangedOutside, { file, hash });
    }).catch((e: Error) => {
      // 해시를 읽지 못했다(권한·I/O): 바깥 변경을 알리지도 색인하지도 못했다. 알 수 없는 해시를 삭제(null)로 알리지 않는다 (저장은 쓰기 직전 해시 확인이 지킨다).
      // 처리되지 않은 rejection으로 남기지 않고, 이 화의 색인이 오래됐을 수 있으니 폴더를 다시 열 때까지 검색이 알리게 한다
      if (generation === projectToken && root === path) {
        indexError = e.message;
        indexBroken = e.message;
      }
    });
  }, (e) => {
    // 실행 중 감시가 오류로 닫혔다: 이후의 바깥 변경은 알림도 색인도 되지 않는다. 폴더를 다시 열 때까지 검색이 오래된 색인을 정상으로 답하지 않게 한다.
    // 이전 프로젝트의 늦은 오류와, 같은 프로젝트에서 교체되어 이미 닫힌 이전 감시의 늦은 오류는 정상 검색을 막지 않는다 (현행 감시의 오류만 알린다).
    // 닫힌 감시의 error 처리기는 그대로 둔다: 리스너를 떼면 늦은 error가 처리되지 않은 예외가 된다
    if (currentWatch === mine && generation === projectToken && root === path) {
      indexError = e.message;
      indexBroken = `폴더 감시가 중단되었습니다: ${e.message}`;
    }
  });
}

const userData = () => app.getPath('userData');
/** `electron .` 개발 실행인가 (index.ts의 개발 서버 조건과 같다). 폴더 실행본은 isPackaged가 false라 defaultApp을 함께 본다 */
const devRun = () => process.defaultApp === true && !app.isPackaged;

/**
 * strict: 환경설정의 상태 조회(ai:status)만 true. 설정 파일이나 키 파일을 읽다 I/O 오류가 나면 기본 모델·키 없음을 실제 값처럼 돌려주지 않고 오류를 전달한다.
 * 키 저장·삭제·모델 변경의 응답은 저장이 이미 성공했으므로 기존처럼 관대하게 읽는다 (저장 성공 뒤 조회 실패를 저장 실패로 보이지 않게)
 */
async function aiStatus(strict = false): Promise<AiStatus> {
  const settings = await (strict ? readSettingsStrict : readSettings)(userData());
  return {
    hasKey: strict ? await hasStoredApiKey(userData()) : (await loadApiKey(userData())) !== null,
    canEncrypt: canEncrypt(),
    model: settings.aiModel,
    models: MODELS.map(({ id, label }) => ({ id, label })),
  };
}

/** 폴더가 그 자리에 없으면(없음·파일로 바뀜) false. 그 밖의 오류(권한 등)는 그대로 던진다 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw e;
  }
}

/** 프로젝트를 연 차례. 열 때마다 1씩 는다 (ProjectOpened.token) */
let projectToken = 0;

async function openProject(path: string): Promise<ProjectOpened> {
  const list = await listChapters(path);
  const looseFiles = list.chapters.length === 0 ? await looseChapterFileCount(path) : 0;
  analyzing?.abort();
  // 진행 중인 작업이 쓰는 저장소는 그 작업이 끝날 때 닫는다 (runAi). 새 프로젝트는 새 저장소를 연다
  if (aiStore !== jobStore) aiStore?.close();
  aiStore = null;
  // root와 token은 await 없이 함께 바꾼다. 이 뒤로 이전 token의 화 읽기·쓰기는 거절된다
  root = path;
  projectToken += 1;
  const token = projectToken;
  ownWrites.clear();
  // 색인 상태 표시는 감시를 시작하기 전에 지운다: startWatching이 감시 생성 실패를 indexBroken으로 남길 수 있고, openIndex가 그것을 지우면 안 된다
  indexError = null;
  indexBroken = null;
  startWatching(path);
  openIndex(path);
  // 열기는 여기서 끝났다 (root·token이 바뀌었다). 다음 실행 때 다시 열 폴더를 기억하지 못해도 열기를 실패로 돌리지 않는다:
  // 실패로 돌리면 main은 새 프로젝트인데 화면은 이전 프로젝트에 남아, 그 화면의 입력은 저장이 거절된다. 대신 화면에 알린다
  try {
    await updateSettings(userData(), { lastProject: path });
  } catch (e) {
    return { name: basename(path), list, token, looseFiles, rememberError: e instanceof Error ? e.message : String(e) };
  }
  return { name: basename(path), list, token, looseFiles };
}

function requireRoot(): string {
  if (!root) throw new Error('열린 프로젝트가 없습니다');
  return root;
}

/** 요청을 보낸 화면의 프로젝트(token)가 지금 열린 프로젝트일 때만 그 root를 돌려준다 */
function requireProject(token: unknown): string {
  const path = requireRoot();
  if (token !== projectToken) throw new Error(STALE_PROJECT);
  return path;
}

/**
 * 요청을 받을 때 열려 있던 프로젝트(token)가 아직 열려 있는가. 디스크 작업이 끝나기 전에 다른 프로젝트(같은 폴더를 다시 연 것 포함)를
 * 열었으면, 끝난 작업은 원래 폴더에 남기고 새 프로젝트의 색인·자기 쓰기 기록·감시는 건드리지 않는다
 * (원래 프로젝트의 색인은 다음에 열 때 맞춰지고, 같은 폴더를 다시 열었으면 새 감시가 이 변경을 알아챈다)
 */
const stillOpen = (token: number) => token === projectToken;

/** 이 시간 안에 저장 완료 응답이 없으면 닫지 않고 native 안내로 묻는다 (이 시간 경과 자체는 저장 승인도 폐기 승인도 아니다) */
const CLOSE_TIMEOUT_MS = 10_000;

/** 닫기 시도 하나: 번호, 10초 타이머, 떠 있는 native 안내 */
interface CloseAttempt {
  id: number;
  timer: NodeJS.Timeout | null;
  asking: AbortController | null;
  /** 저장하지 못한 변경의 폐기 확인(main의 native 확인창)을 사용자에게 묻는 중이다 (그동안은 저장 응답 대기 안내를 띄우지 않는다) */
  discarding: boolean;
}

/** 폐기 확인의 안내 한 줄: 머무르면 글이 남고, 어디서 복사해 둘 수 있는지 */
const keptTextHint = (stay: string) => `[${stay}]를 고르면 글이 화면에 남습니다. 저장 실패·충돌 안내에 [본문 복사]가 보이면 그것으로 먼저 보관할 수 있습니다.`;

const DISCARD_DIALOGS: Record<DiscardKind, { title: string; action: string; detail: string }> = {
  leave: { title: '저장하지 못한 변경이 있습니다', action: '저장하지 않고 계속', detail: keptTextHint('머무르기') },
  reload: { title: '저장하지 못한 변경이 있습니다', action: '내 수정을 버리고 불러오기', detail: keptTextHint('머무르기') },
  overwrite: { title: '디스크의 파일을 바꿉니다', action: '덮어쓰기', detail: '[머무르기]를 고르면 파일과 화면이 그대로입니다. [차이 보기]로 지금 파일의 내용을 먼저 확인할 수 있습니다.' },
};

/**
 * 창을 닫기 전에 renderer에 저장할 기회를 준다. renderer가 저장을 마치고 true로 답해야 닫는다 (false는 사용자가 닫기를 취소한 것이다: 창을 그대로 둔다).
 * 시간이 지나도 답이 없으면 (저장 지연·renderer 멈춤) 저장 완료도 사용자의 폐기 승인도 아니므로 닫지 않는다: renderer와 무관한 native 안내로 "계속 기다리기"/"닫기 취소"를 묻는다.
 * 기다리면 같은 시도를 이어 가고(늦게 온 저장 완료 응답으로 닫힐 수 있다) 다시 시간이 지나면 다시 묻는다. 취소하면 그 시도는 끝난다.
 * 닫기 시도마다 번호를 붙여, 취소한 시도의 늦은 응답이나 옛 안내가 이후 다른 시도를 승인하지 못하게 한다.
 */
export function guardWindowClose(win: BrowserWindow): void {
  let allowed = false;
  let attempts = 0;
  let pending: CloseAttempt | null = null as CloseAttempt | null;
  const end = () => {
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.asking?.abort();
    pending = null;
  };
  /** 사용자가 닫기를 취소했거나 안내를 띄우지 못해 이 시도를 끝낸다: 저장 응답을 기다리는 renderer가 이 시도가 건 편집 잠금을 돌려주도록 알린다 */
  const cancel = (attempt: CloseAttempt) => {
    if (!win.isDestroyed()) win.webContents.send(CHANNELS.closeCancelled, attempt.id);
    end();
  };
  const close = () => {
    allowed = true;
    if (!win.isDestroyed()) win.close();
  };
  const ask = (attempt: CloseAttempt) => {
    attempt.timer = null;
    if (win.isDestroyed()) return end();
    if (attempt.discarding) return; // 폐기 확인이 떠 있다 (main이 소유한 확인창이라 응답 여부와 종료를 main이 안다): 안내를 겹쳐 띄우지 않는다
    const asking = new AbortController();
    attempt.asking = asking;
    dialog
      .showMessageBox(win, {
        type: 'warning',
        title: '저장을 확인하지 못했습니다',
        message: '창을 닫기 전에 저장이 끝났는지 확인하지 못했습니다.',
        detail: '저장이 끝나기 전에 닫으면 저장하지 못한 글이 사라질 수 있어 창을 닫지 않았습니다. 계속 기다리거나, 닫기를 취소하고 창에서 계속 쓸 수 있습니다.',
        buttons: ['계속 기다리기', '닫기 취소'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        signal: asking.signal,
      })
      .then(
        ({ response }) => {
          if (pending !== attempt || attempt.asking !== asking) return; // 이미 끝났거나 취소된 시도
          attempt.asking = null;
          if (response === 0) attempt.timer = setTimeout(() => ask(attempt), CLOSE_TIMEOUT_MS);
          else cancel(attempt);
        },
        () => {
          // 안내를 띄우지 못했거나 도중에 끊겼다: 닫지 않고 시도를 끝낸다 (저장 확인 없이 닫지 않는다)
          if (pending === attempt && attempt.asking === asking) cancel(attempt);
        },
      );
  };
  win.on('close', (event) => {
    if (allowed) return;
    event.preventDefault();
    if (pending) return; // 이미 닫기 시도 중이다 (중복 닫기 요청은 새 시도·새 안내를 만들지 않는다)
    const attempt: CloseAttempt = { id: ++attempts, timer: null, asking: null, discarding: false };
    pending = attempt;
    attempt.timer = setTimeout(() => ask(attempt), CLOSE_TIMEOUT_MS);
    win.webContents.send(CHANNELS.beforeClose, attempt.id);
  });
  const onReply = (event: Electron.IpcMainEvent, proceed: boolean, attempt: number) => {
    // 이 창의 현재 시도에 대한 답만 받는다 (다른 창, 취소했거나 끝난 시도의 늦은 답은 무시한다)
    if (event.sender !== win.webContents || !pending || pending.id !== attempt) return;
    end();
    if (proceed) close();
  };
  ipcMain.on(CHANNELS.replyClose, onReply);
  // renderer가 저장하지 못한 변경이 남았다고 알렸다: 폐기 확인은 main의 native 확인창이 맡는다 (renderer의 알림만 믿고 기다리지 않는다).
  // 떠 있던 저장 대기 안내는 거두고(시도는 이어 간다) 이 시도에 대해서만 유효한 확인창을 하나 띄운다. 폐기 승인은 그 확인창이 아직 이 시도의 것일 때만 닫는다
  const askDiscard = (attempt: CloseAttempt) => {
    if (attempt.timer) clearTimeout(attempt.timer);
    attempt.timer = null;
    const previous = attempt.asking;
    attempt.asking = null; // 거두는 안내의 거절이 시도를 끝내지 않게 먼저 뗀다
    previous?.abort();
    if (win.isDestroyed()) return end();
    attempt.discarding = true;
    const asking = new AbortController();
    attempt.asking = asking;
    dialog
      .showMessageBox(win, {
        type: 'warning',
        title: '저장하지 못한 변경이 있습니다',
        message: '저장되지 않은 변경이 있습니다. 그래도 계속할까요? (변경은 사라집니다)',
        detail: `저장하지 않고 닫으면 저장하지 못한 글이 사라집니다. ${keptTextHint('닫지 않기')}`,
        buttons: ['저장하지 않고 닫기', '닫지 않기'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal: asking.signal,
      })
      .then(
        ({ response }) => {
          if (pending !== attempt || attempt.asking !== asking) return; // 이미 끝났거나 취소된 시도의 늦은 답
          end();
          if (response === 0) close(); // 사용자의 명시적 폐기 승인
        },
        () => {
          // 확인창을 띄우지 못했거나 도중에 끊겼다: 닫지 않고 시도를 끝낸다 (다시 닫기를 시도할 수 있다)
          if (pending === attempt && attempt.asking === asking) end();
        },
      );
  };
  const onUnsaved = (event: Electron.IpcMainEvent, attempt: number) => {
    if (event.sender !== win.webContents || !pending || pending.id !== attempt || pending.discarding) return;
    askDiscard(pending);
  };
  ipcMain.on(CHANNELS.closeUnsaved, onUnsaved);
  win.once('closed', () => {
    end();
    ipcMain.removeListener(CHANNELS.replyClose, onReply);
    ipcMain.removeListener(CHANNELS.closeUnsaved, onUnsaved);
  });
}

export function registerIpc(): void {
  // 이동·충돌 해결의 파괴적 확인. renderer의 window.confirm은 기본 버튼이 승인(OK)이라 Enter 한 번에 글이나 외부 수정이 사라졌다
  ipcMain.handle(CHANNELS.confirmDiscard, async (event, message: string, kind: DiscardKind) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !Object.hasOwn(DISCARD_DIALOGS, kind)) return false; // 모르는 종류는 묻지 않고 버리지 않는다
    const { title, action, detail } = DISCARD_DIALOGS[kind];
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        title,
        message,
        detail,
        buttons: [action, '머무르기'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      return response === 0;
    } catch {
      return false; // 묻지 못했으면 버리지 않는다
    }
  });

  ipcMain.handle(CHANNELS.projectChoose, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, { title: '원고 폴더 열기', properties: ['openDirectory', 'createDirectory'] });
    const path = result.filePaths[0];
    return !result.canceled && path ? openProject(path) : null;
  });

  ipcMain.handle(CHANNELS.projectReopenLast, async () => {
    const path = (await readSettings(userData())).lastProject;
    if (!path) return null;
    // 조용히 첫 화면을 보이면 원고가 사라진 것처럼 읽힌다. 설정의 마지막 폴더는 지우지 않는다 (드라이브를 다시 연결하면 다음 실행에 열린다)
    // 오류로 던지지 않는다: 폴더 이름이 오류 코드처럼 보이면(예: EDEN) 화면의 오류 분류가 안내를 버린다
    return (await isDirectory(path)) ? openProject(path) : { missing: path };
  });

  ipcMain.handle(CHANNELS.chaptersList, (_e, token: number) => listChapters(requireProject(token)));
  ipcMain.handle(CHANNELS.chapterRead, (_e, file: string, token: number) => readChapter(requireProject(token), file));
  ipcMain.handle(CHANNELS.chapterHash, (_e, file: string, token: number) => chapterHash(requireProject(token), file));
  ipcMain.handle(CHANNELS.chapterWrite, async (_e, file: string, text: string, expectedHash: string | null, token: number, keepReplaced?: boolean) => {
    // root는 await 전에 정한다: 이미 시작한 저장은 프로젝트를 바꿔도 원래 폴더에서 끝난다
    const path = requireProject(token);
    const result = keepReplaced && expectedHash !== null ? await overwriteChapter(path, file, text, expectedHash) : await writeChapter(path, file, text, expectedHash);
    if (result.status === 'saved' && stillOpen(token)) {
      ownWrites.set(file, result.hash);
      const ticket = takeIndexTicket(file);
      await updateIndex(async (i) => {
        const info = await stat(join(path, CHAPTERS_DIR, file));
        // 기다리는 사이 더 나중에 시작한 색인 작업(바깥 변경)이 있으면 그 색인이 더 최신이다: 저장 당시 본문으로 되돌리지 않는다
        if (latestIndexTicket.get(file) !== ticket) return;
        indexChapterText(i, file, text, info.mtimeMs, info.size);
      });
    }
    return result;
  });
  ipcMain.handle(CHANNELS.chapterCreate, async (_e, token: number) => {
    const path = requireProject(token);
    const created = await createChapter(path);
    if (stillOpen(token)) {
      ownWrites.set(created.file, created.hash);
      await updateIndex((i) => reindexChapter(i, path, created.file));
    }
    // chapters 폴더를 방금 만들었을 수 있다. 그사이 다른 폴더를 열었으면 그 폴더의 감시는 그대로 둔다 (같은 폴더를 다시 열었으면 다시 시작한다)
    if (root === path) startWatching(path);
    return created;
  });
  ipcMain.handle(CHANNELS.chapterReissueId, async (_e, file: string, token: number) => {
    const path = requireProject(token);
    const { hash } = await reissueChapterId(path, file);
    if (stillOpen(token)) {
      ownWrites.set(file, hash);
      await updateIndex((i) => reindexChapter(i, path, file));
    }
    // id는 이미 디스크에 바뀌었다: 목록 조회가 실패해도 발급 실패로 돌려주지 않는다 (화면이 다시 발급하게 되지 않도록)
    try {
      return { list: await listChapters(path) };
    } catch (e) {
      return { list: null, listError: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(CHANNELS.chapterSetTitle, async (_e, file: string, title: string, knownHash: string, token: number) => {
    const path = requireProject(token);
    const saved = await retitleChapter(path, file, title, knownHash);
    if (stillOpen(token)) {
      ownWrites.set(file, saved.hash);
      await updateIndex((i) => reindexChapter(i, path, file));
    }
    return saved;
  });
  ipcMain.handle(CHANNELS.aiStatus, () => aiStatus(true));
  ipcMain.handle(CHANNELS.aiSetKey, async (_e, key: string) => {
    await saveApiKey(userData(), key);
    return aiStatus();
  });
  ipcMain.handle(CHANNELS.aiDeleteKey, async () => {
    await deleteApiKey(userData());
    return aiStatus();
  });
  ipcMain.handle(CHANNELS.aiSetModel, async (_e, model: string) => {
    if (!MODELS.some((m) => m.id === model)) throw new Error(`알 수 없는 모델: ${model}`);
    await updateSettings(userData(), { aiModel: model });
    return aiStatus();
  });
  ipcMain.handle(CHANNELS.aiCheck, async () => {
    const key = await loadApiKey(userData());
    if (!key) return { ok: false, message: 'API 키가 없습니다' };
    try {
      await createOpenAiClient(key, { devRun: devRun() }).check((await readSettings(userData())).aiModel);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: toAiError(e).message };
    }
  });
  ipcMain.handle(CHANNELS.aiSetConsent, async (_e, consent: boolean) => {
    await updateSettings(userData(), { aiSendConsent: consent === true });
  });
  /**
   * token: 요청한 화면의 프로젝트. 기다리는 사이 다른 프로젝트(같은 폴더 다시 열기 포함)를 열면 이 저장소는 닫혔을 수 있다.
   * 그러면 결과든 닫힌 저장소의 오류든 돌려주지 않고 STALE_PROJECT로 끝낸다 (이전 화면의 응답이 새 화면을 덮거나 새 프로젝트의 오류가 되지 않게)
   */
  ipcMain.handle(CHANNELS.aiAnalysisStatus, async (_e, token: number) => {
    const path = requireProject(token);
    const store = openAiStore(path, false);
    const read = async () => {
      const settings = await readSettings(userData());
      if (!store) {
        const files = await chapterFileNames(path);
        const none = Object.fromEntries(files.map((f) => [f, 'none' as const]));
        return { states: none, checkStates: none, issueCounts: {}, totalCostUsd: 0, recoveredFrom: null, consent: settings.aiSendConsent };
      }
      return {
        states: await analysisStates(path, store),
        checkStates: await checkStates(path, store),
        issueCounts: store.issueCounts(MIN_CONFIDENCE),
        totalCostUsd: store.totalCost(),
        recoveredFrom: store.recoveredFrom,
        consent: settings.aiSendConsent,
      };
    };
    try {
      const status = await read();
      if (stillOpen(token)) return status;
    } catch (e) {
      if (stillOpen(token)) throw e;
    }
    throw new Error(STALE_PROJECT);
  });
  ipcMain.handle(CHANNELS.aiEstimate, async (_e, files: string[], token: number) => {
    const path = requireProject(token);
    // 기다리는 사이 다른 프로젝트(같은 폴더 다시 열기 포함)를 열었으면 옛 예상이나 옛 읽기 오류 대신 STALE_PROJECT로 끝낸다 (aiPlanCheck·aiAnalysisStatus와 같다)
    try {
      const result = await estimate(path, files, (await readSettings(userData())).aiModel);
      if (stillOpen(token)) return result;
    } catch (e) {
      if (stillOpen(token)) throw e;
    }
    throw new Error(STALE_PROJECT);
  });
  ipcMain.handle(CHANNELS.aiAnalysis, (_e, file: string, token: number) => openAiStore(requireProject(token), false)?.analysis(file) ?? null);
  ipcMain.handle(CHANNELS.aiCancel, () => analyzing?.abort());
  /**
   * 분석·검사를 한 번에 하나만, 키와 전송 동의가 있을 때만 실행한다.
   * token: 요청을 시작한 화면의 프로젝트. 화면이 키·동의 확인을 기다리는 사이 다른 프로젝트(같은 폴더 다시 열기 포함)가 열렸으면
   * await 전에 거절한다 (이전 화면의 요청이 새 프로젝트 원고를 보내거나 새 ai.db에 쓰지 않게)
   */
  const runAi = async <T>(
    sender: Electron.WebContents,
    token: number,
    work: (o: Parameters<typeof analyzeChapters>[1]) => Promise<T>,
    /** 확인 창에서 승인한 모델 ID. null이면 확인하지 않는다 (분석·검사 모두 승인 ID를 보낸다) */
    approvedModel: string | null = null,
  ): Promise<T> => {
    const path = requireProject(token);
    if (analyzing) throw new Error('이미 분석 중입니다');
    // 첫 await 전에 한 작업의 자리를 잡는다. 설정·키를 읽는 동안 들어온 다른 분석·검사 요청은 위에서 거절된다
    const controller = new AbortController();
    analyzing = controller;
    try {
      const settings = await readSettings(userData());
      // 승인한 모델과 지금 설정이 다르면 아무것도 보내지 않는다 (설정을 되돌리지도 않는다: 사용자가 다시 확인한다)
      if (approvedModel !== null && settings.aiModel !== approvedModel) throw new Error(MODEL_CHANGED);
      if (!settings.aiSendConsent) throw new Error('원고 전송에 동의해야 분석할 수 있습니다');
      const key = await loadApiKey(userData());
      if (!key) throw new Error('API 키가 없습니다. 설정에서 키를 넣으세요.');
      // 설정·키를 읽는 동안 취소했으면(또는 프로젝트를 바꿨으면) 작업을 시작하지 않는다
      if (controller.signal.aborted) throw new Error('취소했습니다');
      // 이 작업이 끝날 때까지 쓸 저장소. 도중에 프로젝트를 바꾸면 aiStore는 새 저장소로 바뀌지만 이 저장소는 열린 채 남는다
      const store = openAiStore(path, true)!;
      jobStore = store;
      try {
        return await work({
          root: path,
          store,
          client: createOpenAiClient(key, { devRun: devRun() }),
          model: settings.aiModel,
          signal: controller.signal,
          onProgress: (p) => sender.send(CHANNELS.aiProgress, p),
        });
      } finally {
        jobStore = null;
        // 프로젝트를 바꿔 지금 열린 저장소가 아니게 됐으면, 정산이 끝난 지금 닫는다
        if (store !== aiStore) store.close();
      }
    } finally {
      // 자기 자리만 비운다
      if (analyzing === controller) analyzing = null;
    }
  };
  ipcMain.handle(CHANNELS.aiAnalyze, (event, files: string[], token: number, model: unknown) => {
    // 승인한 모델 ID가 없으면 현재 설정으로 대신하지 않고 거절한다
    if (typeof model !== 'string' || !model) return Promise.reject(new Error(MODEL_CHANGED));
    return runAi(event.sender, token, (o) => analyzeChapters(files, o), model);
  });
  ipcMain.handle(CHANNELS.aiPlanCheck, async (_e, file: string, token: number) => {
    const path = requireProject(token);
    // 계획을 기다리는 사이 다른 프로젝트(같은 폴더 다시 열기 포함)를 열면 이 저장소는 닫혔을 수 있다: 옛 계획이나 닫힌 저장소의 오류 대신 STALE_PROJECT로 끝낸다 (aiAnalysisStatus와 같다)
    try {
      const plan = await planCheck(path, openAiStore(path, false), file, (await readSettings(userData())).aiModel);
      if (stillOpen(token)) return plan;
    } catch (e) {
      if (stillOpen(token)) throw e;
    }
    throw new Error(STALE_PROJECT);
  });
  ipcMain.handle(CHANNELS.aiRunCheck, (event, file: string, token: number, model: unknown) => {
    // 승인한 모델 ID가 없으면 현재 설정으로 대신하지 않고 거절한다 (선행 분석 요청도 같은 모델로 보낸다)
    if (typeof model !== 'string' || !model) return Promise.reject(new Error(MODEL_CHANGED));
    return runAi(event.sender, token, (o) => checkChapter(file, o), model);
  });
  ipcMain.handle(CHANNELS.aiCheckResult, (_e, file: string, token: number) => openAiStore(requireProject(token), false)?.check(file) ?? null);
  /** token: 무시를 누른 화면의 프로젝트. 다른 프로젝트가 열린 뒤의 요청은 거절한다 (ord는 그 화면의 검사 결과 번호라 새 프로젝트의 결과를 무시하게 된다) */
  ipcMain.handle(CHANNELS.aiDismiss, (_e, file: string, ord: number, token: number) => {
    const store = openAiStore(requireProject(token), false);
    const finding = store?.check(file)?.findings.find((f) => f.ord === ord);
    if (!store || !finding) throw new Error('무시할 검사 결과가 없습니다');
    store.dismiss(file, finding.category, finding.key, new Date().toISOString());
  });
  /** 무시 취소: dismiss와 같은 검증(token, 그 화의 검사 결과 번호)을 거치고, 그 결과의 키 하나만 되돌린다. renderer가 DB 키를 직접 넘기지 않는다 */
  ipcMain.handle(CHANNELS.aiUndismiss, (_e, file: string, ord: number, token: number) => {
    const store = openAiStore(requireProject(token), false);
    const finding = store?.check(file)?.findings.find((f) => f.ord === ord);
    if (!store || !finding) throw new Error('무시를 취소할 검사 결과가 없습니다');
    store.undismiss(file, finding.category, finding.key);
  });
  ipcMain.handle(CHANNELS.chaptersSearch, async (_e, query: string, token: number) => {
    // 검색을 시작한 화면의 프로젝트(token)가 지금 열린 프로젝트일 때만 받는다. token이 없거나 옛 것이면 현재 프로젝트로 보지 않는다
    requireProject(token);
    await indexReady;
    // 초기 색인을 기다리는 사이 다른 프로젝트(같은 폴더를 다시 연 것 포함)를 열었으면, 전역 index는 이제 새 프로젝트의 것이다: 그 색인으로 검색하거나 그 오류를 돌려주지 않는다
    if (!stillOpen(token)) throw new Error(STALE_PROJECT);
    if (!index) throw new Error(`검색 색인을 만들 수 없습니다: ${indexError ?? '알 수 없는 이유'}`);
    // 색인이 중간에 실패했거나 갱신에 실패했다면 빠졌거나 오래된 화가 있을 수 있다: 그 색인으로 "없음" 등 정상 결과를 답하지 않는다. 편집·저장은 영향이 없고, 폴더를 다시 열면 다시 맞춘다
    if (indexBroken) throw new Error(`검색 색인을 갱신하지 못해 결과를 믿을 수 없습니다 (${indexBroken}). 원고는 그대로입니다. 폴더를 다시 열면 색인을 다시 맞춥니다.`);
    return searchIndex(index, query);
  });
}
