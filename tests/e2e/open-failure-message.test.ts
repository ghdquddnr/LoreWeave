// 폴더 열기가 실패하면 "열지 못했다"고 읽기 문구로 알린다 (저장 실패처럼 "파일에 쓸 수 없습니다"라고 하지 않는다).
// 저장하지 못한 글은 [계속]을 눌렀어도 열기가 실패하면 그대로 남고, 다음 전환에서 다시 묻는다. 실제 앱(Electron + Playwright), 합성 원고.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const editor = (page: Page) => page.locator('.ProseMirror');

async function project(name: string, body: string): Promise<string> {
  const dir = await tempDir(name);
  await mkdir(join(dir, 'chapters'));
  await writeFile(join(dir, 'chapters', '001.md'), `# ${name}\n\n${body}\n`);
  return dir;
}

test('읽기 권한 오류로 열기가 실패하면 읽기 문구로 알리고, 저장 못 한 글은 남아 다음 전환에서 다시 묻는다', { timeout: 90_000 }, async () => {
  const A = await project('open-A', 'alpha');
  const B = await project('open-B', 'beta');
  const { app, page } = await launch(await tempDir('open-userdata'));
  try {
    // B의 chapters 목록 읽기만 EACCES로 실패시킨다 (합성 주입: 권한·ACL은 바꾸지 않는다)
    await app.evaluate((_e, target) => {
      const fsp = process.getBuiltinModule('fs/promises');
      const readdir = fsp.readdir as (...a: unknown[]) => Promise<unknown>;
      fsp.readdir = (async (path: unknown, ...args: unknown[]) => {
        if (String(path) === target) throw Object.assign(new Error(`EACCES: permission denied, scandir '${target}'`), { code: 'EACCES' });
        return readdir(path, ...args);
      }) as typeof fsp.readdir;
    }, join(B, 'chapters'));
    const open = page.getByRole('button', { name: '열기', exact: true });
    const alert = page.getByText(/폴더를 열지 못했습니다: 파일을 읽을 수 없습니다/);

    // 첫 실행: 안내가 보이고, 다른 폴더를 고르면 열린다
    await stubFolderDialog(app, B);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await alert.waitFor({ timeout: 5000 });
    await stubFolderDialog(app, A);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await editor(page).getByText('alpha').waitFor({ timeout: 5000 });

    // 저장할 수 없는 입력(바깥 변경 충돌)을 두고 [계속] → 열기 실패
    await editor(page).getByText('alpha').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' unsaved');
    await writeFile(join(A, 'chapters', '001.md'), '# open-A\n\noutside\n');
    await page.getByRole('alert').getByText(/다른 프로그램에서 바뀌었습니다/).waitFor({ timeout: 5000 });
    let asked = 0;
    page.on('dialog', (d) => void (asked++, d.accept()));
    await stubFolderDialog(app, B);
    await open.click();
    await alert.waitFor({ timeout: 5000 });
    assert.equal(asked, 1);
    assert.ok((await editor(page).innerText()).includes('unsaved'));
    assert.equal(await readFile(join(A, 'chapters', '001.md'), 'utf8'), '# open-A\n\noutside\n');
    // 버린 것으로 치지 않았다: 다시 전환하면 또 묻는다
    await open.click();
    await page.waitForTimeout(500);
    assert.equal(asked, 2);
    assert.ok((await editor(page).innerText()).includes('unsaved'));
  } finally {
    await closeWindow(app);
  }
});

test('시작할 때 마지막 폴더를 열지 못하면 그렇게 알리고, 다른 폴더를 열 수 있다', { timeout: 90_000 }, async () => {
  const userData = await tempDir('reopen-userdata');
  const broken = await tempDir('reopen-broken');
  await writeFile(join(broken, 'chapters'), 'not a folder');
  await writeFile(join(userData, 'settings.json'), JSON.stringify({ lastProject: broken }));
  const { app, page } = await launch(userData);
  try {
    await page.getByText(/마지막에 연 폴더를 열지 못했습니다: /).waitFor({ timeout: 5000 });
    await stubFolderDialog(app, await project('reopen-ok', 'gamma'));
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await editor(page).getByText('gamma').waitFor({ timeout: 5000 });
  } finally {
    await closeWindow(app);
  }
});
