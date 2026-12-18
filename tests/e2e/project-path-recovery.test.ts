// 원고가 사라졌다고 오해하기 쉬운 두 경우의 안내: 마지막에 연 폴더가 옮겨졌을 때, 원고가 `chapters/` 바로 밖에 있는 폴더(`chapters` 자체 등)를 골랐을 때.
// 새 빈 폴더는 예전 안내 그대로다. 실제 앱(Electron + Playwright), 합성 원고.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const EMPTY = '아직 화가 없습니다. 왼쪽 위의 [+ 새 화]로 첫 화를 만드세요.';
const BYTES = '# 첫 화\n\nalpha\n';

async function project(name: string): Promise<string> {
  const dir = await tempDir(name);
  await mkdir(join(dir, 'chapters'));
  await writeFile(join(dir, 'chapters', '001.md'), BYTES);
  return dir;
}

test('마지막 폴더가 옮겨졌으면 시작 화면에서 알리고, 설정은 그대로이며, 새 위치를 열 수 있다', { timeout: 90_000 }, async () => {
  const userData = await tempDir('moved-userdata');
  // 오류 코드처럼 보이는 이름(E로 시작하는 대문자 단어)이어도 복구 안내가 그대로여야 한다
  const before = join(await tempDir('moved'), 'EDEN 원고');
  await mkdir(join(before, 'chapters'), { recursive: true });
  await writeFile(join(before, 'chapters', '001.md'), BYTES);
  const after = `${before}-after`;
  await rename(before, after);
  const settings = JSON.stringify({ lastProject: before });
  await writeFile(join(userData, 'settings.json'), settings);
  const { app, page } = await launch(userData);
  try {
    const note = page.getByText(new RegExp(`마지막에 연 폴더를 열지 못했습니다: '${basename(before)}' 폴더가 그 자리에 없습니다\\. 옮겼거나 이름을 바꿨다면 \\[원고 폴더 열기\\]로 새 위치를 고르세요`));
    await note.waitFor({ timeout: 5000 });
    // 다시 연결한 드라이브는 다음 실행에 열려야 한다: 마지막 폴더를 지우지 않는다
    assert.equal(await readFile(join(userData, 'settings.json'), 'utf8'), settings);
    await stubFolderDialog(app, after);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').getByText('alpha').waitFor({ timeout: 5000 });
  } finally {
    await closeWindow(app);
  }
});

test('chapters 폴더 자체를 고르면 상위 폴더를 열라고 알리고 파일은 그대로이며, 새 빈 폴더에는 예전 안내만 보인다', { timeout: 90_000 }, async () => {
  const A = await project('picked');
  const fresh = await tempDir('fresh');
  const { app, page } = await launch(await tempDir('picked-userdata'));
  try {
    await stubFolderDialog(app, join(A, 'chapters'));
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.getByText(/바로 안에 \.md 파일이 1개 있습니다.*상위 폴더를 여세요/).waitFor({ timeout: 5000 });
    assert.equal(await readFile(join(A, 'chapters', '001.md'), 'utf8'), BYTES);
    assert.ok(!(await readdir(join(A, 'chapters'))).includes('chapters'));
    const open = page.getByRole('button', { name: '열기', exact: true });
    await stubFolderDialog(app, fresh);
    await open.click();
    // 빈 안내는 이전 화면에도 있다: 새 폴더 이름이 보인 뒤에 본다
    await page.locator('.sidebar header strong').getByText(basename(fresh), { exact: true }).waitFor({ timeout: 5000 });
    await page.getByText(EMPTY, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.getByText(/바로 안에 \.md 파일이/).count(), 0);
    // 상위 폴더를 열면 원고가 보인다
    await stubFolderDialog(app, A);
    await open.click();
    await page.locator('.ProseMirror').getByText('alpha').waitFor({ timeout: 5000 });
  } finally {
    await closeWindow(app);
  }
});
