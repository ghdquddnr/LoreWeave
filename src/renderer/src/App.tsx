// 앱 화면: 왼쪽 검색창과 화 목록(또는 검색 결과), 가운데 에디터, 오른쪽 AI 패널, 아래 저장 상태 (M1~M4 계획 1절).
// 화를 옮기거나 폴더를 바꾸거나 창을 닫기 전에는 항상 현재 화를 먼저 저장한다.

import { useCallback, useEffect, useRef, useState } from 'react';
import { chapterInfo } from '../../core/project/chapters.ts';
import type { QuoteLocation } from '../../core/ai/locate.ts';
import type { AnalysisState, AppearanceBootstrap, CheckState, ProjectOpened, SearchHit } from '../../preload/api.ts';
import { AnalysisBar, type AnalysisBarHandle } from './AnalysisBar.tsx';
import { ActivityBar, ChapterTabs } from './Shell.tsx';
import { ChapterEditor, type VerifiedRead, type ChapterEditorHandle, type Jump, type SaveStatus } from './ChapterEditor.tsx';
import { ChapterTitleEditor } from './ChapterTitleEditor.tsx';
import { CommandPalette, type PaletteCommand } from './CommandPalette.tsx';
import { ErrorNote } from './ErrorNote.tsx';

// 번들된 브랜드 그림 (오프라인: 빌드가 파일로 내보내 CSP 'self'로 읽는다)
const LOGO_ON_DARK = new URL('./assets/brand/logo-primary.svg', import.meta.url).href;
const LOGO_ON_LIGHT = new URL('./assets/brand/logo-light.svg', import.meta.url).href;
const LOGO_MARK = new URL('./assets/brand/logo-mark.svg', import.meta.url).href;
import { FactsPanel } from './FactsPanel.tsx';
import { IssuesPanel } from './IssuesPanel.tsx';
import { SearchPanel, type SearchPanelHandle } from './SearchPanel.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';
import type { SystemDarkStore } from './systemDark.ts';
import { friendlyError, friendlyReadError } from './userError.ts';
import { THEMES } from '../../core/appearance.ts';
import { useAppearance } from './useAppearance.ts';

interface AiState {
  states: Record<string, AnalysisState>;
  checkStates: Record<string, CheckState>;
  issueCounts: Record<string, number>;
  totalCostUsd: number;
  recoveredFrom: string | null;
  consent: boolean;
}

const MARK_TITLE: Record<AnalysisState, string> = { none: '', fresh: 'AI 분석됨', stale: 'AI 분석 뒤 바뀜' };

const api = window.loreweave;
/** [내 것으로 다시 만들기]는 저장됐지만 뒤따르는 화 목록 조회가 실패했다 (저장 실패가 아니다) */
const RECREATED_LIST_FAILED = '이 화는 다시 만들어 저장했지만 화 목록을 다시 읽지 못했습니다. 저장한 원고는 그대로입니다. ';

/** 저장 상태는 색만으로 구분하지 않는다: 글자 앞에 기호를 함께 둔다 (스크린리더에는 글자만 읽힌다) */
const STATUS_SYMBOL: Record<SaveStatus['kind'], string> = { saved: '✓', unsaved: '●', saving: '…', error: '✕', conflict: '⚠' };

const STATUS_TEXT: Record<SaveStatus['kind'], string> = {
  saved: '저장됨',
  unsaved: '저장 대기',
  saving: '저장 중…',
  error: '저장 실패',
  conflict: '저장 멈춤: 다른 프로그램에서 바뀜',
};

function firstReadable(project: ProjectOpened): string | null {
  return project.list.chapters.find((c) => !c.unreadable)?.file ?? null;
}

export function App({ boot, systemDark }: { boot: AppearanceBootstrap; systemDark: SystemDarkStore }) {
  const appearance = useAppearance(boot, systemDark);
  const [starting, setStarting] = useState(true);
  const [project, setProject] = useState<ProjectOpened | null>(null);
  const projectRef = useRef<ProjectOpened | null>(null);
  projectRef.current = project;
  const [file, setFile] = useState<string | null>(null);
  /**
   * 열린 화 탭: 파일 이름만 가진다 (제목은 화 목록에서 읽는다). 항상 file이 있으면 tabs에 들어 있다.
   * 에디터는 지금 화 하나뿐이라 미저장 입력을 가진 탭은 최대 하나이고, 탭 전환·닫기는 openChapter/leave와 같은 저장 경로를 거친다.
   * 프로젝트를 열 때(같은 폴더 다시 열기 포함)마다 새로 시작한다. 디스크에 남기지 않는다.
   */
  const [tabs, setTabs] = useState<string[]>([]);
  const tabsRef = useRef<string[]>([]);
  tabsRef.current = tabs;
  const fileRef = useRef<string | null>(null);
  fileRef.current = file;
  /** 에디터 도구줄과 탐색기 "AI 작업" 자리 (AnalysisBar가 portal로 그린다) */
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const [explorerSlot, setExplorerSlot] = useState<HTMLElement | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  /** 열린 화 편집기의 읽기 상태 (표시 전용, 편집기 인스턴스 키별). 아래 readState로 읽는다 */
  const [read, setRead] = useState<{ key: string; state: 'reading' | 'failed' | 'ready' } | null>(null);
  /**
   * 프로젝트를 열 때마다 1씩 는다. 에디터·검색·AI 패널의 key에 넣어, 다른 프로젝트에 같은 이름의 화(001.md)가 있어도
   * 새 프로젝트의 화를 다시 읽게 한다 (같은 폴더를 다시 열 때도 새로 읽는다)
   */
  const [projectGen, setProjectGen] = useState(0);
  const projectGenRef = useRef(0);
  /**
   * 화 목록 조회(새 화·id 재발급·목록 다시 읽기·복구 뒤 목록 갱신)를 보낼 때마다 1씩 느는 발급 번호.
   * appliedListSeqRef는 그 가운데 실제로 화면에 반영된 가장 큰 번호다. 복구 뒤 목록 응답·오류는 더 나중에 보낸 조회의 결과가 이미 반영됐을 때만 낡은 것으로 버린다:
   * 더 늦게 시작했어도 실패했거나 아직 오지 않은 조작은 이 응답을 무효로 만들지 않는다 (프로젝트 전환은 gen·token이 따로 막는다)
   */
  const listSeqRef = useRef(0);
  const appliedListSeqRef = useRef(0);
  /** 목록 조회 실패 안내를 낸 조회 가운데 가장 큰 발급 번호. 더 먼저 보낸 조회의 늦은 실패가 이미 표시된 더 새 조작의 실패 안내·재시도 대상을 덮지 않게 한다 */
  const failedListSeqRef = useRef(0);
  /** 지금 화면의 프로젝트 token (AI 상태 읽기에 함께 보낸다) */
  const projectTokenRef = useRef(0);
  /**
   * 프로젝트를 바꾸는 중 (마지막 저장 직전부터 새 프로젝트를 보일 때까지). 그동안 에디터 입력과 원고 조작을 막는다.
   * main은 열기 처리 중에 root를 먼저 바꾸므로, 이 사이 이전 화면에서 받은 입력은 어디에도 안전하게 저장할 수 없다
   */
  const [switching, setSwitching] = useState(false);
  const switchingRef = useRef(false);
  /** 진행 중인 프로젝트 전환의 결과 (새 프로젝트를 열었으면 true). 전환 중이 아니면 null */
  const switchDone = useRef<Promise<boolean> | null>(null);
  /** 새 화·id 재발급을 처리하는 중. 같은 조작을 겹쳐 시작하지 않고, 화 이동도 막는다 (프로젝트 전환은 막지 않는다) */
  const [acting, setActing] = useState(false);
  const actingRef = useRef(false);
  /**
   * 에디터 잠금의 깊이. 전환·새 화·id 재발급이 겹칠 수 있어 깊이가 0이 될 때만 푼다.
   * editorLocked는 새로 마운트되는 에디터가 잠긴 채 시작하게 한다 (setLocked는 지금 에디터를 바로 잠근다)
   */
  const lockDepth = useRef(0);
  const [editorLocked, setEditorLocked] = useState(false);
  const lockEditor = () => {
    if (lockDepth.current++ === 0) {
      editor.current?.setLocked(true);
      setEditorLocked(true);
    }
  };
  /** replaced: 이 조작이 에디터를 새로 만들게 했다 (화 이동·다시 읽기·프로젝트 전환). 그러면 사라질 지금 에디터는 다시 열지 않는다 */
  const unlockEditor = (replaced: boolean) => {
    if (--lockDepth.current === 0) {
      setEditorLocked(false);
      if (!replaced) editor.current?.setLocked(false);
    }
  };
  /**
   * 새 화·id 재발급: 시작하자마자(마지막 저장 전에) 에디터를 잠근다. 응답을 기다리는 동안 받은 입력이
   * 화 이동이나 다시 읽기로 저장되지 않고 사라지는 일이 없게 한다. task는 에디터를 새로 만들게 했으면 true를 돌려준다
   */
  const lockedAction = (task: (gen: number) => Promise<boolean>) =>
    run(async (gen) => {
      if (switchingRef.current || actingRef.current) return;
      actingRef.current = true;
      setActing(true);
      lockEditor();
      let replaced = false;
      try {
        replaced = await task(gen);
      } finally {
        actingRef.current = false;
        setActing(false);
        unlockEditor(replaced);
      }
    });
  const [save, setSave] = useState<{ status: SaveStatus; changesOnReopen: number | null }>({
    status: { kind: 'saved' },
    changesOnReopen: null,
  });
  /** 상태줄 오류: 기본 안내(error)와 펼쳐 보는 기술 상세(errorDetail)를 나눠 가진다 */
  const [error, setErrorText] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState('');
  const [errorOpen, setErrorOpen] = useState(false);
  /** 상태줄 오류를 바꾼 횟수: 어떤 조작이 만든 오류인지 구별한다 (자기 오류만 해소하려고) */
  const errorSeqRef = useRef(0);
  const [errorSeq, setErrorSeq] = useState(0);
  const setError = useCallback((message: string | null, detail = '') => {
    errorSeqRef.current += 1;
    setErrorSeq(errorSeqRef.current);
    setErrorText(message);
    setErrorDetail(detail);
    setErrorOpen(false);
  }, []);
  const fail = useCallback(
    (e: unknown, prefix = '') => {
      const f = friendlyError(e);
      setError(prefix + f.summary, f.detail);
    },
    [setError],
  );
  /** 읽기 실패 안내 (AI 분석·비용 상태 조회): EPERM/EACCES를 쓰기 실패("파일에 쓸 수 없습니다")로 안내하지 않는다. 공용 fail은 저장·생성·쓰기 오류용이라 그대로 둔다 */
  const failRead = useCallback(
    (e: unknown, prefix = '') => {
      const f = friendlyReadError(e);
      setError(prefix + f.summary, f.detail);
    },
    [setError],
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [saveDetailOpen, setSaveDetailOpen] = useState(false);
  const paletteOpener = useRef<HTMLElement | null>(null);
  const aiRef = useRef<AnalysisBarHandle>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 새 편집기(다른 화·다시 불러오기·다른 프로젝트)는 저장된 디스크 내용으로 시작한다. 편집기는 처음에 상태를 알리지 않으므로, 이전 편집기의 '저장 멈춤'·'저장 실패'가 남아 있지 않게 여기서 되돌린다
  useEffect(() => {
    setSave({ status: { kind: 'saved' }, changesOnReopen: null });
  }, [file, reloadKey, projectGen]);
  /** 저장 실패·외부 수정 충돌 안내의 [본문 복사] 결과: 가장 최근에 누른 복사의 대기·성공·실패만 보인다. 저장 상태와는 별개다 */
  const [bodyCopy, setBodyCopy] = useState<'idle' | 'pending' | 'ok' | 'fail'>('idle');
  const bodyCopySeq = useRef(0);
  // 다른 화·다시 불러오기·다른 프로젝트로 바뀌거나 저장에 성공하면 이전 복사 결과와 늦은 응답을 버린다 (5초마다의 자동 재시도 중에는 결과를 유지한다)
  const saved = save.status.kind === 'saved';
  const conflicted = save.status.kind === 'conflict';
  /** 파일이 다른 곳에서 지워졌거나 이름이 바뀐 충돌: 디스크에 비교할 내용이 없어 [차이 보기]가 없다. 본문 복사는 상태줄에서 제공한다 */
  const deletedConflict = save.status.kind === 'conflict' && save.status.diskHash === null;
  useEffect(() => {
    bodyCopySeq.current++;
    setBodyCopy('idle');
  }, [file, reloadKey, projectGen, saved, conflicted, deletedConflict]);
  /** 저장 실패 안내의 [다시 저장]: 기존 flush() 경로로 지금 본문을 다시 저장한다. 누르는 중에는 한 번만 실행된다 */
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const retrySeq = useRef(0);
  const retryButton = useRef<HTMLButtonElement>(null);
  /** [다시 저장]이 끝났을 때 그 버튼이 아직 포커스를 갖고 있었다: 성공으로 버튼이 사라지면 편집기로 돌려준다 (재실패면 버튼이 남아 그대로) */
  const restoreAfterRetry = useRef(false);
  useEffect(() => {
    if (!restoreAfterRetry.current) return;
    restoreAfterRetry.current = false;
    const active = document.activeElement;
    // 버튼이 남았거나(재실패) 사용자가 다른 곳으로 옮겼다면(포커스가 BODY·제거된 요소가 아님) 건드리지 않는다
    if (active && active !== document.body && active.isConnected) return;
    editor.current?.focus();
  }, [retrying]);
  useEffect(() => {
    retrySeq.current++;
    retryingRef.current = false;
    setRetrying(false);
  }, [file, reloadKey, projectGen]);
  const retrySave = async () => {
    if (retryingRef.current || switchingRef.current || actingRef.current) return;
    const mine = ++retrySeq.current;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await editor.current?.flush();
    } finally {
      if (mine === retrySeq.current) {
        retryingRef.current = false;
        restoreAfterRetry.current = document.activeElement === retryButton.current;
        setRetrying(false);
      }
    }
  };
  const copyBody = async () => {
    // 누른 순간의 편집기 본문을 읽는다 (저장 시도 때의 본문이나 debounce된 값이 아니다)
    const lines = editor.current?.lines();
    if (!lines) return;
    const mine = ++bodyCopySeq.current;
    setBodyCopy('pending');
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      if (mine === bodyCopySeq.current) setBodyCopy('ok');
    } catch {
      if (mine === bodyCopySeq.current) setBodyCopy('fail');
    }
  };
  const [searching, setSearching] = useState(false);
  const [jump, setJump] = useState<Jump | null>(null);
  /** 본문에 밑줄로 표시할 문장들 (IssuesPanel이 보고하는 최신 검사 결과, 표시 전용). 화를 바꾸면 패널이 비운다 */
  /** 편집기가 새로 만들어질 때마다 늘어, 패널이 지금 본문과 인용 위치를 다시 대조하게 한다 */
  const [, setEditorTick] = useState(0);
  const [reviewMarks, setReviewMarks] = useState<{ file: string; quotes: string[] }>({ file: '', quotes: [] });
  const [ai, setAi] = useState<AiState | null>(null);
  const [aiVersion, setAiVersion] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const editor = useRef<ChapterEditorHandle>(null);
  /** 활성 탭 닫기를 기다리는 사이 사용자가 옮긴 포커스: 이웃 편집기의 시작 포커스가 빼앗지 않게 한 번 알린다 */
  const keepFocus = useRef<HTMLElement | null>(null);
  const search = useRef<SearchPanelHandle>(null);
  /** 가장 최근 검색 직전의 열린 화 상태 (결과 이동의 정확성 확인용) */
  const searchSnapshot = useRef<{ file: string; editId: string | null } | null>(null);
  /** 방금 시작한 검색 직전의 상태. 그 검색 결과가 실제로 게시될 때만 searchSnapshot이 된다 (실패·취소된 검색이 이전 결과에 적용되지 않게) */
  const pendingSnapshot = useRef<{ file: string; editId: string | null } | null>(null);

  /** 마지막 AI 상태 조회의 차례, 그리고 그 조회의 실패가 만든 상태줄 오류의 번호 (0: 없음) */
  const aiSeq = useRef(0);
  const aiErrorSeq = useRef(0);
  const refreshAi = useCallback(() => {
    // 프로젝트를 바꾼 뒤에 도착한 이전 프로젝트의 응답은 버린다. main도 이전 token의 요청은 거절한다:
    // 전환 중이면 끝나기를 기다려, 새 프로젝트가 열렸으면 그 거절을 오류로 보이지 않는다
    const gen = projectGenRef.current;
    // 같은 프로젝트의 조회가 겹치면 마지막에 시작한 조회만 화면(배지·비용·오류)에 반영한다. 늦게 끝난 이전 조회는 버린다
    const mine = ++aiSeq.current;
    const latest = () => gen === projectGenRef.current && mine === aiSeq.current;
    api.ai.analysisStatus(projectTokenRef.current).then(
      (s) => {
        if (!latest()) return;
        setAi(s);
        // 이전 조회가 만든 오류가 아직 그대로면 거둔다 (다른 조작의 오류는 번호가 달라 남는다)
        if (aiErrorSeq.current !== 0 && aiErrorSeq.current === errorSeqRef.current) setError(null);
        aiErrorSeq.current = 0;
      },
      async (e: Error) => {
        if (switchDone.current) await switchDone.current;
        if (!latest()) return;
        failRead(e, 'AI 분석 상태를 읽지 못했습니다: ');
        aiErrorSeq.current = errorSeqRef.current;
      },
    );
  }, [failRead, setError]);

  const showProject = useCallback(
    (p: ProjectOpened) => {
      projectGenRef.current += 1;
      projectTokenRef.current = p.token;
      setProjectGen(projectGenRef.current);
      if (p.rememberError) fail(p.rememberError, '폴더는 열었지만 다음 실행 때 다시 열 폴더로 기억하지 못했습니다: ');
      else setError(null);
      setProject(p);
      const first = firstReadable(p);
      setFile(first);
      setTabs(first ? [first] : []);
      // 이전 프로젝트의 이동 위치·저장 상태·알림·AI 상태를 지운다 (새 에디터와 AI 상태가 다시 알린다)
      setJump(null);
      setSave({ status: { kind: 'saved' }, changesOnReopen: null });
      setNotice(null);
      setUnlisted(null);
      setSearching(false); // 검색 결과 표시는 이전 프로젝트의 것이다 (SearchPanel은 key로 새로 시작하므로 부모의 활성 상태도 같이 초기화)
      setAi(null);
      refreshAi();
    },
    [refreshAi, fail, setError],
  );

  useEffect(() => {
    api.project
      .reopenLast()
      .then((p) => {
        if (!p) return;
        if (!('missing' in p)) return showProject(p);
        const name = p.missing.split(/[\\/]/).filter(Boolean).pop() ?? p.missing;
        setError(`마지막에 연 폴더를 열지 못했습니다: '${name}' 폴더가 그 자리에 없습니다. 옮겼거나 이름을 바꿨다면 [원고 폴더 열기]로 새 위치를 고르세요`, p.missing);
      })
      .catch((e: Error) => failRead(e, '마지막에 연 폴더를 열지 못했습니다: '))
      .finally(() => setStarting(false));
  }, [showProject, failRead, setError]);

  const openPalette = () => {
    if (projectRef.current === null) return;
    paletteOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPaletteOpen(true);
  };
  /** 팔레트를 닫는다. restore: 연 곳으로 포커스를 돌린다 (편집기에서 열었으면 PM 상태의 선택으로 되돌린다) */
  const closePalette = (restore: boolean) => {
    setPaletteOpen(false);
    const opener = paletteOpener.current;
    paletteOpener.current = null;
    if (!restore || !opener) return;
    // 닫는 렌더가 끝난 뒤에 돌려준다
    setTimeout(() => {
      if (opener.closest('.ProseMirror')) editor.current?.focus();
      else if (opener.isConnected) opener.focus();
    }, 0);
  };

  /** 현재 화를 저장한다. 저장 못 한 변경이 남으면 계속할지 묻는다 */
  const leave = useCallback(async (): Promise<boolean> => {
    const clean = (await editor.current?.flush()) ?? true;
    return clean || api.app.confirmDiscard('저장되지 않은 변경이 있습니다. 그래도 계속할까요? (변경은 사라집니다)', 'leave');
  }, []);

  /** 창 닫기: 저장을 마쳤으면 닫아도 된다고 답한다. 저장하지 못한 변경이 남았으면 renderer는 묻지 않고 main에 알린다 (폐기 확인은 main이 같은 닫기 시도에 하나만 띄운다) */
  /**
   * 창 닫기 시도가 건 편집 잠금 (시도 번호별 소유). 저장하는 동안 받은 입력이 정상 저장 뒤에도 폐기 확인을 부르지 않게 잠그되(탭 닫기·폴더 전환과 같은 깊이 계수),
   * 같은 시도의 잠금을 한 번만 돌려준다: 저장 응답이 끝났을 때(finally)나 main이 그 시도의 취소를 알렸을 때 중 먼저 오는 쪽이 돌려주고, 나중 쪽은 아무것도 하지 않는다.
   * 그래서 취소한 시도의 늦은 finally가 새 시도나 다른 조작의 잠금을 풀지 못하고, 저장이 오래 걸려도 [닫기 취소] 뒤에는 편집이 바로 돌아온다
   */
  const closeLocks = useRef(new Set<number>());
  const releaseCloseLock = useCallback((attempt: number) => {
    if (closeLocks.current.delete(attempt)) unlockEditor(false);
  }, []);
  const closeAfterSave = useCallback(
    async (attempt: number): Promise<void> => {
      // 마지막 저장 전에 먼저 잠근다: 잠그기 전에 받은 입력은 아래 flush가 저장한다
      if (!closeLocks.current.has(attempt)) {
        closeLocks.current.add(attempt);
        lockEditor();
      }
      try {
        const clean = (await editor.current?.flush()) ?? true;
        if (clean) api.app.replyClose(true, attempt);
        else api.app.unsavedClose(attempt);
      } finally {
        releaseCloseLock(attempt);
      }
    },
    [releaseCloseLock],
  );

  useEffect(() => {
    // 창 포커스를 잃은 자동 저장: 다시 만들기 실패 안내가 있으면 저장하지 않는다 (다른 앱에 본문을 복사하러 가는 순간 실패 사유가 사라지지 않게)
    const onBlur = () => void editor.current?.flush({ background: true });
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        // IME 소유 키(isComposing, 또는 keyCode 229)는 가로채지 않는다: 조합 중인 글자를 두고 명시적 저장(flush)을 하지 않고 preventDefault도 하지 않는다 (검색·팔레트 단축키와 같은 보호)
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        void editor.current?.flush();
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        // 한글 등 조합 중(isComposing, 또는 IME가 처리한 키 keyCode 229)에는 검색창으로 포커스를 옮기지 않는다: 조합 중인 글자를 확정·취소하지 못한 채 포커스가 떠나지 않게 (Ctrl+K와 같은 보호)
        if (e.isComposing || e.keyCode === 229) return;
        // 모달(환경설정·명령 팔레트·AI 실행 확인)이 열려 있으면 뒤쪽 검색창으로 포커스를 옮기지 않는다 (Ctrl+K와 같은 aria-modal 검사)
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        search.current?.focus();
      }
      // 명령 팔레트: 한글 조합 중이거나 다른 대화상자(설정·AI 실행 확인·팔레트)가 떠 있으면 열지 않는다
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        // IME 소유 키(isComposing, 또는 keyCode 229)는 가로채지 않는다: 팔레트를 열지 않고 preventDefault도 하지 않아 조합이 그대로 이어진다 (검색 단축키와 같은 보호)
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (e.repeat || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        openPalette();
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKey);
    const off = api.app.onBeforeClose((attempt) => void closeAfterSave(attempt));
    const offCancelled = api.app.onCloseCancelled((attempt) => releaseCloseLock(attempt));
    // 다른 프로그램이 화를 바꾸면 분석 상태(분석 뒤 바뀜)도 다시 읽는다
    const offOutside = api.chapters.onChangedOutside(() => refreshAi());
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey);
      off();
      offCancelled();
      offOutside();
    };
  }, [leave, closeAfterSave, releaseCloseLock, refreshAi]);

  /**
   * 원고 조작을 실행한다. 조작은 시작할 때의 프로젝트 세대(gen)를 받고, 각 await 뒤에 isCurrent(gen)로 확인한 뒤에만 화면을 바꾼다.
   * 그사이 다른 프로젝트를 열었으면 늦게 온 응답·오류는 지금 화면에 적용하지 않는다 (이미 성공한 생성·id 변경은 원래 프로젝트 파일에 남는다)
   */
  const run = (task: (gen: number) => Promise<void>) => {
    const gen = projectGenRef.current;
    return task(gen).catch((e: Error) => {
      if (gen === projectGenRef.current) fail(e);
    });
  };
  const isCurrent = (gen: number) => gen === projectGenRef.current;
  /**
   * 원고 조작 응답 뒤의 후속 요청(목록·다시 읽기) 전에 부른다. 프로젝트 전환 중이면 끝나기를 기다린다:
   * main은 열기 처리 중에 이미 새 프로젝트로 바뀌었을 수 있어, 이전 token으로 보내면 거절되어 거짓 오류가 된다.
   * 전환이 취소·실패했으면 지금 프로젝트 그대로이므로 true (후속 요청을 보낸다), 새 프로젝트가 열렸으면 false
   */
  const settled = async (gen: number) => {
    if (switchDone.current) await switchDone.current;
    return isCurrent(gen);
  };

  /** 탭을 (없으면) 더하고 그 화로 옮긴다 */
  const activate = (next: string) => {
    setTabs((t) => (t.includes(next) ? t : [...t, next]));
    setFile(next);
  };

  const openChapter = (next: string) =>
    run(async (gen) => {
      if (switchingRef.current || actingRef.current || next === file || !(await leave()) || !isCurrent(gen)) return;
      setJump(null);
      activate(next);
    });

  /**
   * 탭 닫기. 지금 화가 아닌 탭은 목록에서 빼기만 한다 (미저장 입력은 지금 화에만 있다).
   * 지금 화를 닫으면 먼저 저장하고(저장 못 하면 화 이동과 같이 계속할지 묻고, 거절하면 그대로 둔다) 오른쪽, 없으면 왼쪽 탭으로 간다.
   * 마지막 탭을 닫으면 화 없음(안내 화면)이 된다. 저장하는 동안 사용자가 다른 화로 옮겼으면 그 선택을 존중하고 탭만 뺀다.
   */
  const closeTab = (target: string) =>
    run(async (gen) => {
      if (switchingRef.current || actingRef.current) return;
      if (target !== file) {
        setTabs((t) => t.filter((f) => f !== target));
        return;
      }
      const owner = document.activeElement;
      keepFocus.current = null;
      // 마지막 저장 전에 먼저 잠근다 (chooseFolder·lockedAction과 같은 깊이 계수): 저장하는 동안 받은 입력이 정상 저장 뒤에도 "변경 버림" 확인을 부르지 않게 한다.
      // 잠그기 전에 받은 입력은 아래 leave()가 저장한다. 잠금은 모든 반환 경로에서 finally가 한 번만 돌려준다
      lockEditor();
      let replaced = false;
      try {
        if (!(await leave())) return;
        if (!isCurrent(gen)) {
          replaced = true; // 프로젝트가 바뀌어 새 에디터가 대신한다
          return;
        }
        const moved = document.activeElement;
        if (moved && moved !== owner && moved !== document.body && moved.isConnected && moved instanceof HTMLElement) keepFocus.current = moved;
        const list = tabsRef.current;
        const at = list.indexOf(target);
        const neighbor = list[at + 1] ?? list[at - 1] ?? null;
        setTabs((t) => t.filter((f) => f !== target));
        if (fileRef.current !== target) {
          replaced = true; // 저장하는 사이 사용자가 다른 화로 옮겼다
          keepFocus.current = null;
          return;
        }
        replaced = true;
        setJump(null);
        setFile(neighbor);
        if (neighbor === null) {
          setSave({ status: { kind: 'saved' }, changesOnReopen: null });
          setNotice(null);
        }
      } finally {
        unlockEditor(replaced);
      }
    });

  /** 검색 결과로 이동: 그 화를 열고 찾은 글자를 선택한다 */
  const openResult = (hit: SearchHit, match: SearchHit['matches'][number]) =>
    run(async (gen) => {
      if (switchingRef.current || actingRef.current || (hit.file !== file && !(await leave())) || !isCurrent(gen)) return;
      // 같은 화에서 검색했고 그 뒤 편집기가 한 번도 바뀌지 않았다면(다른 화로 갔다 오면 편집기가 새로 만들어져 아니다) 옛 좌표가 맞다.
      // 검색 당시의 앞뒤 줄은 결과(hit)가 갖고 있어, 화를 옮긴 뒤에도 같은 발생을 식별한다
      const snap = searchSnapshot.current;
      const pristine = !!snap && snap.file === hit.file && hit.file === fileRef.current && snap.editId !== null && snap.editId === editor.current?.editId();
      activate(hit.file);
      setJump((j) => ({
        line: hit.line,
        from: match.from,
        to: match.to,
        text: hit.text,
        pristine,
        prev: hit.prev,
        next: hit.next,
        seq: (j?.seq ?? 0) + 1,
      }));
    });

  /** 검사 근거로 이동: 그 화를 열고, 저장된 위치 대신 지금 본문에서 근거 문장을 다시 찾아 선택한다 (못 찾으면 알린다) */
  const openEvidence = (target: string, quote: string) =>
    run(async (gen) => {
      if (switchingRef.current || actingRef.current || (target !== file && !(await leave())) || !isCurrent(gen)) return;
      activate(target);
      setNotice(null);
      setJump((j) => ({ quote, seq: (j?.seq ?? 0) + 1 }));
    });

  /** 중복 id 해결: 고른 화에 새 id를 넣는다. 그 화가 열려 있으면 저장한 뒤 다시 연다 */
  const reissueId = (target: string) =>
    lockedAction(async (gen) => {
      if (!project || !(await leave()) || !isCurrent(gen)) return false;
      const ticket = ++listSeqRef.current; // 이 호출의 목록 조회(처리기 안)의 발급 번호
      const issued = await api.chapters.reissueId(target, project.token);
      // 다른 프로젝트가 열렸으면 그 화면의 에디터가 대신한다 (잠금이 풀리면 열린다)
      if (!(await settled(gen))) return true;
      if (issued.list) {
        setProject((p) => p && { ...p, list: issued.list });
        markListApplied(ticket);
      } else {
        // 발급은 성공했고 목록 조회만 실패했다: 발급 실패와 구별해 알리고, 목록만 다시 읽을 수 있게 한다 (다시 발급하지 않는다)
        failRead(issued.listError, `새 id는 발급했지만 화 목록을 다시 읽지 못했습니다. 원고는 새 id로 바뀌었습니다. `);
        failedListSeqRef.current = Math.max(failedListSeqRef.current, ticket);
        setUnlisted({ file: null, seq: errorSeqRef.current });
      }
      // 열린 화가 대상이면 새 id가 든 디스크 내용으로 다시 연다 (옛 envelope가 새 id를 되돌리지 않게)
      if (target !== file) return false;
      setReloadKey((k) => k + 1);
      return true;
    });

  /**
   * 열린 화의 제목 바꾸기. leave()를 쓰지 않는다: 제목 때문에 입력을 버리겠냐고 묻지 않고, 저장하지 못한 입력이 있으면 바꾸지 않는다.
   * 성공하면 편집기가 새 머리말·해시를 저장 기준으로 삼는다 (옛 것을 든 채면 다음 저장이 거짓 충돌이 되거나 옛 제목을 되돌린다).
   * 편집기가 마지막으로 읽거나 저장한 내용과 디스크가 다르면 main이 바꾸지 않는다 (감시 알림이 누락된 외부 수정·교체)
   */
  /** 제목 바꾸기가 만든 상태줄 오류의 번호: 다음 성공 때 그 오류만 거둔다 */
  const titleErrorSeq = useRef(-1);
  const renameChapter = async (target: string, title: string): Promise<boolean> => {
    let renamed = false;
    let adopted = false;
    await lockedAction(async (gen) => {
      if (!project || fileRef.current !== target) return false;
      const clean = (await editor.current?.flush()) ?? false;
      if (!isCurrent(gen)) return false;
      if (!clean) {
        setError('저장하지 못한 입력이 있어 제목을 바꾸지 않았습니다. 저장 문제를 해결한 뒤 다시 시도하세요');
        titleErrorSeq.current = errorSeqRef.current;
        return false;
      }
      let saved;
      try {
        saved = await api.chapters.setTitle(target, title, editor.current!.savedHash(), project.token);
      } catch (e) {
        if (isCurrent(gen)) {
          fail(e, '제목을 바꾸지 못했습니다. ');
          titleErrorSeq.current = errorSeqRef.current;
        }
        return false;
      }
      renamed = true;
      if (!(await settled(gen))) return true;
      if (titleErrorSeq.current === errorSeqRef.current) setError(null);
      setProject((p) => p && { ...p, list: { ...p.list, chapters: p.list.chapters.map((c) => (c.file === target ? { ...c, title: saved.title } : c)) } });
      // 분석·검사는 파일 내용 해시로 "바뀜"을 가린다: 표시를 지금 파일에 맞춘다
      refreshAi();
      adopted = editor.current?.adoptHeader(saved.text, saved.baseHash, saved.hash) ?? false;
      if (adopted) return false;
      setReloadKey((k) => k + 1);
      return true;
    });
    // 잠금이 풀린 뒤 본문으로 돌아간다 (커서가 남아 있다). 저장하는 동안 다른 곳으로 옮긴 포커스는 빼앗지 않는다
    const active = document.activeElement;
    if (adopted && (!active || active === document.body || active.closest('.title-edit'))) editor.current?.focus();
    return renamed;
  };

  /**
   * 화 만들기는 성공했지만 화 목록을 다시 읽지 못한 경우: 만들어진 파일 이름. 목록만 다시 읽어 복구한다 (생성은 다시 실행하지 않는다).
   * 프로젝트가 바뀌면 지운다
   */
  const [unlisted, setUnlisted] = useState<{ file: string | null; seq: number; reason?: 'recreated' } | null>(null);
  /**
   * 복구 뒤 목록 조회 실패 안내의 소유 정보: 그 안내를 만든 상태줄 오류 번호(errorSeq)와 실패한 조회의 발급 번호(ticket).
   * 이 안내는 그 조회보다 **나중에 보낸** 조회가 성공해 반영될 때만 거둔다. 더 앞선 조회의 목록은 정보만 반영하고 안내·재시도 대상은 보존한다
   */
  const recreatedNotice = useRef<{ errorSeq: number; ticket: number } | null>(null);
  /** 번호 ticket의 목록이 화면에 반영됐다: 반영된 가장 큰 번호를 올리고, 그 목록이 복구 뒤 목록 실패 안내보다 나중 조회의 것일 때만 그 안내를 거둔다 */
  const markListApplied = (ticket: number) => {
    appliedListSeqRef.current = Math.max(appliedListSeqRef.current, ticket);
    const notice = recreatedNotice.current;
    if (!notice || ticket <= notice.ticket) return;
    recreatedNotice.current = null;
    if (notice.errorSeq === errorSeqRef.current) setError(null);
    setUnlisted((u) => (u && u.reason === 'recreated' ? null : u));
  };

  /** 만들어진 화를 목록에 반영하고 연다. 목록을 읽지 못하면 "만들어졌다"고 알리고 [목록 다시 읽기]를 남긴다 (false: 에디터를 그대로 둔다) */
  const showCreated = async (gen: number, token: number, file: string, recovering = false, unlistedSeq = -1): Promise<boolean> => {
    let list;
    const ticket = ++listSeqRef.current;
    try {
      list = await api.chapters.list(token);
    } catch (e) {
      if (!isCurrent(gen)) return false;
      failRead(e, `새 화(${file})는 만들어졌지만 화 목록을 다시 읽지 못했습니다. 만든 화는 지워지지 않았습니다. `);
      failedListSeqRef.current = Math.max(failedListSeqRef.current, ticket);
      setUnlisted({ file, seq: errorSeqRef.current }); // 이 안내를 만든 순간의 번호
      return false;
    }
    if (!isCurrent(gen)) return false;
    setProject((p) => p && { ...p, list });
    markListApplied(ticket);
    // 복구했으면 이 일이 만든 안내만 지운다: 그 사이 다른 조작이 상태줄 오류를 바꿨다면(번호가 다르면) 그 오류와 기술 상세는 그대로 둔다
    if (recovering && unlistedSeq === errorSeqRef.current) setError(null);
    setUnlisted(null);
    activate(file);
    return true;
  };

  const newChapter = () =>
    lockedAction(async (gen) => {
      if (!project || !(await leave()) || !isCurrent(gen)) return false;
      const created = await api.chapters.create(project.token);
      if (!(await settled(gen))) return true;
      return showCreated(gen, project.token, created.file);
    });

  /** 생성 성공 뒤 목록 조회 실패의 복구: 목록만 다시 읽고 만든 화를 연다 (현재 화의 입력은 먼저 저장한다) */
  const rereadList = () =>
    lockedAction(async (gen) => {
      const target = unlisted;
      if (!project || !target || !(await leave()) || !isCurrent(gen)) return false;
      if (target.file) return showCreated(gen, project.token, target.file, true, target.seq);
      // id 발급 뒤의 복구: 목록만 다시 읽는다 (화는 이미 새 id로 열려 있다)
      let list;
      const ticket = ++listSeqRef.current;
      try {
        list = await api.chapters.list(project.token);
      } catch (e) {
        if (!isCurrent(gen)) return false;
        failRead(e, target.reason === 'recreated' ? RECREATED_LIST_FAILED : `새 id는 발급했지만 화 목록을 다시 읽지 못했습니다. 원고는 새 id로 바뀌었습니다. `);
        failedListSeqRef.current = Math.max(failedListSeqRef.current, ticket);
        setUnlisted({ file: null, seq: errorSeqRef.current, reason: target.reason });
        // 복구 뒤 안내의 [목록 다시 읽기]가 다시 실패해도 같은 안내의 소유 정보를 이어 간다 (새 오류 번호·새 조회 번호)
        if (target.reason === 'recreated') recreatedNotice.current = { errorSeq: errorSeqRef.current, ticket };
        return false;
      }
      if (!isCurrent(gen)) return false;
      setProject((p) => p && { ...p, list });
      markListApplied(ticket);
      if (target.seq === errorSeqRef.current) setError(null);
      setUnlisted(null);
      return false;
    });

  /**
   * [내 것으로 다시 만들기]로 저장에 성공한 뒤: 목록에 없던 화(이름이 바뀐 원본)가 보이고 중복 id 경고가 뜨도록 화 목록만 다시 읽는다.
   * 성공한 저장은 되돌리거나 실패로 바꾸지 않는다: 목록 조회가 실패하면 읽기 실패로 알리고 [목록 다시 읽기]를 남긴다.
   * 프로젝트 전환과 겹치면 전환이 끝나기를 기다렸다가, 그 사이 다른 프로젝트가 열렸으면 이전 프로젝트의 목록·오류를 지금 화면에 반영하지 않는다
   */
  const onRecreated = (_file: string, token: number) => {
    const gen = projectGenRef.current;
    const ticket = ++listSeqRef.current;
    // 더 나중에 보낸 목록 조회의 결과가 이미 반영됐다면 이 결과·오류는 낡았다. 나중 조작이 실패했거나 아직 안 끝났다면 이 응답이 가장 새 정보다
    const stale = () => !isCurrent(gen) || projectTokenRef.current !== token || ticket < appliedListSeqRef.current;
    // 오류는 더 나중에 보낸 조회의 실패 안내가 이미 표시됐을 때도 낡았다: 더 새 조작의 안내·재시도 대상(예: 방금 만든 화)을 덮지 않는다
    const staleError = () => stale() || ticket < failedListSeqRef.current;
    void (async () => {
      try {
        if (!(await settled(gen)) || stale()) return;
        const list = await api.chapters.list(token);
        if (stale()) return;
        setProject((p) => p && p.token === token ? { ...p, list } : p);
        markListApplied(ticket);
      } catch (e) {
        if (staleError()) return;
        failRead(e, RECREATED_LIST_FAILED);
        failedListSeqRef.current = Math.max(failedListSeqRef.current, ticket);
        setUnlisted({ file: null, seq: errorSeqRef.current, reason: 'recreated' });
        recreatedNotice.current = { errorSeq: errorSeqRef.current, ticket };
      }
    })();
  };

  const chooseFolder = () =>
    run(async () => {
      if (switchingRef.current) return;
      // 마지막 저장 전에 먼저 잠근다: 이 뒤의 입력은 문서에 들어가지 않고, 그 전의 입력은 아래 leave()가 지금 프로젝트에 저장한다
      switchingRef.current = true;
      setSwitching(true);
      lockEditor();
      let opened = false;
      let done!: (opened: boolean) => void;
      switchDone.current = new Promise((resolve) => (done = resolve));
      try {
        if (!(await leave())) return;
        // 열기 실패는 읽기 실패다: 쓰기 문구("파일에 쓸 수 없습니다")로 알리면 지금 원고의 저장이 실패한 것처럼 읽힌다
        const p = await api.project.choose().catch((e: Error) => void failRead(e, '폴더를 열지 못했습니다: '));
        if (p) {
          showProject(p);
          opened = true;
        }
      } finally {
        switchingRef.current = false;
        setSwitching(false);
        // 취소·실패·저장 확인 거절이면 지금 에디터를 다시 연다. 열렸으면 새 프로젝트의 새 에디터가 대신한다
        unlockEditor(opened);
        switchDone.current = null;
        done(opened);
      }
    });

  // 편집기 키는 조기 반환(프로젝트 없음) 앞에서 필요하다: 새 편집기가 만들어진 뒤에는 넘긴 내용을 버린다 (다른 화가 받지 않게)
  const editorKey = `${projectGen}:${file}:${reloadKey}`;
  useEffect(() => {
    preload.current = undefined;
  }, [editorKey]);

  const onStatus = useCallback((status: SaveStatus, changesOnReopen: number | null) => {
    setSave({ status, changesOnReopen });
    if (status.kind !== 'saved') setNotice(null);
  }, []);

  /** [디스크 내용 불러오기]가 확인해 넘긴 내용: 바로 다음에 만드는 편집기만 쓴다 */
  const preload = useRef<VerifiedRead | undefined>(undefined);
  const onReload = useCallback((outside?: boolean, verified?: VerifiedRead) => {
    preload.current = verified;
    setReloadKey((k) => k + 1);
    setJump(null);
    setNotice(outside ? '다른 프로그램에서 바뀌어 다시 불러왔습니다' : null);
  }, []);

  const onSaved = useCallback(
    (text: string) => {
      if (!file) return;
      const { title, id } = chapterInfo(text, file);
      setProject((p) =>
        p && { ...p, list: { ...p.list, chapters: p.list.chapters.map((c) => (c.file === file ? { ...c, title, id } : c)) } },
      );
      // 분석·검사한 화를 고치면 "바뀜"이 된다 (이 화를 근거로 쓴 뒤 화의 검사도)
      if (ai && (ai.states[file] === 'fresh' || Object.values(ai.checkStates).includes('fresh'))) refreshAi();
    },
    [file, ai, refreshAi],
  );

  /** 화를 디스크에서 읽는 데 성공했다: 그 프로젝트의 그 화 제목만 읽은 내용(chapterInfo 규칙)으로 맞춘다. 저장·해시·저장 상태는 건드리지 않는다 */
  const onLoaded = useCallback((loadedFile: string, token: number, text: string) => {
    const { title } = chapterInfo(text, loadedFile);
    setProject((p) => {
      if (!p || p.token !== token) return p; // 다른(같은 이름의) 프로젝트가 열렸다: 이전 읽기의 제목을 덮지 않는다
      const at = p.list.chapters.find((c) => c.file === loadedFile);
      if (!at || at.title === title) return p;
      return { ...p, list: { ...p.list, chapters: p.list.chapters.map((c) => (c.file === loadedFile ? { ...c, title } : c)) } };
    });
  }, []);

  const onQuoteMissing = useCallback(
    (quote: string) => setNotice(`근거 문장을 지금 원고에서 찾을 수 없습니다 (지워졌거나 바뀌었습니다): “${quote}”`),
    [],
  );

  const onKept = useCallback((name: string) => setNotice(`바꾸기 전 파일을 chapters/${name}에 남겼습니다`), []);

  const onMatchMissing = useCallback(() => setNotice('검색한 뒤 본문이 바뀌어 그 일치를 찾을 수 없습니다. 다시 검색해 주세요.'), []);

  const jumpHere = (at: QuoteLocation | null) =>
    setJump((j) => ({ ...(at ? { line: at.line, from: at.start, to: at.end } : { clear: true as const }), seq: (j?.seq ?? 0) + 1 }));

  if (starting) return null;

  if (!project) {
    return (
      <main className="welcome">
        {/* 장식 그림: 안내·버튼·오류는 오른쪽 패널에 그대로 있다 */}
        <div className="welcome-art" aria-hidden="true" />
        <section className="welcome-panel" aria-labelledby="welcome-title">
          {/* 어두운 테마는 금색 로고, 밝은 테마는 남색 로고 (CSS가 data-scheme으로 하나만 보인다. 숨은 쪽은 접근성 트리에서도 빠진다) */}
          <h1 id="welcome-title" className="welcome-logo">
            <img className="logo-on-dark" src={LOGO_ON_DARK} alt="LoreWeave" />
            <img className="logo-on-light" src={LOGO_ON_LIGHT} alt="LoreWeave" />
          </h1>
          <p>원고 폴더를 여세요. 폴더 안 `chapters/`의 `001.md`, `002.md` … 를 화로 읽습니다.</p>
          <p className="muted">원고 파일은 이 컴퓨터의 폴더에 저장됩니다. AI 분석은 작가가 동의하고 버튼을 누를 때에만 본문을 OpenAI로 보냅니다.</p>
          <div className="row">
            <button onClick={chooseFolder}>원고 폴더 열기</button>
            <button onClick={() => setSettingsOpen(true)}>환경설정</button>
          </div>
          {error && (
            <p className="error">
              <ErrorNote error={{ summary: error, detail: errorDetail }} />
            </p>
          )}
        </section>
        {settingsOpen && <SettingsDialog appearance={appearance} totalCostUsd={null} hasProject={false} onClose={() => setSettingsOpen(false)} onChange={() => undefined} />}
      </main>
    );
  }

  const current = project.list.chapters.find((c) => c.file === file);
  /**
   * 열린 화의 읽기 상태 (표시 전용). 편집기 인스턴스(키)별로 받아, 다른 화·프로젝트로 바뀐 뒤 이전 인스턴스의 상태가 새 화면에 남지 않게 한다.
   * 아직 이 인스턴스가 알리지 않았으면 읽는 중으로 본다. 저장 상태(save)와 저장 제어는 이 값에 영향받지 않는다
   */
  const readState: 'reading' | 'failed' | 'ready' = !file ? 'ready' : read?.key === editorKey ? read.state : 'reading';
  const titleOf = (f: string) => project.list.chapters.find((c) => c.file === f)?.title ?? f;
  const busy = switching || acting;
  const copyNote =
    bodyCopy !== 'idle' ? (
      <span className={`copy-note ${bodyCopy === 'fail' ? 'error' : 'muted'}`}>
        {' '}
        {bodyCopy === 'pending'
          ? '복사하는 중…'
          : bodyCopy === 'ok'
            ? '누른 순간의 본문 글자만 복사했습니다 (저장된 것은 아닙니다)'
            : conflicted
              ? '복사하지 못했습니다. 다시 눌러 주세요'
              : '복사하지 못했습니다. 저장 실패는 그대로입니다. 다시 눌러 주세요'}
      </span>
    ) : null;
  const saveError = save.status.kind === 'error' ? friendlyError(save.status.message) : null;
  const pendingAnalysis = ai ? Object.values(ai.states).filter((s) => s !== 'fresh').length : 0;
  /**
   * 명령 팔레트: 지금 실제로 있는 동작만. 모두 기존 경로(화 만들기·폴더 열기·저장·검색·설정·AI 컨트롤러·탭 닫기·외관 설정)를 부른다.
   * AI 명령은 도구줄·탐색기와 같은 AnalysisBar 컨트롤러 하나를 거치므로 실행 확인(동의·비용)도 같다.
   */
  const commands: PaletteCommand[] = [
    { id: 'new-chapter', label: '새 화 만들기', hint: '화 목록 끝에 빈 화를 더합니다', disabled: busy ? '다른 조작 중' : undefined, run: () => void newChapter() },
    { id: 'open-folder', label: '원고 폴더 열기…', hint: '다른 원고 폴더로 바꿉니다', disabled: switching ? '폴더를 바꾸는 중' : undefined, run: () => void chooseFolder() },
    { id: 'save', label: '현재 화 저장', shortcut: 'Ctrl+S', disabled: file ? undefined : '열린 화 없음', run: () => void editor.current?.flush() },
    { id: 'search', label: '원고 전체 검색', shortcut: 'Ctrl+Shift+F', run: () => search.current?.focus() },
    { id: 'settings', label: '환경설정 열기', hint: '테마·글꼴·AI 키와 모델', run: () => setSettingsOpen(true) },
    { id: 'analyze', label: '이 화 분석', hint: '실행 전에 범위와 예상 비용을 확인합니다', disabled: !file ? '열린 화 없음' : !ai || switching ? '준비 중' : undefined, run: () => aiRef.current?.analyzeCurrent() },
    { id: 'analyze-pending', label: `남은 화 분석 (${pendingAnalysis})`, hint: '분석하지 않았거나 분석 뒤 바뀐 화', disabled: !ai || switching ? '준비 중' : pendingAnalysis === 0 ? '남은 화 없음' : undefined, run: () => aiRef.current?.analyzePending() },
    { id: 'check', label: '이 화 검사', hint: '앞 화와 비교해 문제 가능성을 찾습니다', disabled: !file ? '열린 화 없음' : !ai || switching ? '준비 중' : undefined, run: () => aiRef.current?.checkCurrent() },
    { id: 'reload-ai', label: 'AI 분석·검사 결과 다시 읽기', hint: ai ? undefined : '처음 읽기에 실패했다면 다시 읽습니다', disabled: !project || switching ? '준비 중' : undefined, run: () => { refreshAi(); setAiVersion((v) => v + 1); } },
    { id: 'close-tab', label: '현재 탭 닫기', disabled: file ? undefined : '열린 화 없음', run: () => file && void closeTab(file) },
    ...THEMES.map((t) => ({
      id: `theme-${t.id}`,
      label: `테마: ${t.label}`,
      hint: t.scheme === 'dark' ? '다크' : '라이트',
      run: () => appearance.update({ theme: t.id, followSystem: false }),
    })),
  ];

  /**
   * 탐색기 상태 배지 (색만으로 구분하지 않는다: 기호 + 접근 이름). 검사·분석에서 읽은 실제 값만 쓴다.
   *   검사 뒤 본문이 바뀜 ◐ · 검사 최신이고 문제 가능성 n개 n · 검사 최신이고 없음 ✓ · (검사 전) 분석 최신 ✓ · 분석 뒤 바뀜 ◐ · 아무것도 안 함 –(CSS)
   * 오래된(stale) 검사의 숫자는 확정처럼 보이지 않게 숫자를 내지 않는다.
   */
  const badgeOf = (f: string): { kind: string; glyph: string; label: string } | null => {
    if (!ai) return null;
    const check = ai.checkStates[f];
    const count = ai.issueCounts[f];
    if (check === 'stale') return { kind: 'stale', glyph: '◐', label: '검사한 뒤 본문이 바뀜' };
    if (check === 'fresh') {
      return count && count > 0
        ? { kind: 'issues', glyph: String(count), label: `문제 가능성 ${count}개` }
        : { kind: 'fresh', glyph: '✓', label: '검사함: 문제 가능성 없음' };
    }
    const analysis = ai.states[f];
    if (analysis === 'fresh' || analysis === 'stale') return { kind: analysis, glyph: analysis === 'fresh' ? '✓' : '◐', label: MARK_TITLE[analysis] };
    return null;
  };

  return (
    <div className="shell">
      <header className="titlebar">
        <span className="brand">
          <img className="brand-mark" src={LOGO_MARK} alt="" width={18} height={18} />
          LoreWeave
        </span>
        <button type="button" className="search-trigger" title="명령 팔레트 (Ctrl+K)" onClick={openPalette}>
          <span aria-hidden="true">⌕</span> 명령 팔레트 <kbd>Ctrl+K</kbd>
        </button>
        <button onClick={chooseFolder} title="다른 원고 폴더 열기" disabled={switching}>
          열기
        </button>
        {/* 활동 막대가 숨는 좁은 창(<760px)에서만 보이는 설정 진입점 (CSS가 넓을 때는 display:none이라 접근 이름이 겹치지 않는다) */}
        <button type="button" className="titlebar-settings" title="환경설정" onClick={() => setSettingsOpen(true)}>
          설정
        </button>
      </header>
      <div className="shell-body">
        <ActivityBar
          searching={searching}
          onExplorer={() => search.current?.clear()}
          onSearch={() => search.current?.focus()}
          onSettings={() => setSettingsOpen(true)}
        />
        <aside className="sidebar">
          <header>
            <strong title={project.name}>{project.name}</strong>
            <button className="new-chapter" onClick={newChapter} disabled={busy}>
              + 새 화
            </button>
          </header>
          <SearchPanel
            key={projectGen}
            projectToken={project.token}
            ref={search}
            active={searching}
            onActiveChange={setSearching}
            beforeSearch={async () => {
              const saved = await (editor.current?.flush() ?? Promise.resolve());
              // 이 검색이 본 열린 화의 편집 상태를 기억한다 (결과로 이동할 때 그 뒤 편집기가 바뀌었는지 알기 위해)
              pendingSnapshot.current = editor.current && fileRef.current ? { file: fileRef.current, editId: editor.current.editId() } : null;
              return saved;
            }}
            onOpen={openResult}
            onResultShown={() => (searchSnapshot.current = pendingSnapshot.current)}
          />
          {project.list.duplicateIds.length > 0 && (
            <div className="warning duplicates" role="alert">
              같은 id를 쓰는 화가 있습니다. 파일 복사나 이름이 바뀐 파일의 복구 등으로 생길 수 있습니다. 이 안내는 파일을 바꾸거나 지우지 않으며, 아래 파일은 모두 그대로 열 수 있습니다. [새 id 발급]은 선택한 파일 머리말의 id 한 줄만 새 값으로 바꿔 저장합니다(그 파일의 본문과 다른 파일은 그대로). 열려 있는 화에 저장하지 않은 편집이 있으면 먼저 저장합니다. 각 묶음의 첫 파일에는 이 단추가 없습니다.
              {project.list.duplicateIds.map((files) => (
                <ul key={files[0]}>
                  {files.map((f, i) => (
                    <li key={f}>
                      {f}{' '}
                      {i > 0 && (
                        <button type="button" className="link" title="이 파일의 id 한 줄만 새 값으로 바꿔 저장합니다 (이 파일의 본문과 다른 파일은 그대로). 열려 있는 화에 저장하지 않은 편집이 있으면 먼저 저장합니다" onClick={() => reissueId(f)}>
                          새 id 발급
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              ))}
            </div>
          )}
          <nav aria-label="화 목록" hidden={searching}>
            <h2 className="section-label">원고</h2>
            {project.list.chapters.length === 0 && <p className="empty">아직 화가 없습니다. 위의 [+ 새 화]로 만드세요.</p>}
            {project.list.chapters.map((c) => (
              <button
                key={c.file}
                className={c.file === file ? 'chapter current' : 'chapter'}
                data-no={c.file.replace(/\.md$/, '')}
                data-ai={ai && !c.unreadable && !badgeOf(c.file) ? 'none' : undefined}
                aria-current={c.file === file ? 'page' : undefined}
                disabled={c.unreadable}
                title={c.unreadable ? 'UTF-8이 아닌 파일이라 열 수 없습니다' : c.file}
                onClick={() => openChapter(c.file)}
              >
                {c.title}
                {(() => {
                  const badge = badgeOf(c.file);
                  return badge && (
                    <span className={`mark mark-${badge.kind}`} title={badge.label} aria-label={badge.label}>
                      {badge.glyph}
                    </span>
                  );
                })()}
              </button>
            ))}
          </nav>
          <section className="ai-work" aria-label="AI 작업">
            <h2 className="section-label">AI 작업</h2>
            <div ref={setExplorerSlot} />
            <p className="local-note">
              원고 파일은 이 컴퓨터의 폴더에 저장됩니다. AI는 작가가 버튼을 눌러 동의한 때에만 원고를 OpenAI로 보냅니다. 보낼 범위는 실행 전에 보여 줍니다.
            </p>
          </section>
        </aside>
        <section className="workspace" aria-label="원고 작업 영역">
          {tabs.length > 0 && (
            <ChapterTabs tabs={tabs} current={file} titleOf={titleOf} disabled={busy} onSelect={openChapter} onClose={closeTab} />
          )}
          {file && (
            <div className="editor-toolbar">
              <span className="file-path" title={`chapters/${file}`}>
                chapters/{file}
              </span>
              <ChapterTitleEditor
                key={`${projectGen}:${file}`}
                title={current?.title ?? ''}
                disabled={busy || readState !== 'ready'}
                onSave={(title) => renameChapter(file, title)}
              />
              <div ref={setToolbarSlot} className="toolbar-actions" />
            </div>
          )}
          <main className="editor-pane">
            {file ? (
              <ChapterEditor
                key={editorKey}
                onKept={onKept}
                preload={preload.current}
                ref={editor}
                file={file}
                projectToken={project.token}
                locked={editorLocked}
                onStatus={onStatus}
                onSaved={onSaved}
                onRecreated={onRecreated}
                conflictCopy={
                  <>
                    <button type="button" onClick={() => void copyBody()}>
                      본문 복사
                    </button>
                    {copyNote}
                  </>
                }
                onCopyBody={() => void copyBody()}
                onLoaded={onLoaded}
                onReadState={(state) => setRead({ key: editorKey, state })}
                onReload={onReload}
                jump={jump}
                onQuoteMissing={onQuoteMissing}
                onMatchMissing={onMatchMissing}
                marks={reviewMarks.file === file ? reviewMarks.quotes : undefined}
                onReady={() => setEditorTick((t) => t + 1)}
                keepFocus={keepFocus}
              />
            ) : (
              <div className="editor-message">
                <p>{project.list.chapters.length === 0 ? '아직 화가 없습니다. 왼쪽 위의 [+ 새 화]로 첫 화를 만드세요.' : '왼쪽에서 화를 고르거나 새 화를 만드세요.'}</p>
                {project.list.chapters.length === 0 && !!project.looseFiles && (
                  <p>
                    기존 원고를 열려던 것이라면: 화는 연 폴더 안 `chapters/`에서 읽는데, 이 폴더 바로 안에 .md 파일이 {project.looseFiles}개 있습니다. `chapters` 폴더를
                    골랐다면 [열기]로 그 상위 폴더를 여세요.
                  </p>
                )}
              </div>
            )}
          </main>
        </section>
        {file && (
          <div className="ai-panel">
            <IssuesPanel
              // 형제(FactsPanel)와 key가 같으면 React가 이전 프로젝트의 패널을 지우지 못하고 새 패널 옆에 남긴다
              key={`issues:${projectGen}`}
              file={file}
              projectToken={project.token}
              locked={switching}
              state={ai?.checkStates[file]}
              version={aiVersion}
              currentLines={() => editor.current?.lines() ?? null}
              onJump={jumpHere}
              onOpenEvidence={openEvidence}
              onMarks={(quotes) => setReviewMarks({ file, quotes })}
              onDismissed={refreshAi}
            />
            <FactsPanel
              key={`facts:${projectGen}`}
              file={file}
              projectToken={project.token}
              locked={switching}
              state={ai?.states[file]}
              version={aiVersion}
              currentLines={() => editor.current?.lines() ?? null}
              onJump={jumpHere}
            />
          </div>
        )}
      </div>
      <footer className="statusbar" role="status">
        <span>{current?.title ?? ''}</span>
        {readState !== 'ready' && (
          // 읽기 전·읽기 실패 중에는 저장할 편집기가 없다: "저장됨" 대신 읽기 상태를 말한다 (읽기 오류와 [다시 시도]는 편집 영역이 맡는다)
          <span className={`save save-read-${readState}`}>
            <span aria-hidden="true">{readState === 'failed' ? '✕' : '…'}</span> <span>{readState === 'failed' ? '열기 실패' : '여는 중…'}</span>
          </span>
        )}
        {readState === 'ready' && (
        <span className={`save save-${save.status.kind}`}>
          <span aria-hidden="true">{STATUS_SYMBOL[save.status.kind]}</span>{' '}
          <span>
            {STATUS_TEXT[save.status.kind]}
            {save.status.kind === 'error' && `: ${saveError?.summary}.`}
          </span>
          {(save.status.kind === 'error' || retrying) && (
            <>
              {' '}
              <span>
                입력은 이 화면에 남아 있고 디스크에는 아직 저장되지 않았습니다.{' '}
                {save.status.kind === 'error' && save.status.recreate
                  ? '[다시 저장]을 누르면 삭제·이름 변경 안내로 돌아갑니다. 거기서 [내 것으로 다시 만들기]를 다시 누르세요.'
                  : 'Ctrl+S로 다시 저장할 수 있습니다.'}
              </span>
              {' '}
              {/* aria-disabled: 저장하는 중에도 포커스를 유지하고(키보드 사용자), 중복 실행은 retrySave가 막는다 */}
              <button ref={retryButton} type="button" className="link" aria-disabled={busy || retrying} onClick={() => void retrySave()}>
                {retrying ? '저장하는 중…' : '다시 저장'}
              </button>
              {' '}
              <button type="button" className="link" onClick={() => void copyBody()}>
                본문 복사
              </button>
              {copyNote}
              {saveError?.detail && (
                <>
                  {' '}
                  <button type="button" className="link" aria-expanded={saveDetailOpen} onClick={() => setSaveDetailOpen((v) => !v)}>
                    {saveDetailOpen ? '상세 닫기' : '기술 상세'}
                  </button>
                </>
              )}
            </>
          )}
          {deletedConflict && (
            <>
              {' '}
              <button type="button" className="link" onClick={() => void copyBody()}>
                본문 복사
              </button>
              {copyNote}
            </>
          )}
        </span>
        )}
        {save.changesOnReopen !== null && (
          <span className="warning">
            <span aria-hidden="true">⚠</span> {save.changesOnReopen + 1}번째 줄 근처는 다시 열면 다르게 보입니다 (예: `*` 두 개 사이가 기울임이 됨)
          </span>
        )}
        {notice && readState === 'ready' && (
          <span className="notice">
            <span aria-hidden="true">ℹ</span> {notice}
          </span>
        )}
        {ai?.recoveredFrom && (
          <span className="warning">
            <span aria-hidden="true">⚠</span> AI 분석 파일이 깨져 옮겨 두었습니다: {ai.recoveredFrom}
          </span>
        )}
        {error && (
          <span className="error">
            <span aria-hidden="true">✕</span> {error}
            {unlisted && unlisted.seq === errorSeq && (
              <>
                {' '}
                <button type="button" className="link" aria-disabled={busy} onClick={() => !busy && void rereadList()}>
                  목록 다시 읽기
                </button>
              </>
            )}
            {errorDetail && (
              <>
                {' '}
                <button type="button" className="link" aria-expanded={errorOpen} onClick={() => setErrorOpen((v) => !v)}>
                  {errorOpen ? '상세 닫기' : '기술 상세'}
                </button>
              </>
            )}
          </span>
        )}
        {unlisted && unlisted.seq !== errorSeq && (
          <span className="warning">
            <span aria-hidden="true">⚠</span> {unlisted.file ? `새 화(${unlisted.file})가 목록에 아직 없습니다` : '화 목록이 아직 갱신되지 않았습니다'}{' '}
            <button type="button" className="link" aria-disabled={busy} onClick={() => !busy && void rereadList()}>
              목록 다시 읽기
            </button>
          </span>
        )}
        {ai && ai.totalCostUsd > 0 && <span className="cost" title="사용량을 받은 응답만 더한 어림입니다. 자동 재시도의 앞선 시도 등은 빠지니 청구액은 OpenAI에서 확인하세요.">이 프로젝트 AI 비용 ${ai.totalCostUsd.toFixed(4)}</span>}
      </footer>
      {((saveDetailOpen && saveError?.detail) || (errorOpen && errorDetail)) && (
        <div className="tech-popover" role="note" aria-label="기술 상세">
          {saveDetailOpen && saveError?.detail && <code>{saveError.detail}</code>}
          {errorOpen && errorDetail && <code>{errorDetail}</code>}
        </div>
      )}
      {ai && !switching && (
        <AnalysisBar
          ref={aiRef}
          file={file}
          projectToken={project.token}
          states={ai.states}
          consent={ai.consent}
          beforeAnalyze={() => editor.current?.flush() ?? Promise.resolve()}
          onAnalyzed={() => {
            refreshAi();
            setAiVersion((v) => v + 1);
          }}
          onNeedKey={() => setSettingsOpen(true)}
          lockInput={() => {
            lockEditor();
            let released = false;
            return () => {
              if (released) return;
              released = true;
              unlockEditor(false);
            };
          }}
          toolbarSlot={toolbarSlot}
          explorerSlot={explorerSlot}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          commands={commands}
          onCancel={() => closePalette(true)}
          onRun={(c) => {
            // 닫은 뒤 실행한다 (실행이 포커스를 옮기고, Enter의 키 입력이 새 포커스로 가지 않게). 포커스를 옮기는 명령은 원래 자리로 돌려주지 않는다
            const movesFocus = ['new-chapter', 'open-folder', 'search', 'settings', 'analyze', 'analyze-pending', 'check'].includes(c.id);
            closePalette(!movesFocus);
            setTimeout(c.run, 0);
          }}
        />
      )}
      {settingsOpen && (
        <SettingsDialog appearance={appearance} totalCostUsd={ai ? ai.totalCostUsd : null} hasProject onClose={() => setSettingsOpen(false)} onChange={() => refreshAi()} />
      )}
    </div>
  );
}
