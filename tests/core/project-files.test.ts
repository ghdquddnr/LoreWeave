// main의 파일 입출력. Electron 없이 임시 폴더에서 실제 파일로 확인한다.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createChapter, listChapters, NotUtf8Error, readChapter, writeChapter } from '../../src/main/project-files.ts';

let root: string;
const chapter = (file: string) => join(root, 'chapters', file);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'loreweave-'));
  await mkdir(join(root, 'chapters'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('목록: 번호 순, 표시 이름, UTF-8이 아닌 파일 표시, 중복 id', async () => {
  await writeFile(chapter('010.md'), '# 10화\n');
  await writeFile(chapter('002.md'), '---\nid: same\ntitle: 둘\n---\n');
  await writeFile(chapter('003.md'), '---\nid: same\n---\n');
  await writeFile(chapter('001.md'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x0a])); // CP949 "한글"
  await writeFile(chapter('메모.txt'), '무시');
  const { chapters, duplicateIds } = await listChapters(root);
  assert.deepEqual(
    chapters.map((c) => [c.file, c.title, c.unreadable]),
    [
      ['001.md', '001', true],
      ['002.md', '둘', false],
      ['003.md', '003', false],
      ['010.md', '10화', false],
    ],
  );
  assert.deepEqual(duplicateIds, [['002.md', '003.md']]);
});

test('chapters 폴더가 없으면 빈 목록', async () => {
  await rm(join(root, 'chapters'), { recursive: true });
  assert.deepEqual(await listChapters(root), { chapters: [], duplicateIds: [] });
});

test('읽기: BOM과 CRLF를 그대로 돌려준다', async () => {
  await writeFile(chapter('001.md'), '\uFEFF본문\r\n');
  const { text } = await readChapter(root, '001.md');
  assert.equal(text, '\uFEFF본문\r\n');
});

test('읽기: UTF-8이 아닌 파일은 거부한다', async () => {
  await writeFile(chapter('001.md'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]));
  await assert.rejects(readChapter(root, '001.md'), NotUtf8Error);
});

test('읽기·쓰기: chapters 밖의 경로는 거부한다', async () => {
  await assert.rejects(readChapter(root, '../secret.md'), /잘못된 화 파일 이름/);
  await assert.rejects(writeChapter(root, '..\\x.md', '', 'h'), /잘못된 화 파일 이름/);
});

test('쓰기: 해시가 맞으면 저장하고 임시 파일을 남기지 않는다', async () => {
  await writeFile(chapter('001.md'), '처음\n');
  const { hash } = await readChapter(root, '001.md');
  const result = await writeChapter(root, '001.md', '\uFEFF고침\r\n', hash);
  assert.equal(result.status, 'saved');
  assert.deepEqual(await readFile(chapter('001.md')), Buffer.from('\uFEFF고침\r\n', 'utf8'));
  assert.deepEqual(await readdir(join(root, 'chapters')), ['001.md']);
  // 저장 후 받은 해시로 이어서 저장할 수 있다
  assert.equal((await writeChapter(root, '001.md', '또 고침\n', result.status === 'saved' ? result.hash : '')).status, 'saved');
});

test('쓰기: 다른 프로그램이 바꾼 파일은 덮어쓰지 않는다', async () => {
  await writeFile(chapter('001.md'), '처음\n');
  const { hash } = await readChapter(root, '001.md');
  await writeFile(chapter('001.md'), '다른 편집기에서 고침\n');
  const result = await writeChapter(root, '001.md', '내 수정\n', hash);
  assert.equal(result.status, 'conflict');
  assert.equal(await readFile(chapter('001.md'), 'utf8'), '다른 편집기에서 고침\n');
});

test('쓰기: 파일이 사라졌으면 conflict (diskHash null)', async () => {
  await writeFile(chapter('001.md'), '처음\n');
  const { hash } = await readChapter(root, '001.md');
  await rm(chapter('001.md'));
  assert.deepEqual(await writeChapter(root, '001.md', '내 수정\n', hash), { status: 'conflict', diskHash: null });
});

test('새 화: 다음 번호, id와 제목, 바로 읽은 해시와 같음', async () => {
  await writeFile(chapter('001.md'), '# 1화\n');
  const created = await createChapter(root);
  assert.equal(created.file, '002.md');
  assert.match(created.text, /^---\nid: [0-9a-f-]{36}\ntitle: 2화\n---\n\n$/);
  assert.deepEqual(await readChapter(root, '002.md'), { text: created.text, hash: created.hash });
});

test('새 화: chapters 폴더가 없으면 만든다', async () => {
  await rm(join(root, 'chapters'), { recursive: true });
  assert.equal((await createChapter(root)).file, '001.md');
});

test('쓰기(파일이 없어야 함, null): 파일이 없으면 만들고 임시 파일을 남기지 않는다', async () => {
  const result = await writeChapter(root, '001.md', '복구 본문\n', null);
  assert.equal(result.status, 'saved');
  assert.equal(await readFile(chapter('001.md'), 'utf8'), '복구 본문\n');
  assert.deepEqual(await readdir(join(root, 'chapters')), ['001.md']);
});

test('쓰기(null): 이미 파일이 있으면 쓰지 않고 그 파일의 해시로 conflict를 돌려준다', async () => {
  await writeFile(chapter('001.md'), '외부가 먼저 만듦\n');
  const external = (await readChapter(root, '001.md')).hash;
  assert.deepEqual(await writeChapter(root, '001.md', '내 복구\n', null), { status: 'conflict', diskHash: external });
  assert.equal(await readFile(chapter('001.md'), 'utf8'), '외부가 먼저 만듦\n');
  assert.deepEqual(await readdir(join(root, 'chapters')), ['001.md']);
});

test('쓰기(null) 경쟁: 마지막 확인 뒤 게시 직전에 외부 파일이 생겨도 덮지 않고 conflict, 이웃 불변, 임시 파일 정리', async () => {
  await writeFile(chapter('002.md'), '이웃\n');
  const external = '외부가 확인 뒤에 만듦\n';
  let hookCalls = 0;
  const result = await writeChapter(root, '001.md', '내 복구\n', null, {
    beforePublish: async () => {
      hookCalls++;
      await writeFile(chapter('001.md'), external);
    },
  });
  assert.equal(hookCalls, 1);
  assert.equal(await readFile(chapter('001.md'), 'utf8'), external, '외부 파일이 그대로다');
  assert.equal(result.status, 'conflict');
  assert.equal((result as { diskHash: string }).diskHash, (await readChapter(root, '001.md')).hash);
  assert.equal(await readFile(chapter('002.md'), 'utf8'), '이웃\n');
  assert.deepEqual((await readdir(join(root, 'chapters'))).sort(), ['001.md', '002.md']);
});

test('쓰기(해시 기반 일반 저장)는 그대로: 기대 해시가 맞으면 이름 바꾸기로 교체한다', async () => {
  await writeFile(chapter('001.md'), '처음\n');
  const { hash } = await readChapter(root, '001.md');
  assert.equal((await writeChapter(root, '001.md', '수정\n', hash)).status, 'saved');
  assert.equal(await readFile(chapter('001.md'), 'utf8'), '수정\n');
  assert.deepEqual(await readdir(join(root, 'chapters')), ['001.md']);
});

const linkFailure = (code: string) => async () => {
  throw Object.assign(new Error(`${code}: link failed (synthetic)`), { code });
};

for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EXDEV']) {
  test(`쓰기(null) 링크 미지원 (${code}, 결함 주입): 원고를 만들지 않고 사용자가 읽을 수 있는 오류로 끝나며 임시 파일을 남기지 않는다`, async () => {
    await writeFile(chapter('002.md'), '이웃\n');
    let attempts = 0;
    await assert.rejects(
      writeChapter(root, '001.md', '복구 본문\n', null, {
        link: async () => {
          attempts++;
          return linkFailure(code)();
        },
      }),
      (e: Error) => /안전하게 새로 만들 수 없어 저장하지 않았습니다/.test(e.message) && e.message.includes('[본문 복사]') && e.message.includes(code),
    );
    assert.equal(attempts, 1, '재시도하지 않는 코드는 한 번만 시도한다 (이름 바꾸기로 물러서지도 않는다)');
    assert.deepEqual((await readdir(join(root, 'chapters'))).sort(), ['002.md'], '화 파일도 임시 파일도 없다');
    assert.equal(await readFile(chapter('002.md'), 'utf8'), '이웃\n');
  });
}

test('쓰기(null) 링크 거부 (EPERM, 결함 주입): 재시도 한도 뒤에도 원고를 만들지 않고 같은 안내로 끝난다', async () => {
  let attempts = 0;
  await assert.rejects(
    writeChapter(root, '001.md', '복구 본문\n', null, { link: async () => (attempts++, linkFailure('EPERM')()) }),
    (e: Error) => /안전하게 새로 만들 수 없어 저장하지 않았습니다/.test(e.message),
  );
  assert.equal(attempts, 6, '재시도 코드는 한도(6번)까지 시도한 뒤 끝난다');
  assert.deepEqual(await readdir(join(root, 'chapters')), []);
});

test('쓰기(null) 링크 실패가 디스크 가득 참(ENOSPC)이면 미지원 안내로 바꾸지 않고 원래 오류를 그대로 던진다', async () => {
  await assert.rejects(writeChapter(root, '001.md', 'x\n', null, { link: linkFailure('ENOSPC') }), (e: Error) => /ENOSPC/.test(e.message) && !/하드 링크/.test(e.message));
  assert.deepEqual(await readdir(join(root, 'chapters')), []);
});
