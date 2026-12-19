// 화 하나를 열어 편집하고 자동 저장한다 (M1-PLAN 1·4절).
//   - 입력이 멈추고 1.5초 뒤 저장, 부모가 flush()로 즉시 저장 (화 이동, 창 포커스 잃음, Ctrl+S, 종료)
//   - 저장은 한 번에 하나씩. 저장 중에 입력이 있으면 끝난 뒤 다시 저장한다
//   - 디스크가 다른 프로그램에서 바뀌었으면 자동 저장을 멈추고 사용자에게 묻는다

import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { openManuscript, serializeManuscript, type Doc, type Envelope } from '../../core/manuscript/index.ts';
import { editorProps, extensions } from './editor/extensions.ts';
import { lineRangeToPositions } from './editor/jump.ts';
import { ConflictCompare } from './ConflictCompare.tsx';
import { ErrorNote } from './ErrorNote.tsx';
import { friendlyReadError } from './userError.ts';
import { reviewMarksKey, type MarkRange } from './editor/reviewMarks.ts';
import { locateQuote } from '../../core/ai/locate.ts';
import { visibleLines } from '../../core/manuscript/lines.ts';

const AUTOSAVE_DELAY_MS = 1500;
const RETRY_DELAY_MS = 5000;

export type SaveStatus =
  | { kind: 'saved' }
  | { kind: 'unsaved' }
  | { kind: 'saving' }
  /** recreate: [내 것으로 다시 만들기]의 쓰기가 실패했다 ([다시 저장]은 삭제·이름 변경 안내로 돌아간다) */
  | { kind: 'error'; message: string; recreate?: boolean }
  | { kind: 'conflict'; diskHash: string | null };

/**
 * 본문 줄 line의 글자 범위 [from, to)를 선택한다. 또는 quote를 지금 에디터 본문(저장 전 입력 포함)에서 찾아 그 문장을 선택한다
 * (저장된 위치는 그 뒤 고친 원고와 맞지 않을 수 있다). seq가 바뀔 때마다 다시 이동한다
 */
/** clear: 인용을 지금 본문에서 찾지 못했을 때, 이전 선택이 근거처럼 남지 않게 선택만 접는다 */
/**
 * line 이동의 text: 검색 당시 그 줄의 글. 있으면 지금 본문에서 같은 줄을 확인한 뒤에만 옮긴다 (검색한 뒤 본문이 바뀌었을 수 있다).
 * pristine: 검색한 뒤 이 편집기가 한 번도 바뀌지 않았다 (옛 좌표가 그대로 맞다). prev/next: 검색 당시 앞뒤 줄 (null은 문서의 처음·끝, undefined는 모름)
 */
export type Jump = ({ line: number; from: number; to: number; text?: string; pristine?: boolean; prev?: string | null; next?: string | null } | { quote: string } | { clear: true }) & { seq: number };

export interface ChapterEditorHandle {
  /** 저장할 것이 있으면 저장한다. 끝난 뒤 저장 안 된 변경이 남아 있으면 false */
  /** background: 창 포커스를 잃은 자동 flush. 다시 만들기 실패 안내가 떠 있으면 그 안내를 지우지 않으려고 저장하지 않는다 (명시적 저장·이동·종료는 background 없이 부른다) */
  flush(options?: { background?: boolean }): Promise<boolean>;
  /** 지금 에디터 본문의 줄별 글자 (M2 줄 주소). 아직 열리는 중이면 null */
  lines(): string[] | null;
  /** 이 편집기 인스턴스와 편집 횟수를 합친 표식. 같으면 그 사이 문서가 바뀌지 않았다 (아직 열리는 중이면 null) */
  editId(): string | null;
  /** 입력·붙여넣기를 바로 막거나 푼다 (프로젝트를 바꾸는 동안). React 다시 그리기를 기다리지 않는다 */
  setLocked(locked: boolean): void;
  /**
   * 이 앱이 머리말만 바꾼 새 파일(text, hash)을 편집기를 다시 만들지 않고 저장 기준으로 삼는다: 본문·실행 취소·선택이 남는다.
   * 바꾸기 직전 내용(baseHash)이 이 편집기가 알던 것과 다르거나 저장 안 된 것이 있으면 아무것도 바꾸지 않고 false (부모가 다시 읽는다)
   */
  adoptHeader(text: string, baseHash: string, hash: string): boolean;
  /** 편집기가 마지막으로 읽었거나 저장한 파일 해시 */
  savedHash(): string;
  /** 편집기로 포커스를 돌린다. PM 상태의 선택으로 DOM 선택을 되돌려 놓는다 (팔레트·대화상자를 닫은 뒤) */
  focus(): void;
}

/** 읽기에 성공해 확인한 화 파일 */
export interface VerifiedRead {
  text: string;
  hash: string;
}

interface Props {
  file: string;
  /** 이 화를 연 프로젝트의 token. 읽기·쓰기에 함께 보낸다 (프로젝트가 바뀌면 main이 거절한다) */
  projectToken: number;
  onStatus(status: SaveStatus, changesOnReopen: number | null): void;
  onSaved(text: string): void;
  /**
   * 이름이 바뀌거나 지워진 화를 [내 것으로 다시 만들기]로 명시적으로 저장해 성공했다. 이동된 원본 등 목록에 없던 화가 보이도록 부모가 목록만 다시 읽는다.
   * 이 호출의 문제는 이미 성공한 저장을 실패로 바꾸지 않는다 (호출은 오류를 삼킨다)
   */
  onRecreated?(file: string, projectToken: number): void;
  /** [내 것으로 덮어쓰기]가 바꾸기 전 파일을 남겼다 */
  onKept?(name: string): void;
  /** 이 화를 디스크에서 읽는 데 성공했다 (처음 열기·[디스크 내용 불러오기]·외부 변경 재읽기·[다시 시도]). 읽은 파일 내용으로 표시 제목을 맞추는 데 쓴다. 실패·취소된 읽기는 부르지 않는다 */
  onLoaded?(file: string, projectToken: number, text: string): void;
  /** 이 화의 읽기 상태 (표시 전용: 저장 제어와 무관하다). reading: 처음 열기·[다시 시도]의 읽기 대기, failed: 읽기 실패, ready: 읽어서 편집기가 열렸다. 상태줄이 읽기 전·실패 중에 "저장됨"으로 보이지 않게 한다 */
  onReadState?(state: 'reading' | 'failed' | 'ready'): void;
  /** 디스크 내용을 다시 불러온다 (부모가 이 컴포넌트를 새로 만든다). outside: 다른 프로그램의 변경 때문에 자동으로. verified: 이미 읽어 확인한 내용 (새 편집기는 다시 읽지 않는다) */
  onReload(outside?: boolean, verified?: VerifiedRead): void;
  /** 새로 만들 때 디스크를 읽는 대신 쓸, 직전에 확인한 내용 */
  preload?: VerifiedRead;
  jump?: Jump | null;
  /** 검색 결과 이동(jump)의 줄이 지금 본문에서 사라졌거나 하나로 정할 수 없다. 아무것도 선택하지 않는다 */
  onMatchMissing?(): void;
  /** jump의 quote를 지금 본문에서 찾지 못했다 (지워졌거나 바뀜). 아무것도 선택하지 않는다 */
  onQuoteMissing?(quote: string): void;
  /** 외부 수정 충돌 안내에서 파괴적인 선택보다 먼저 보이는 [본문 복사]와 그 결과 (복사와 상태는 부모가 갖는다) */
  conflictCopy?: ReactNode;
  /** 차이 보기의 [내 내용 복사]: conflictCopy의 버튼과 같은 복사 */
  onCopyBody(): void;
  /** true면 읽기 전용 (프로젝트를 바꾸는 동안 열린 에디터) */
  locked?: boolean;
  /**
   * 물결 밑줄과 거터 점을 그릴 문장들 (최신 검사 결과의 문제 가능성). 지금 본문에서 다시 찾아 찾은 것만 그린다 (표시 전용, 문서에 저장하지 않는다)
   */
  marks?: string[];
  /** 편집기가 만들어져 본문을 읽을 수 있게 됐다 (패널이 지금 본문과 대조해 다시 그리게 한다) */
  onReady?(): void;
  /** 탭 닫기 대기 중 사용자가 옮긴 포커스를 시작 포커스가 빼앗지 않게 하는 한 번용 표시 (App이 닫기 때만 채운다) */
  keepFocus?: { current: HTMLElement | null };
}

interface Loaded {
  envelope: Envelope;
  doc: Doc;
  hash: string;
}

export const ChapterEditor = forwardRef<ChapterEditorHandle, Props>(function ChapterEditor(props, ref) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** [다시 시도]로 같은 화를 다시 읽은 횟수 (사용자가 누를 때만 늘어난다. 자동 재시도는 없다) */
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const onLoadedRef = useRef(props.onLoaded);
  onLoadedRef.current = props.onLoaded;
  const onReadStateRef = useRef(props.onReadState);
  onReadStateRef.current = props.onReadState;
  // 읽기 상태를 알린다 (이 인스턴스의 것만: 화·프로젝트가 바뀌면 부모가 이 컴포넌트를 새로 만들고, 늦은 응답은 cancelled로 버려져 상태를 바꾸지 못한다)
  const readState: 'reading' | 'failed' | 'ready' = loaded ? 'ready' : loadError && !retrying ? 'failed' : 'reading';
  useEffect(() => {
    onReadStateRef.current?.(readState);
  }, [readState]);
  /** 읽기 안내 영역(오류/여는 중 모두 같은 <p>): 다시 시도 버튼이 사라져도 포커스가 BODY로 잃어지지 않게 이 영역이 포커스를 받는다 */
  const message = useRef<HTMLParagraphElement>(null);
  /** [다시 시도]를 눌러 포커스를 안내 영역으로 옮겨 둔 상태 (재실패로 새 다시 시도 버튼이 나타나면 그 버튼으로 돌려준다) */
  const refocusRetry = useRef(false);

  const [preload] = useState(() => props.preload);

  useEffect(() => {
    let cancelled = false;
    (attempt === 0 && preload ? Promise.resolve(preload) : window.loreweave.chapters.read(props.file, props.projectToken)).then(
      ({ text, hash }) => {
        if (cancelled) return;
        // [다시 시도]를 누른 뒤 응답을 기다리는 사이 사용자가 다른 살아있는 컨트롤로 옮겼다면, 편집기의 시작 포커스가 그 선택을 빼앗지 않게 한 번용 표시(keepFocus)로 알린다.
        // (시작 포커스는 호출 시점의 포커스와 같으면 기존 버튼으로 보고 편집기가 가져가므로, 사용자가 이미 옮겨 둔 포커스를 따로 알려야 한다)
        if (refocusRetry.current) {
          const a = document.activeElement;
          if (a instanceof HTMLElement && a !== document.body && a !== message.current && a.isConnected && props.keepFocus) props.keepFocus.current = a;
        }
        setLoaded({ ...openManuscript(text), hash });
        onLoadedRef.current?.(props.file, props.projectToken, text);
        setLoadError(null);
        setRetrying(false);
      },
      (e: Error) => {
        if (cancelled) return;
        setLoadError(e.message);
        setRetrying(false);
      },
    );
    // 화·프로젝트가 바뀌거나 다시 시도하면 이전 읽기의 늦은 응답은 버린다
    return () => {
      cancelled = true;
    };
  }, [props.file, props.projectToken, attempt]);

  useEffect(() => {
    if (!refocusRetry.current) return;
    if (loaded) {
      refocusRetry.current = false;
      return;
    }
    if (loadError && !retrying) {
      refocusRetry.current = false;
      // 그 사이 사용자가 다른 컨트롤로 옮겼다면(포커스가 안내 영역이 아니면) 건드리지 않는다
      if (document.activeElement === message.current) message.current?.querySelector('button')?.focus();
    }
  }, [loaded, loadError, retrying]);

  if (loadError && !retrying)
    return (
      <p ref={message} tabIndex={-1} className="editor-message">
        {/* 기본 안내에는 IPC 문구·영문 시스템 오류·경로·코드를 두지 않고, 원문은 펼치는 기술 상세에 둔다. 상세의 열림은 이 오류 표시의 수명에만 속한다 (다시 시도·다른 화로 가면 새로 접힌 채 시작) */}
        <ErrorNote
          prefix="이 화를 열 수 없습니다"
          error={friendlyReadError(loadError)}
          retryLabel="다시 시도"
          onRetry={() => {
            if (message.current?.contains(document.activeElement)) {
              message.current.focus();
              refocusRetry.current = true;
            }
            setRetrying(true);
            setAttempt((n) => n + 1);
          }}
        />
      </p>
    );
  if (!loaded)
    return (
      <p ref={message} tabIndex={-1} className="editor-message">
        여는 중…
      </p>
    );
  return <LoadedEditor ref={ref} {...props} loaded={loaded} />;
});

/**
 * 한 프레임 뒤에, 그 시점의 포커스를 보고 편집기에 포커스를 준다. 입력란(검색창 등)에 포커스가 있으면 주지 않는다.
 * TipTap의 commands.focus / chain().focus()는 view.focus()를 requestAnimationFrame으로 예약해 실행 시점의 포커스를 보지 못한다 —
 * 예약 뒤에 사용자가 검색창을 선택하면 그 선택을 덮고, 이어지는 글자·Enter가 원고로 들어간다. 그래서 선택은 포커스 없이 즉시 설정하고 포커스만 이 함수로 준다
 */
function focusEditorUnlessTyping(target: Editor, keepFocus?: { current: HTMLElement | null }): void {
  // 호출 시점의 포커스: 한 프레임 뒤 실행될 때 포커스가 다른 살아있는 컨트롤로 옮겨져 있으면 사용자가 그사이(Tab 등) 고른 것이므로 빼앗지 않는다
  const before = document.activeElement;
  requestAnimationFrame(() => {
    // 탭 닫기를 기다리는 사이 사용자가 직접 옮긴 포커스(남은 탭 등)는 이웃 편집기가 만들어진 뒤에도 빼앗지 않는다. 한 번 쓰면 비운다
    const kept = keepFocus?.current ?? null;
    if (keepFocus) keepFocus.current = null;
    if (kept && kept.isConnected && document.activeElement === kept) return;
    if (target.isDestroyed || target.view.hasFocus()) return;
    // 늦게 준비된 편집기·검색 이동이 열린 모달(설정·팔레트·AI 확인)의 키보드 포커스를 빼앗지 않는다: 모달이 닫히면 모달이 연 곳으로 포커스를 돌려준다
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    if (active && active !== before && active !== document.body && active.isConnected) return;
    target.view.focus();
  });
}

let editorInstances = 0;

const LoadedEditor = forwardRef<ChapterEditorHandle, Props & { loaded: Loaded }>(function LoadedEditor(
  { file, projectToken, loaded, onStatus, onSaved, onRecreated, onKept, onReload, jump, onQuoteMissing, onMatchMissing, locked = false, marks, onReady, keepFocus, conflictCopy, onCopyBody },
  ref,
) {
  const onRecreatedRef = useRef(onRecreated);
  onRecreatedRef.current = onRecreated;
  const onKeptRef = useRef(onKept);
  onKeptRef.current = onKept;
  const editorRef = useRef<Editor | null>(null);
  const hash = useRef<string | null>(loaded.hash);
  /** 저장할 때 본문을 감싸는 BOM·줄바꿈·머리말. 제목 바꾸기가 새 머리말로 바꾼다 */
  const envelope = useRef(loaded.envelope);
  const version = useRef(0);
  const [instanceId] = useState(() => ++editorInstances);
  const savedVersion = useRef(0);
  // 바깥 변경 충돌을 알린 횟수. 저장이 시작된 뒤 늘었다면 그 저장의 늦은 성공 응답이 충돌을 지우면 안 된다
  const conflictSeq = useRef(0);
  const saving = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 에디터 콜백과 타이머가 최신 상태를 보도록 ref에도 둔다
  const status = useRef<SaveStatus>({ kind: 'saved' });
  const [conflict, setConflict] = useState<{ diskHash: string | null } | null>(null);
  /**
   * [내 것으로 다시 만들기]가 실패한 상태: 자동 저장·자동 재시도는 이미 없는 파일의 옛 해시로 쓰므로 충돌 안내로 되돌아가 실패 사유를 지운다.
   * 이 동안 입력·조합·대기 중이던 자동 저장은 실패 안내를 바꾸지 않고(본문은 편집기에 그대로 있다), 명시적 저장(Ctrl+S·[다시 저장]·화 이동)과 바깥 변경 충돌이 오면 풀린다
   */
  const recreateFailed = useRef(false);
  /** 충돌 안내의 [차이 보기]: 내 화면과 디스크를 읽기 전용으로 비교한다 */
  const [comparing, setComparing] = useState(false);
  /** 승인했지만 디스크나 화면의 글이 바뀌었거나 읽지 못해 적용하지 않았다 */
  const [voided, setVoided] = useState(false);
  const asking = useRef(false);
  const alive = useRef(true);
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /**
   * 충돌을 푸는 파괴적 선택을 묻고 then을 실행한다. 승인은 물을 때의 화면 글에만 유효하다.
   * 덮어쓰기의 디스크 변화는 확인 대상 해시로 쓰는 main의 검사가 막는다.
   * 불러오기는 지금 편집기를 버리기 전에 디스크를 읽어, 읽기에 성공하고 해시가 물을 때의 것일 때만 넘긴다 (파일 감시 알림이 늦어도 글이 먼저 사라지지 않게)
   */
  const confirmThen = async (kind: 'reload' | 'overwrite', message: string, diskHash: string, then: (verified?: VerifiedRead) => void) => {
    if (asking.current) return;
    asking.current = true;
    setVoided(false);
    const shown = version.current;
    try {
      if (!(await window.loreweave.app.confirmDiscard(message, kind)) || !alive.current) return;
      let verified: VerifiedRead | undefined;
      if (kind === 'reload') {
        try {
          const read = await window.loreweave.chapters.read(file, projectToken);
          openManuscript(read.text); // 열 수 없는 내용이면 여기서 던진다
          verified = read;
        } catch {
          verified = undefined;
        }
        if (!alive.current) return;
        const known = conflictRef.current?.diskHash;
        // 감시 알림보다 먼저 알게 된 새 내용: 충돌 대상을 갱신해 다음 선택이 그 내용을 묻게 한다
        if (verified && verified.hash !== diskHash && known === diskHash) {
          conflictSeq.current++;
          report({ kind: 'conflict', diskHash: verified.hash });
        }
        if (verified?.hash !== diskHash || known !== diskHash) {
          setVoided(true);
          return;
        }
      }
      if (version.current !== shown) {
        setVoided(true);
        return;
      }
      then(verified);
    } finally {
      asking.current = false;
    }
  };

  const report = useCallback(
    (next: SaveStatus, changesOnReopen: number | null = null) => {
      status.current = next;
      if (next.kind !== 'error') recreateFailed.current = false;
      setConflict(next.kind === 'conflict' ? { diskHash: next.diskHash } : null);
      if (next.kind !== 'conflict') {
        setComparing(false);
        setVoided(false);
      }
      onStatus(next, changesOnReopen);
    },
    [onStatus],
  );

  const isComposing = useCallback(() => {
    const ed = editorRef.current;
    return !!ed && !ed.isDestroyed && ed.view.composing;
  }, []);

  const schedule = useCallback((delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      // 자동저장·재시도 타이머는 조합(한글 등) 중에 미확정 글자를 디스크에 쓰지 않는다. 폴링하지 않고 그냥 두면 compositionend가 다시 건다.
      // (명시적 flush(이동·창 닫기·blur·Ctrl+S)는 이 경로가 아니라 saveRef를 직접 부르므로 그대로다)
      if (isComposing()) return;
      void saveRef.current(undefined, true);
    }, delay);
  }, [isComposing]);

  /** expected: 덮어쓰기를 고른 경우 디스크의 해시. auto: 자동저장·재시도 타이머가 부른 저장 (명시적 flush는 아니다) */
  const save = useCallback(
    async (expected?: string | null, auto = false, background = false): Promise<boolean> => {
      if (saving.current) {
        await saving.current;
        // 자동저장은 기존 쓰기를 기다리는 사이 조합이 시작됐다면 새 미확정 스냅샷을 쓰지 않는다 (compositionend가 다시 건다). 명시적 flush는 기존대로 대기 뒤 최신 본문을 저장한다
        if (auto && isComposing()) return false;
        // 기다리던 쓰기가 다시 만들기 실패로 끝났다면, 자동 저장·창 포커스를 잃은 자동 flush는 그 실패 안내를 지우지 않는다 (명시적 flush는 그대로 저장한다)
        if ((auto || background) && recreateFailed.current) return false;
        return saveRef.current(expected, auto, background);
      }
      if ((auto || background) && recreateFailed.current) return false;
      const editor = editorRef.current;
      // 지워지거나 이름이 바뀐 화(충돌)와 다시 만들기 실패는 고친 것이 없어도 화면의 글이 그 파일에 없다: 저장됨으로 답해 조용히 버리게 하지 않는다
      const offDisk = status.current.kind === 'conflict' || recreateFailed.current;
      if (!editor) return true;
      if (version.current === savedVersion.current && expected === undefined && !offDisk) {
        if (auto || background) return true;
        // 감시 알림이 누락된 삭제·이름 변경: 화면의 글이 유일한 사본일 수 있으니 떠나기 전에 파일이 있는지 본다. 없을 때만 충돌로 알리고, 확인하지 못한 것은 삭제로 치지 않는다
        const missing = await window.loreweave.chapters.hash(file, projectToken).then((h) => h === null, () => false);
        // 확인하는 사이 입력·저장·충돌 알림이 있었으면 그 상태로 다시 판정한다
        if (version.current !== savedVersion.current || saving.current || status.current.kind === 'conflict') return saveRef.current(expected, auto, background);
        if (!missing) return true;
        conflictSeq.current++;
        report({ kind: 'conflict', diskHash: null });
        return false;
      }
      if (status.current.kind === 'conflict' && expected === undefined) return false;
      if (timer.current) clearTimeout(timer.current);

      const target = version.current;
      const seq = conflictSeq.current;
      const result = serializeManuscript({ envelope: envelope.current, doc: editor.getJSON() as Doc });
      if (!result.ok) {
        report({ kind: 'error', message: '저장하면 글자 일부가 사라져서 저장하지 않았습니다' });
        return false;
      }
      report({ kind: 'saving' });
      const run = (async () => {
        try {
          const write = await window.loreweave.chapters.write(
            file,
            result.text,
            expected === undefined ? hash.current : expected,
            projectToken,
            // 문자열 expected는 [내 것으로 덮어쓰기]뿐이다: 바꾸기 전 파일을 남긴다
            typeof expected === 'string',
          );
          // 덮어쓰기를 골랐는데 그사이 디스크가 바뀌어 쓰지 않았다면 알린다: 조용히 안내만 남으면 같은 선택을 다시 눌러 보지 못한 새 내용을 지운다
          if (write.status === 'conflict' && typeof expected === 'string') setVoided(true);
          // 쓰는 동안 바깥 변경 충돌(watcher)이 알려졌다면 그 충돌이 최신 상태다: 이 저장의 결과(성공·conflict·실패)로 해시·저장 상태·충돌 안내를 덮지 않는다
          if (conflictSeq.current !== seq) return false;
          if (write.status === 'conflict') {
            report({ kind: 'conflict', diskHash: write.diskHash });
            return false;
          }
          hash.current = write.hash;
          savedVersion.current = target;
          onSaved(result.text);
          const clean = version.current === target;
          report(clean ? { kind: 'saved' } : { kind: 'unsaved' }, result.changesOnReopen);
          if (write.kept) onKeptRef.current?.(write.kept);
          if (!clean) schedule(AUTOSAVE_DELAY_MS);
          // expected === null은 이름이 바뀌거나 지워진 화를 [내 것으로 다시 만들기]로 저장한 경우뿐이다 (자동 저장·덮어쓰기는 undefined·해시)
          if (expected === null) {
            try {
              onRecreatedRef.current?.(file, projectToken);
            } catch {
              // 목록 갱신 호출의 문제로 이미 성공한 저장을 실패로 바꾸지 않는다
            }
          }
          return clean;
        } catch (e) {
          if (conflictSeq.current !== seq) return false;
          report({ kind: 'error', message: e instanceof Error ? e.message : String(e), recreate: expected === null });
          // [내 것으로 다시 만들기]가 실패했을 때는 자동 재시도를 걸지 않는다: 재시도는 이미 없는 파일의 옛 해시로 쓰므로 충돌 안내로 되돌아가 실패 사유가 몇 초 만에 사라진다.
          // 사용자는 저장 실패 안내의 [다시 저장]·[본문 복사]를 쓰고, 다시 시도하려면 충돌 안내로 돌아온 뒤 [내 것으로 다시 만들기]를 누른다
          if (expected !== null) schedule(RETRY_DELAY_MS);
          else recreateFailed.current = true;
          return false;
        }
      })();
      saving.current = run;
      try {
        return await run;
      } finally {
        saving.current = null;
      }
    },
    [file, projectToken, onSaved, report, schedule, isComposing],
  );
  const saveRef = useRef(save);
  saveRef.current = save;

  // 검토 표시: marks를 지금 본문에서 다시 찾아 확인된 범위만 장식으로 건다. 조합 중(한글 등)에는 건드리지 않고 끝난 뒤에 건다
  const marksRef = useRef<string[]>(marks ?? []);
  marksRef.current = marks ?? [];
  const markTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyMarks = useCallback(() => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    if (ed.view.composing) {
      markTimer.current = setTimeout(applyMarks, 300);
      return;
    }
    const ranges: MarkRange[] = [];
    if (marksRef.current.length > 0) {
      const lines = visibleLines(ed.getJSON() as Doc);
      for (const quote of marksRef.current) {
        const at = locateQuote(lines, quote);
        const range = at && lineRangeToPositions(ed, at.line, at.start, at.end);
        if (range && range.from < range.to) ranges.push(range);
      }
    }
    // 메타만 있는 트랜잭션: 문서·선택·undo 기록을 바꾸지 않는다
    ed.view.dispatch(ed.state.tr.setMeta(reviewMarksKey, ranges).setMeta('addToHistory', false));
  }, []);
  const scheduleMarks = useCallback(() => {
    if (markTimer.current) clearTimeout(markTimer.current);
    markTimer.current = setTimeout(applyMarks, 500);
  }, [applyMarks]);

  const editor = useEditor({
    extensions,
    editorProps,
    content: loaded.doc,
    enableInputRules: false,
    enablePasteRules: false,
    shouldRerenderOnTransaction: false,
    // 이동할 곳이 있으면 처음 자리로 포커스를 옮기지 않는다 (나중에 실행돼 선택을 덮어쓴다).
    // 시작 포커스는 TipTap의 autofocus 대신 onCreate에서 준다: autofocus는 편집기가 만들어진 뒤(본문 읽기가 끝난 뒤) 무조건 포커스를 가져가서,
    // 그 사이 사용자가 검색창에 쓰던 글자나 Enter가 원고에 들어간다. 검색창 같은 입력란에 포커스가 있으면 가져가지 않는다 (버튼 등에서 화를 연 경우는 전처럼 편집기가 받는다).
    // 확인은 포커스를 주는 바로 그 시점에 한다: TipTap의 commands.focus는 안에서 requestAnimationFrame으로 view.focus()를 다시 예약해, 예약 뒤에 사용자가 검색창을 고르면 그 선택을 덮어쓴다.
    // 그래서 한 프레임 뒤(편집기가 화면에 붙은 뒤)에 실행 시점의 포커스를 보고 view.focus()를 즉시 한다 (지연 focus를 다시 예약하지 않는다).
    // 선택은 건드리지 않는다: 새 편집기의 기본 선택이 이미 문서 시작이고, 그 사이 같은 화의 검색 결과 이동(jump)이 만든 선택을 시작 위치로 되돌리면 안 된다
    autofocus: false,
    onCreate: ({ editor: created }) => {
      onReady?.();
      if (jump) return;
      focusEditorUnlessTyping(created, keepFocus);
    },
    editable: !locked,
    onUpdate: () => {
      if (marksRef.current.length > 0) scheduleMarks();
      version.current++;
      if (status.current.kind === 'conflict') return;
      // 다시 만들기 실패 뒤의 입력: 최신 본문은 편집기에 있고 실패 안내·[본문 복사]·[다시 저장]을 그대로 둔다 (자동 저장은 걸지 않는다)
      if (recreateFailed.current) return;
      report({ kind: 'unsaved' });
      schedule(AUTOSAVE_DELAY_MS);
    },
  });
  editorRef.current = editor;

  useImperativeHandle(
    ref,
    () => ({
      flush: (options) => saveRef.current(undefined, false, options?.background === true),
      lines: () => (editor ? visibleLines(editor.getJSON() as Doc) : null),
      editId: () => (editor ? `${instanceId}:${version.current}` : null),
      adoptHeader: (text, baseHash, next) => {
        if (hash.current !== baseHash || saving.current || version.current !== savedVersion.current || status.current.kind === 'conflict') return false;
        envelope.current = openManuscript(text).envelope;
        hash.current = next;
        return true;
      },
      savedHash: () => hash.current ?? '',
      // 편집 가능 여부만 바꾸고 변경 알림(onUpdate)은 내지 않는다
      setLocked: (on) => editor?.setEditable(!on, false),
      focus: () => editor?.view.focus(),
    }),
    [editor],
  );

  useEffect(() => {
    editor?.setEditable(!locked, false);
  }, [editor, locked]);

  // 조합이 끝나면 조합 중 건너뛴 자동저장을 기존 정책(저장 실패 뒤는 재시도 간격, 그 밖은 자동저장 간격)으로 다시 건다: 추가 입력이 없어도 저장된다
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    const onEnd = () => {
      if (status.current.kind === 'conflict' || recreateFailed.current || version.current === savedVersion.current) return;
      schedule(status.current.kind === 'error' ? RETRY_DELAY_MS : AUTOSAVE_DELAY_MS);
    };
    dom.addEventListener('compositionend', onEnd);
    return () => dom.removeEventListener('compositionend', onEnd);
  }, [editor, schedule]);

  const marksKey = (marks ?? []).join('\n');
  useEffect(() => {
    if (editor) scheduleMarks();
  }, [editor, marksKey, scheduleMarks]);

  useEffect(() => {
    if (!editor || !jump) return;
    // 찾지 못했으면 이전에 선택해 둔 다른 글자가 근거처럼 남지 않게 선택만 접는다 (본문은 그대로)
    const collapse = () => {
      editor.commands.setTextSelection(editor.state.selection.head);
      focusEditorUnlessTyping(editor);
    };
    if ('clear' in jump) {
      collapse();
      return;
    }
    const current = visibleLines(editor.getJSON() as Doc);
    let at: { line: number; start: number; end: number } | null;
    if ('quote' in jump) at = locateQuote(current, jump.quote);
    else if (jump.text === undefined) at = { line: jump.line, start: jump.from, end: jump.to };
    else {
      // 검색 결과: 검색한 뒤 이 편집기가 바뀌지 않았으면 옛 좌표가 그대로 맞다. 바뀌었다면 줄 글이 같다는 것만으로 같은 일치라고 보지 않는다 (같은 문장이 반복되면
      // 앞에 문단이 더해진 뒤 옛 좌표에 다른 반복이 놓일 수 있다): 검색 당시 앞뒤 줄까지 같은 줄이 본문에 하나뿐일 때만 그 줄로 간다.
      // 정할 수 없으면 엉뚱한 글자를 일치처럼 선택하지 않는다 (앞뒤 줄 정보가 없는 이동은 같은 자리의 같은 줄, 아니면 같은 줄이 하나뿐일 때)
      let line = -1;
      if (jump.pristine && current[jump.line] === jump.text) line = jump.line;
      else if (jump.prev !== undefined && jump.next !== undefined) {
        const same = current.flatMap((t, i) => (t === jump.text && (current[i - 1] ?? null) === jump.prev && (current[i + 1] ?? null) === jump.next ? [i] : []));
        if (same.length === 1) line = same[0]!;
      } else {
        if (current[jump.line] === jump.text) line = jump.line;
        else {
          const same = current.flatMap((t, i) => (t === jump.text ? [i] : []));
          if (same.length === 1) line = same[0]!;
        }
      }
      at = line < 0 ? null : { line, start: jump.from, end: jump.to };
    }
    const range = at && lineRangeToPositions(editor, at.line, at.start, at.end);
    if (!range) {
      if ('quote' in jump) onQuoteMissing?.(jump.quote);
      else if (jump.text !== undefined) onMatchMissing?.();
      collapse();
      return;
    }
    editor.commands.setTextSelection(range);
    focusEditorUnlessTyping(editor);
    // 찾은 글자를 화면 가운데로 (가장자리에 걸리지 않게)
    const { node } = editor.view.domAtPos(range.from);
    (node instanceof Element ? node : node.parentElement)?.scrollIntoView({ block: 'center' });
    // onQuoteMissing이 바뀌어도 다시 이동하지 않는다 (jump가 바뀔 때만)
  }, [editor, jump]);

  // 다른 프로그램이 이 화를 바꾸면: 저장 안 된 변경이 없으면 다시 불러오고, 있으면 자동 저장을 멈추고 묻는다
  useEffect(
    () =>
      window.loreweave.chapters.onChangedOutside((change) => {
        if (change.file !== file || change.hash === hash.current) return;
        const clean = version.current === savedVersion.current && !saving.current;
        if (clean && change.hash !== null) onReload(true);
        else {
          conflictSeq.current++;
          report({ kind: 'conflict', diskHash: change.hash });
        }
      }),
    [file, onReload, report],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (markTimer.current) clearTimeout(markTimer.current);
    },
    [],
  );

  return (
    <>
      {conflict && (
        <div className="conflict" role="alert">
          <span>
            {conflict.diskHash === null
              ? '이 화 파일이 다른 곳에서 지워졌거나 이름이 바뀌었습니다.'
              : '이 화가 다른 프로그램에서 바뀌었습니다. 자동 저장을 멈췄습니다. 파일 이름이나 순서를 바꿨다면 이 파일에는 다른 화가 들어 있을 수 있으니 [차이 보기]로 확인하세요.'}
          </span>
          {voided && <span>디스크나 화면의 글이 바뀌었거나 디스크를 읽지 못해 아무것도 하지 않았습니다. 다시 골라 주세요.</span>}
          {conflict.diskHash !== null && conflictCopy}
          <button
            onClick={async () => {
              // 지금 알려진 디스크 해시(확인 대상)를 먼저 잡는다. 덮어쓰기는 디스크의 외부 수정이 사라지는 동작이라 먼저 확인하고(삭제 충돌의 다시 만들기는 지울 외부 내용이 없어 그대로),
              // 동의하면 그 해시로 기존 저장 경로를 한 번 실행한다: 그 뒤 디스크가 또 바뀌었다면 해시 검사가 막아 새 바이트를 덮지 않고 충돌로 남는다
              const target = conflict.diskHash;
              if (target === null) void saveRef.current(target);
              else await confirmThen('overwrite', '지금 디스크의 파일(다른 화일 수 있습니다)이 화면의 글로 바뀝니다. 바꾸기 전 파일은 chapters 폴더에 .bak 사본으로 남깁니다. 계속할까요?', target, () => void saveRef.current(target));
            }}
          >
            {conflict.diskHash === null ? '내 것으로 다시 만들기' : '내 것으로 덮어쓰기'}
          </button>
          {conflict.diskHash !== null && (
            <button
              onClick={async () => {
                // 미저장 수정이 사라지는 동작이라 먼저 확인한다 (화 이동과 같은 main의 확인창). 취소하면 편집기·undo·충돌 안내·디스크는 그대로다
                const target = conflict.diskHash!;
                await confirmThen('reload', '저장되지 않은 내 수정이 사라지고 디스크 내용을 불러옵니다. 계속할까요?', target, (verified) => onReload(false, verified));
              }}
            >
              디스크 내용 불러오기 (내 수정은 버림)
            </button>
          )}
          {conflict.diskHash !== null && (
            <button type="button" aria-expanded={comparing} onClick={() => setComparing((v) => !v)}>
              {comparing ? '차이 닫기' : '차이 보기'}
            </button>
          )}
        </div>
      )}
      {conflict && conflict.diskHash !== null && comparing && editor && (
        <ConflictCompare file={file} projectToken={projectToken} diskHash={conflict.diskHash} editor={editor} onCopy={onCopyBody} />
      )}
      <EditorContent editor={editor} className="manuscript" />
    </>
  );
});
