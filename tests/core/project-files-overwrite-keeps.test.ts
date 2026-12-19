import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chapterFileNames, chapterHash, overwriteChapter } from '../../src/main/project-files.ts';

const OTHER = '\ufeff# Two\r\n\r\nBeta\r\n';

async function project() {
  const dir = await mkdtemp(join(tmpdir(), 'loreweave-overwrite-'));
  await mkdir(join(dir, 'chapters'));
  await writeFile(join(dir, 'chapters', '001.md'), OTHER);
  const files = () => readdir(join(dir, 'chapters'));
  return { dir, files, hash: (await chapterHash(dir, '001.md'))!, read: (f: string) => readFile(join(dir, 'chapters', f), 'utf8') };
}

test('덮어쓰기: 바꾸기 전 바이트를 화 목록에 없는 사본으로 남기고 쓴다', async () => {
  const p = await project();
  const result = await overwriteChapter(p.dir, '001.md', 'mine\n', p.hash);
  assert.equal(result.status, 'saved');
  const kept = result.status === 'saved' ? result.kept! : '';
  assert.deepEqual((await p.files()).sort(), ['001.md', kept].sort());
  assert.equal(await p.read(kept), OTHER);
  assert.equal(await p.read('001.md'), 'mine\n');
  assert.deepEqual(await chapterFileNames(p.dir), ['001.md']);
});

test('덮어쓰기: 확인한 해시와 다르거나 게시 직전에 바뀌면 쓰지 않고 사본도 남기지 않는다', async () => {
  const p = await project();
  assert.equal((await overwriteChapter(p.dir, '001.md', 'mine\n', 'stale')).status, 'conflict');
  assert.equal(await p.read('001.md'), OTHER);
  assert.deepEqual(await p.files(), ['001.md']);
  // 게시 시도 직전에 실패하면 원본이 남고 사본과 임시 파일이 없다
  await assert.rejects(overwriteChapter(p.dir, '001.md', 'mine\n', p.hash, { beforePublish: async () => { throw new Error('합성'); } }), /합성/);
  assert.equal(await p.read('001.md'), OTHER);
  assert.deepEqual(await p.files(), ['001.md']);
});

test('덮어쓰기: 사본을 만들 수 없으면 덮어쓰지 않는다', async () => {
  // 파일 이름 길이 한계(255)를 넘겨 사본 생성만 실패시킨다
  const p = await project();
  const long = `${'a'.repeat(230)}.md`;
  await writeFile(join(p.dir, 'chapters', long), OTHER);
  await assert.rejects(overwriteChapter(p.dir, long, 'mine\n', p.hash), /사본을 남기지 못해 덮어쓰지 않았습니다/);
  assert.equal(await p.read(long), OTHER);
  assert.deepEqual((await p.files()).sort(), ['001.md', long].sort());
});
