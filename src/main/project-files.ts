// 원고 폴더의 파일 입출력 (M1-PLAN 4절). Electron에 의존하지 않아 Node에서 바로 테스트한다.
//   - 쓰기는 같은 폴더의 임시 파일 → fsync → 이름 바꾸기 (원자적 쓰기)
//   - 쓰기 직전과 이름 바꾸기(시도마다) 직전에 디스크 내용의 해시를 읽을 때의 해시와 비교해, 다른 프로그램이 바꾼 내용을 덮어쓰지 않는다
//     (마지막 비교와 이름 바꾸기 사이의 짧은 틈은 일반 파일 시스템에서 막을 수 없다.
//      다만 파일이 없어야 하는 쓰기(expectedHash null)는 이름 바꾸기 대신 하드 링크로 게시해, 그 틈에 생긴 외부 파일을 덮지 않는다)
//   - UTF-8이 아닌 파일은 열지 않는다 (잘못 읽은 채로 저장하면 원고가 깨진다)

import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CHAPTERS_DIR,
  chapterInfo,
  findDuplicateIds,
  isChapterFileName,
  newChapterText,
  nextChapterFile,
  setChapterTitle,
  setFrontmatterField,
  sortChapterFiles,
} from '../core/project/chapters.ts';

export interface ChapterSummary {
  file: string;
  title: string;
  id: string | null;
  /** UTF-8이 아니라 열 수 없는 파일 */
  unreadable: boolean;
}

export interface ChapterList {
  chapters: ChapterSummary[];
  /** 같은 id를 쓰는 파일 묶음 */
  duplicateIds: string[][];
}

export interface ChapterContent {
  text: string;
  hash: string;
}

export type WriteResult =
  /** kept: 덮어쓰기 전에 남긴 사본의 파일 이름 (chapters 폴더 안) */
  | { status: 'saved'; hash: string; kept?: string }
  /** 디스크 내용이 마지막으로 읽은 것과 다르다. 파일이 없어졌으면 diskHash는 null */
  | { status: 'conflict'; diskHash: string | null };

export class NotUtf8Error extends Error {
  constructor(readonly file: string) {
    super(`UTF-8이 아닌 파일은 열 수 없습니다: ${file}`);
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function chapterPath(root: string, file: string): string {
  if (!isChapterFileName(file)) throw new Error(`잘못된 화 파일 이름: ${file}`);
  return join(root, CHAPTERS_DIR, file);
}

async function readBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** UTF-8로 읽는다. UTF-8이 아니면 null */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** `chapters/` 안의 화 파일 이름 (정렬 안 함). 폴더가 없으면 빈 목록 */
export async function chapterFileNames(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, CHAPTERS_DIR), { withFileTypes: true });
    return entries.filter((e) => e.isFile() && isChapterFileName(e.name)).map((e) => e.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

export async function listChapters(root: string): Promise<ChapterList> {
  const files = sortChapterFiles(await chapterFileNames(root));
  const chapters = await Promise.all(
    files.map(async (file): Promise<ChapterSummary> => {
      const text = decodeUtf8(await readFile(chapterPath(root, file)));
      if (text === null) return { file, title: file.replace(/\.md$/, ''), id: null, unreadable: true };
      return { file, ...chapterInfo(text, file), unreadable: false };
    }),
  );
  return { chapters, duplicateIds: findDuplicateIds(chapters) };
}

/** 폴더 바로 안(`chapters/` 밖)의 `.md` 파일 수. 안내용이라 읽지 못하면 0 (열기를 실패시키지 않는다) */
export async function looseChapterFileCount(root: string): Promise<number> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && isChapterFileName(e.name)).length;
  } catch {
    return 0;
  }
}

/** 디스크에 있는 화 파일의 해시. 파일이 없으면 null */
export async function chapterHash(root: string, file: string): Promise<string | null> {
  const bytes = await readBytes(chapterPath(root, file));
  return bytes ? hashOf(bytes) : null;
}

export async function readChapter(root: string, file: string): Promise<ChapterContent> {
  const bytes = await readFile(chapterPath(root, file));
  const text = decodeUtf8(bytes);
  if (text === null) throw new NotUtf8Error(file);
  return { text, hash: hashOf(bytes) };
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const diskHashOf = async (path: string) => {
  const disk = await readBytes(path);
  return disk ? hashOf(disk) : null;
};

/** 게시 직전(마지막 해시 확인 뒤, 이름 바꾸기·링크 전) 경쟁을 결정적으로 만들기 위한 시험용 연결점. 제품 코드는 넘기지 않는다 */
export interface WriteHooks {
  beforePublish?: () => Promise<void>;
  /** 하드 링크 게시를 대신하는 결함 주입(링크를 지원하지 않는 파일 시스템 흉내). 제품 코드는 넘기지 않는다 */
  link?: (existing: string, next: string) => Promise<void>;
}

/** 링크 게시가 이 코드로 끝까지 실패하면 그 위치가 하드 링크를 지원하지 않거나 거부하는 것으로 본다 (EPERM은 권한 거부일 수도 있어 안내에 함께 적는다) */
const LINK_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'EXDEV', 'EPERM']);
/** 사용자에게 보이는 문구: 원고를 덮지 않았고, 입력은 화면에 남아 있으니 본문을 따로 보관하라고 알린다 (EEXIST가 아닌 링크 실패에만) */
const LINK_UNSUPPORTED_MESSAGE =
  '이 위치에서는 원고 파일을 안전하게 새로 만들 수 없어 저장하지 않았습니다. 하드 링크를 지원하지 않거나 권한이 없는 폴더일 수 있습니다. 입력은 화면에 남아 있으니 [본문 복사]로 따로 보관하세요';

/**
 * 임시 파일에 쓰고 fsync한 뒤 이름을 바꾼다(expectedHash가 null이면 이름 바꾸기 대신 하드 링크로 게시한다). 이름 바꾸기 직전마다 디스크가 아직 expectedHash인지 다시 본다:
 * 임시 파일을 준비하거나 재시도를 기다리는 동안 다른 프로그램이 바꾸거나 지우거나 만들었으면 쓰지 않고 conflict를 돌려준다.
 * 백신·OneDrive 등이 파일을 잠시 잡고 있으면 이름 바꾸기가 실패하므로 짧게 재시도한다
 */
async function atomicWrite(path: string, bytes: Uint8Array, expectedHash: string | null, hooks?: WriteHooks): Promise<WriteResult> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, 'wx');
    // close 오류가 write/sync의 최초 오류를 가리지 않게 한다. 앞선 오류가 없을 때의 close 오류는 그대로 전달한다
    let failure: { error: unknown } | null = null;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (e) {
      failure = { error: e };
    }
    try {
      await handle.close();
    } catch (e) {
      failure ??= { error: e };
    }
    if (failure) throw failure.error;
    for (let attempt = 0; ; attempt++) {
      const diskHash = await diskHashOf(path);
      if (diskHash !== expectedHash) {
        await rm(temp, { force: true });
        return { status: 'conflict', diskHash };
      }
      await hooks?.beforePublish?.();
      try {
        if (expectedHash === null) {
          // 파일이 없어야 하는 쓰기: 이름 바꾸기는 Windows에서 그 사이에 생긴 외부 파일을 덮으므로, 이미 있으면 실패하는 하드 링크로 게시한다.
          // 링크를 지원하지 않는 파일 시스템에서는 이름 바꾸기로 대신하지 않고 오류로 끝낸다 (원고를 덮을 수 있는 쪽으로 물러서지 않는다)
          await (hooks?.link ?? link)(temp, path);
          // 게시는 끝났다: 임시 이름 정리가 실패해도 저장 결과를 바꾸지 않는다 (남은 .tmp는 화 목록에 나오지 않는다)
          await rm(temp, { force: true }).catch(() => undefined);
        } else {
          await rename(temp, path);
        }
        return { status: 'saved', hash: hashOf(bytes) };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (expectedHash === null && code === 'EEXIST') {
          // 확인과 게시 사이에 외부 파일이 생겼다: 쓰지 않고 그 파일을 새 충돌 상대로 돌려준다. 그 사이 다시 지워졌다면 처음부터 다시 시도한다
          const current = await diskHashOf(path);
          if (current !== null) {
            await rm(temp, { force: true });
            return { status: 'conflict', diskHash: current };
          }
          if (attempt >= 5) throw e;
          continue;
        }
        if (attempt >= 5 || !RETRY_CODES.has(code)) {
          // rename으로 물러서지 않는다: 원고를 덮을 수 있는 쪽으로 가지 않고, 사용자가 읽을 수 있는 문구로 끝낸다 (원래 오류는 뒤에 붙인다)
          if (expectedHash === null && LINK_UNSUPPORTED_CODES.has(code)) throw new Error(`${LINK_UNSUPPORTED_MESSAGE} (${(e as Error).message})`);
          throw e;
        }
        await sleep(50 * 2 ** attempt);
      }
    }
  } catch (e) {
    // 정리는 best effort다: rm이 실패해도 최초 저장 오류 e를 가리지 않는다 (이때 실패한 임시 파일은 남을 수 있다)
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * expectedHash: 마지막으로 읽은(또는 저장한) 내용의 해시. 디스크가 그와 다르면 쓰지 않고 conflict를 돌려준다.
 * null이면 파일이 없을 때만 쓴다.
 * 같은 파일에 대한 쓰기는 호출하는 쪽이 한 번에 하나씩 보낸다.
 */
export async function writeChapter(root: string, file: string, text: string, expectedHash: string | null, hooks?: WriteHooks): Promise<WriteResult> {
  const path = chapterPath(root, file);
  const diskHash = await diskHashOf(path);
  if (diskHash !== expectedHash) return { status: 'conflict', diskHash };
  return atomicWrite(path, Buffer.from(text, 'utf8'), expectedHash, hooks);
}

/**
 * 충돌의 [내 것으로 덮어쓰기]. 그 자리의 파일은 같은 화의 수정이 아니라 이름·순서 바꾸기로 들어온 다른 화의 하나뿐인 사본일 수 있고
 * id로는 구별할 수 없다(id 없는 원고, 중복 id). 그래서 확인한 해시의 바이트를 새 파일에 먼저 남기고, 남기지 못하면 덮어쓰지 않는다.
 * 사본 이름은 `.md`로 끝나지 않아 화 목록에 나오지 않는다. 해시 확인과 이름 바꾸기 사이의 한계는 writeChapter와 같다.
 */
export async function overwriteChapter(root: string, file: string, text: string, expectedHash: string, hooks?: WriteHooks): Promise<WriteResult> {
  const bytes = await readBytes(chapterPath(root, file));
  if (!bytes || hashOf(bytes) !== expectedHash) return { status: 'conflict', diskHash: bytes ? hashOf(bytes) : null };
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '');
  const kept = `${file}.덮어쓰기-전-${stamp}-${randomUUID().slice(0, 8)}.bak`;
  const keptPath = join(root, CHAPTERS_DIR, kept);
  const discard = () => rm(keptPath, { force: true }).catch(() => undefined);
  try {
    const handle = await open(keptPath, 'wx');
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (e) {
      await handle.close().catch(() => undefined);
      await discard();
      throw e;
    }
    await handle.close();
  } catch (e) {
    throw new Error(`바꾸기 전 파일의 사본을 남기지 못해 덮어쓰지 않았습니다 (${(e as Error).message})`);
  }
  // 쓰지 않았으면(그사이 디스크가 바뀜, 저장 오류) 사본도 남기지 않는다
  let result: WriteResult;
  try {
    result = await writeChapter(root, file, text, expectedHash, hooks);
  } catch (e) {
    await discard();
    throw e;
  }
  if (result.status !== 'saved') {
    await discard();
    return result;
  }
  return { ...result, kept };
}

export async function createChapter(root: string): Promise<{ file: string } & ChapterContent> {
  await mkdir(join(root, CHAPTERS_DIR), { recursive: true });
  const file = nextChapterFile(await chapterFileNames(root));
  const number = Number(file.replace(/\.md$/, ''));
  const bytes = Buffer.from(newChapterText(randomUUID(), `${number}화`), 'utf8');
  // 'wx': 같은 이름이 이미 있으면 덮어쓰지 않고 실패한다
  const path = chapterPath(root, file);
  const handle = await open(path, 'wx'); // 실패하면 이 호출이 만든 파일이 없으므로 정리할 것도 없다 (이미 있던 파일은 건드리지 않는다)
  const mine = await handle.stat({ bigint: true }).catch(() => null); // 이번 open(wx)이 만든 파일의 신원
  let failure: { error: unknown } | null = null;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (e) {
    failure = { error: e };
  }
  try {
    await handle.close();
  } catch (e) {
    failure ??= { error: e };
  }
  if (failure) {
    // 쓰기·sync·close가 실패했으면 불완전한 .md가 목록에 새 화로 나타나지 않게 지운다. 관측한 신원(dev·ino)이 같을 때만 지우는 best effort다(stat과 rm 사이의 교체 경쟁까지 막지는 못하며, 신원 조회·정리가 실패하면 잔류할 수 있다). 정리 오류는 원래 오류를 가리지 않는다
    try {
      const now = await stat(path, { bigint: true });
      if (mine && now.dev === mine.dev && now.ino === mine.ino) await rm(path, { force: true });
    } catch {
      // 정리하지 못해도 원래 오류를 돌려준다
    }
    throw failure.error;
  }
  return { file, text: bytes.toString('utf8'), hash: hashOf(bytes) };
}

/**
 * 화의 frontmatter `id`를 새 UUID로 바꾼다 (중복 id 해결, 사용자가 고른 화만). 본문은 그대로다.
 * 읽은 뒤 쓰기 전에 다른 프로그램이 바꿨으면 쓰지 않고 실패한다.
 */
export async function reissueChapterId(root: string, file: string): Promise<{ id: string } & ChapterContent> {
  const { text, hash } = await readChapter(root, file);
  const id = randomUUID();
  const next = setFrontmatterField(text, 'id', id);
  const result = await writeChapter(root, file, next, hash);
  if (result.status === 'conflict') throw new Error(`다른 프로그램에서 바뀌는 중이라 id를 바꾸지 못했습니다: ${file}`);
  return { id, text: next, hash: result.hash };
}

/**
 * 화의 frontmatter `title` 한 줄을 바꾼다 (파일 이름·순서·본문은 그대로).
 * 읽은 뒤 쓰기 전에 다른 프로그램이 바꿨으면 쓰지 않고 실패한다.
 * knownHash는 편집기가 마지막으로 읽었거나 저장한 내용의 해시다. 디스크가 그와 다르면(감시 알림을 놓친 외부 수정·다른 화로의 교체) 쓰지 않는다.
 */
export async function retitleChapter(root: string, file: string, title: string, knownHash: string): Promise<{ title: string; baseHash: string } & ChapterContent> {
  const { text, hash } = await readChapter(root, file);
  if (hash !== knownHash) throw new Error('화면에 연 내용과 파일이 달라 바꾸지 않았습니다. 이 화의 탭을 닫았다가 다시 열어 내용을 확인한 뒤 바꾸세요');
  const next = setChapterTitle(text, title);
  const result = await writeChapter(root, file, next, hash);
  if (result.status === 'conflict') throw new Error('다른 프로그램에서 바뀌는 중이라 제목을 바꾸지 못했습니다');
  return { title: chapterInfo(next, file).title, baseHash: hash, text: next, hash: result.hash };
}
