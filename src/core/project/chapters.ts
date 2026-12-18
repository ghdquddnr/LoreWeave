// 프로젝트 안의 화(챕터) 파일 규칙 (M1-PLAN 4절, DECISIONS "M1 범위").
// 화 순서는 파일 이름 앞의 번호다. frontmatter는 원문을 보존하고 최상위 `key: value`만 읽는다.

import { joinEnvelope, splitEnvelope } from '../manuscript/envelope.ts';

export const CHAPTERS_DIR = 'chapters';

const CHAPTER_FILE = /^[^\\/:*?"<>|]+\.md$/;
const LEADING_NUMBER = /^(\d+)/;

/** 화 파일로 다룰 수 있는 이름인가 (경로 구분자나 Windows 금지 문자가 없는 `.md`) */
export function isChapterFileName(name: string): boolean {
  return CHAPTER_FILE.test(name) && name !== '.md';
}

export function chapterNumber(file: string): number | null {
  const m = LEADING_NUMBER.exec(file);
  return m ? Number(m[1]) : null;
}

/** 번호가 있는 파일은 번호 순 (`9.md` < `010.md`), 번호가 없는 파일은 그 뒤에 이름 순 */
export function sortChapterFiles(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const na = chapterNumber(a);
    const nb = chapterNumber(b);
    if (na !== null && nb !== null && na !== nb) return na - nb;
    if (na === null && nb !== null) return 1;
    if (na !== null && nb === null) return -1;
    return a.localeCompare(b, 'ko');
  });
}

/** 가장 큰 번호 + 1, 3자리 0 채움 (1000화부터는 4자리) */
export function nextChapterFile(files: string[]): string {
  const max = Math.max(0, ...files.map((f) => chapterNumber(f) ?? 0));
  return `${String(max + 1).padStart(3, '0')}.md`;
}

/** frontmatter의 최상위 `key: value`만 읽는다. 따옴표로 감싼 값은 따옴표를 뗀다. */
export function readFrontmatterFields(frontmatter: string | null): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of (frontmatter ?? '').split('\n')) {
    const m = /^([^\s#:-][^\s:]*):\s*(.*)$/.exec(line);
    if (!m || m[2] === '') continue;
    const quoted = /^(['"])(.*)\1$/.exec(m[2]!);
    // 작은따옴표 안의 ''를 한 글자로 읽는 것은 title뿐이다: id 등은 기존 원고의 값(중복 판정·색인·AI 연결)이 달라지지 않게 따옴표만 뗀다
    const value = quoted ? quoted[2]! : m[2]!;
    fields[m[1]!] = m[1] === 'title' && quoted?.[1] === "'" ? value.replaceAll("''", "'") : value;
  }
  return fields;
}

export interface ChapterInfo {
  title: string;
  id: string | null;
}

/** 표시 이름: frontmatter `title` → 본문의 첫 `# ` 제목 → 파일 이름 */
export function chapterInfo(raw: string, file: string): ChapterInfo {
  const { envelope, body } = splitEnvelope(raw);
  const fields = readFrontmatterFields(envelope.frontmatter);
  const heading = /^#{1,6} (.+)$/m.exec(body)?.[1]?.trim();
  return { title: fields['title'] || heading || file.replace(/\.md$/, ''), id: fields['id'] || null };
}

/**
 * frontmatter의 최상위 필드 하나를 바꾼 파일 내용 (중복 id 재발급용). 본문과 BOM·줄바꿈 방식은 그대로다.
 * 필드가 없으면 닫는 `---` 앞에 넣고, frontmatter가 없으면 맨 앞에 만든다.
 */
export function setFrontmatterField(raw: string, key: string, value: string): string {
  const { envelope, body } = splitEnvelope(raw);
  const line = `${key}: ${value}`;
  let frontmatter: string;
  if (envelope.frontmatter === null) {
    frontmatter = `---\n${line}\n---\n`;
  } else {
    const lines = envelope.frontmatter.split('\n');
    const at = lines.findIndex((l, i) => i > 0 && l.startsWith(`${key}:`));
    if (at !== -1) lines[at] = line;
    else lines.splice(lines.lastIndexOf('---'), 0, line);
    frontmatter = lines.join('\n');
  }
  return joinEnvelope({ ...envelope, frontmatter }, body);
}

/** 그대로 쓰면 YAML에서 뜻이 달라지는 값: 표시 글자로 시작, `: `·` #` 포함, `:`로 끝남 */
const NEEDS_QUOTES = /^[-?:,[\]{}#&*!|>'"%@`]|:(\s|$)|\s#/;
/** 따옴표 없이 쓰면 YAML이 문자열이 아닌 값(null·불리언·숫자·날짜 등)으로 읽는다 */
const NOT_A_STRING = /^(~|=|<<|null|true|false|yes|no|on|off|y|n)$|^[-+]?(0x[\da-f_]+|0o?[0-7_]+|0b[01_]+|\d[\d_]*(:[0-5]?\d)+(\.\d*)?|(\d[\d_]*(\.[\d_]*)?|\.\d+)(e[-+]?\d+)?|\.(inf|nan))$|^\d{4}-\d\d?-\d\d?([t\s].*)?$/i;

/** 읽을 수 있는 머리말은 아니지만 `---`로 감싼 `키: 값` 꼴의 첫머리 (예: `title : a`). 위에 머리말을 덧붙이면 title이 둘이 될 수 있다 */
function looksLikeHeader(body: string): boolean {
  const lines = body.split('\n').map((l) => l.trimEnd());
  if (lines[0] !== '---') return false;
  const close = lines.findIndex((l, i) => i > 0 && (l === '---' || l === '...'));
  return close !== -1 && lines.slice(1, close).some((l) => l.includes(':'));
}

/** frontmatter의 title 줄을 한 줄만 바꿔도 안전한가. 없으면(새로 넣으면 되면) 안전하다 */
function canReplaceTitle(lines: string[]): boolean {
  const titles: number[] = [];
  for (const [i, line] of lines.entries()) {
    const key = /^([^\s#:-][^\s:]*):/.exec(line)?.[1];
    if (key === undefined) continue;
    // 흐름 표기·태그·앵커·복합 키와 이스케이프를 쓴 따옴표 키는 어떤 키인지 알 수 없다
    if (/^[{[?!&*]/.test(key) || (/^['"]/.test(key) && key.includes('\\'))) return false;
    if (key.replace(/^(['"])(.*)\1$/, '$2') === 'title') titles.push(i);
  }
  if (titles.length === 0) return true;
  const at = titles[0]!;
  if (titles.length > 1 || !lines[at]!.startsWith('title:')) return false;
  const value = lines[at]!.slice('title:'.length).trim();
  // 따옴표 값은 그 줄에서 닫혀야 하고, 따옴표 없는 값은 앵커·블록·흐름 표기나 주석을 담지 않아야 한다
  if (/^['"]/.test(value) ? !/^('([^']|'')*'|"([^"\\]|\\.)*")$/.test(value) : /^[&*!|>[\]{}#%@`,]|\s#/.test(value)) return false;
  // 다음의 내용 줄(빈 줄·주석 제외)이 들여쓴 값·목록이면 title은 여러 줄 값이다
  return !/^(\s|-\s)/.test(lines.slice(at + 1).find((l) => l.trim() !== '' && !l.startsWith('#')) ?? '');
}

/**
 * 화 제목(frontmatter `title`) 한 줄만 바꾼 파일 내용. BOM·줄바꿈·본문·다른 필드는 그대로다.
 * 한 줄만 바꿔서는 안전하지 않은 파일(섞인 줄바꿈, 여러 줄 값, title 줄이 둘 등)은 고치지 않고 이유를 알린다.
 */
export function setChapterTitle(raw: string, input: string): string {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(input)) throw new Error('화 제목에는 줄바꿈이나 탭 같은 제어 문자를 넣을 수 없습니다');
  const title = input.trim();
  if (!title) throw new Error('화 제목을 입력하세요');
  const { envelope, body } = splitEnvelope(raw);
  if (envelope.lineEnding === 'mixed') throw new Error('이 파일은 줄바꿈 방식이 섞여 있어 제목만 바꿀 수 없습니다. 외부 편집기에서 줄바꿈을 하나로 맞춘 뒤 다시 시도하세요');
  const unsafe = () => new Error('이 파일의 머리말 형식 때문에 제목을 안전하게 바꿀 수 없습니다. 외부 편집기에서 title 줄을 확인하세요');
  if (envelope.frontmatter === null ? looksLikeHeader(body) : !canReplaceTitle(envelope.frontmatter.split('\n'))) throw unsafe();
  const quote = NEEDS_QUOTES.test(title) || NOT_A_STRING.test(title);
  const next = setFrontmatterField(raw, 'title', quote ? `'${title.replaceAll("'", "''")}'` : title);
  // 읽었을 때 입력한 제목이 나오지 않으면 쓰지 않는다 (마지막 확인)
  if (readFrontmatterFields(splitEnvelope(next).envelope.frontmatter)['title'] !== title) throw unsafe();
  return next;
}

/** 새 화 파일 내용: 최소 frontmatter + 빈 본문 (저장하면 마지막 개행이 붙는다) */
export function newChapterText(id: string, title: string): string {
  return `---\nid: ${id}\ntitle: ${title}\n---\n\n`;
}

/** 같은 id를 쓰는 파일 묶음 (파일 복사·이름이 바뀐 파일의 복구 등으로 생긴 중복). 경고만 하고 파일은 바꾸지 않는다 */
export function findDuplicateIds(chapters: { file: string; id: string | null }[]): string[][] {
  const byId = new Map<string, string[]>();
  for (const { file, id } of chapters) if (id) byId.set(id, [...(byId.get(id) ?? []), file]);
  return [...byId.values()].filter((files) => files.length > 1);
}
