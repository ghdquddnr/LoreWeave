import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chapterInfo, readFrontmatterFields, setChapterTitle } from '../../src/core/project/chapters.ts';
import { chapterHash, retitleChapter } from '../../src/main/project-files.ts';

const BOM = '\uFEFF';
const doc = (eol: string, title: string, bom = BOM) => `${bom}---${eol}id: one${eol}# 메모${eol}title: ${title}${eol}pov: 하나${eol}---${eol}본문 **그대로**${eol}${eol}끝${eol}`;

test('화 제목: title 줄 하나만 바뀌고 BOM·줄바꿈·다른 메타데이터·본문은 바이트 그대로다', () => {
  for (const eol of ['\n', '\r\n'])
    for (const bom of ['', BOM]) assert.equal(setChapterTitle(doc(eol, '옛 제목', bom), '새 제목'), doc(eol, '새 제목', bom));
  // 마지막 개행이 없는 파일
  assert.equal(setChapterTitle('---\ntitle: a\n---\n본문', 'b'), '---\ntitle: b\n---\n본문');
  // title이 없으면 닫는 줄 앞에, frontmatter가 없으면 맨 앞에 만든다
  assert.equal(setChapterTitle('---\r\nid: one\r\n---\r\n본문\r\n', '셋'), '---\r\nid: one\r\ntitle: 셋\r\n---\r\n본문\r\n');
  assert.equal(setChapterTitle(`${BOM}# 소제목\r\n본문\r\n`, '셋'), `${BOM}---\r\ntitle: 셋\r\n---\r\n# 소제목\r\n본문\r\n`);
});

test('화 제목: YAML에서 뜻이 달라지는 글자는 따옴표로 감싸고, 읽으면 입력한 제목이 그대로 나온다', () => {
  const cases: [string, string][] = [
    ['1화: 시작', "'1화: 시작'"],
    ['[1화] 문', "'[1화] 문'"],
    ['문 #2', "'문 #2'"],
    ['"안녕"', `'"안녕"'`],
    ["'그날'", "'''그날'''"],
    ['- 끝', "'- 끝'"],
    ['끝:', "'끝:'"],
    ['그의 말 "가자" 😀', '그의 말 "가자" 😀'],
    ["D-7, it's", "D-7, it's"],
  ];
  for (const [title, written] of cases) {
    const next = setChapterTitle(doc('\n', '옛'), title);
    assert.equal(next, doc('\n', written), title);
    assert.equal(chapterInfo(next, '001.md').title, title);
  }
  assert.equal(setChapterTitle(doc('\n', '옛'), '  앞뒤 공백  '), doc('\n', '앞뒤 공백'));
});

test('화 제목: 안전하게 한 줄만 바꿀 수 없으면 바꾸지 않고 이유를 알린다', () => {
  const ok = '---\ntitle: a\n---\n본문\n';
  for (const bad of ['', '   ', '두\n줄', '탭\t', '끝\u2028']) assert.throws(() => setChapterTitle(ok, bad), /제목/);
  assert.throws(() => setChapterTitle('---\r\ntitle: a\n---\r\n본문\r\n', 'b'), /줄바꿈/);
  assert.throws(() => setChapterTitle('---\ntitle: a\ntitle: c\n---\n본문\n', 'b'), /머리말/);
  assert.throws(() => setChapterTitle('---\ntitle: |\n  여러 줄\n---\n본문\n', 'b'), /머리말/);
  assert.throws(() => setChapterTitle('---\ntitle:\n\n  - a\n---\n본문\n', 'b'), /머리말/);
});

async function project(text: string) {
  const dir = await mkdtemp(join(tmpdir(), 'loreweave-title-'));
  await mkdir(join(dir, 'chapters'));
  await writeFile(join(dir, 'chapters', '001.md'), text);
  return dir;
}

test('화 제목 저장: 파일 이름은 그대로고 title 줄만 디스크에 쓴다', async () => {
  const dir = await project(doc('\r\n', '옛'));
  const path = join(dir, 'chapters', '001.md');
  assert.equal((await retitleChapter(dir, '001.md', '새', (await chapterHash(dir, '001.md'))!)).title, '새');
  assert.equal(await readFile(path, 'utf8'), doc('\r\n', '새'));
  assert.deepEqual(await readdir(join(dir, 'chapters')), ['001.md']);
});

test('화 제목 저장: 편집기가 아는 해시와 디스크가 다르면 id가 없거나 같아도 바이트를 바꾸지 않는다', async () => {
  for (const [known, now] of [
    ['# One\n\nAlpha\n', '# Two\n\nBeta\n'],
    [doc('\r\n', '옛'), doc('\r\n', '다른 화')],
  ] as const) {
    const dir = await project(known);
    const path = join(dir, 'chapters', '001.md');
    const hash = (await chapterHash(dir, '001.md'))!;
    await writeFile(path, now);
    await assert.rejects(retitleChapter(dir, '001.md', '새', hash), /화면에 연 내용과 파일이 달라/);
    assert.equal(await readFile(path, 'utf8'), now);
    assert.deepEqual(await readdir(join(dir, 'chapters')), ['001.md']);
  }
});

test('화 제목: title 키가 둘이거나 알아볼 수 없는 표기면 값이 같거나 비어 있어도 바꾸지 않는다', () => {
  const refused = [
    // 첫 줄만 바꾸면 읽은 값이 입력과 같아지는 중복
    '---\ntitle: old\ntitle: new\n---\nbody\n',
    '---\ntitle: new\ntitle: new\n---\nbody\n',
    '---\ntitle:\ntitle: new\n---\nbody\n',
    '---\ntitle: new\ntitle:\n---\nbody\n',
    // 따옴표 키·콜론 앞 공백 등: 새 title 줄이나 새 머리말을 덧붙이지 않는다
    '---\n"title": old\n---\nbody\n',
    "---\n'title': old\nid: a\n---\nbody\n",
    '---\ntitle: a\n"title": b\n---\nbody\n',
    '---\n"ti\\x74le": old\n---\nbody\n',
    '---\ntitle : old\nid: a\n---\nbody\n',
    '---\nid: a\ntitle : old\n---\nbody\n',
    '---\ntitle:old\nid: a\n---\nbody\n',
    '---\n{title: old}\nid: a\n---\nbody\n',
    '---\n? title\n: old\nid: a\n---\nbody\n',
    '---\n!!str title: old\nid: a\n---\nbody\n',
    '--- \ntitle: old\n---\nbody\n',
    // 한 줄만 바꾸면 뜻이 달라지거나 잃는 값
    '---\ntitle: &t old\nalias: *t\n---\nbody\n',
    '---\ntitle: old # 메모\n---\nbody\n',
    "---\ntitle: 'old' # 메모\n---\nbody\n",
    '---\ntitle: "old\n---\nbody\n',
    '---\ntitle: [a, b]\n---\nbody\n',
    '---\ntitle:\n# 메모\n  - a\n---\nbody\n',
  ];
  for (const raw of refused) assert.throws(() => setChapterTitle(raw, 'new'), /머리말/, JSON.stringify(raw));
  // 들여쓴(다른 키 아래의) title은 다른 값이다
  assert.equal(setChapterTitle('---\nmeta:\n  title: 안\ntitle: a\n---\n본문\n', 'b'), '---\nmeta:\n  title: 안\ntitle: b\n---\n본문\n');
  // 머리말이 아닌 `---`(장면 구분선) 본문은 그대로 두고 앞에 머리말을 만든다
  assert.equal(setChapterTitle('---\n장면\n---\n본문\n', 'b'), '---\ntitle: b\n---\n---\n장면\n---\n본문\n');
});

test('화 제목: YAML이 null·불리언·숫자·날짜로 읽을 값은 따옴표로 감싸 문자열로 남긴다', () => {
  const raw = '---\ntitle: a\n---\n본문\n';
  for (const title of ['null', 'Null', '~', 'true', 'FALSE', 'yes', 'No', 'on', 'off', 'y', '12', '-3', '+1.5', '.5', '1e3', '0x1F', '0o17', '1_000', '1:30', '.inf', '-.Inf', '.NaN', '2026-12-19', '2026-12-19 10:00', '=', '<<']) {
    const next = setChapterTitle(raw, title);
    assert.equal(next, `---\ntitle: '${title}'\n---\n본문\n`, title);
    assert.equal(chapterInfo(next, '001.md').title, title);
  }
  for (const title of ['1화', '100일째', 'null의 밤', 'yes맨', '1.2.3']) assert.equal(setChapterTitle(raw, title), `---\ntitle: ${title}\n---\n본문\n`, title);
});

test('화 제목: 이미 따옴표로 감싼 제목도 다시 바꾼다', () => {
  const raw = (value: string) => `---\ntitle: ${value}\n---\n본문\n`;
  assert.equal(setChapterTitle(setChapterTitle(raw('a'), '1화: 문'), '끝'), raw('끝'));
  for (const value of ["'''그날'''", '"a \\"b\\""', "'null'", "'문 #2'"]) assert.equal(setChapterTitle(raw(value), '끝'), raw('끝'), value);
});

test("frontmatter 읽기: 작은따옴표의 ''는 title에서만 한 글자로 읽고, id 등 다른 필드는 기존 해석을 유지한다", () => {
  const raw = "---\nid: 'a''b'\ntitle: 'c''d'\npov: 'e''f'\n---\n본문\n";
  assert.deepEqual(readFrontmatterFields("---\nid: 'a''b'\ntitle: 'c''d'\npov: 'e''f'\n---\n"), { id: "a''b", title: "c'd", pov: "e''f" });
  assert.deepEqual(chapterInfo(raw, '001.md'), { id: "a''b", title: "c'd" });
  // 제목을 바꿔도 id의 해석과 원문은 그대로다
  const next = setChapterTitle(raw, "'그날'");
  assert.equal(next, "---\nid: 'a''b'\ntitle: '''그날'''\npov: 'e''f'\n---\n본문\n");
  assert.deepEqual(chapterInfo(next, '001.md'), { id: "a''b", title: "'그날'" });
});
