// 충돌의 [내 것으로 덮어쓰기]·[디스크 내용 불러오기] 확인(main의 native 확인창): 기본 버튼과 Esc는 머무르기이고, 확인하는 사이 화면의 글이나
// 디스크가 바뀌면 승인해도 아무것도 하지 않는다. 합성 원고(BOM + CRLF + frontmatter)·격리 userData. dialog.showMessageBox는 테스트가 답할 때까지
// 붙잡는 대역이다 (실제 OS 확인창은 창의 입력을 막는다: 확인 중 편집은 그 막음이 없을 때의 방어를 본다). 실제 창에서 Enter를 누른 확인이 아니다. 유료·외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchIsolated } from './isolated-launch.ts';
import { closeWindow, stubFolderDialog, tempDir } from './launch.ts';

const doc = (body: string) => `﻿---\r\nid: a\r\ntitle: AAA\r\n---\r\n${body}\r\n`;

interface Asked {
  buttons: string[];
  defaultId: number;
  cancelId: number;
}
interface Stub {
  realConfirmDiscard: never;
  asked: Asked[];
  answers: ((response: number) => void)[];
}

test('충돌 해결 확인: 기본값은 머무르기, 확인 중 글·디스크가 바뀌면 승인은 무효, 그대로일 때의 명시 선택만 적용된다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('confirm-safety');
  await mkdir(join(dir, 'chapters'));
  const path = join(dir, 'chapters', '001.md');
  await writeFile(path, doc('Alpha text'));
  const { app, page } = await launchIsolated('confirm-safety-ud');
  try {
    await app.evaluate(({ ipcMain, dialog }) => {
      const g = globalThis as unknown as Stub;
      (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set('app:confirm-discard', g.realConfirmDiscard);
      g.asked = [];
      g.answers = [];
      dialog.showMessageBox = ((_win: unknown, options: Asked) => {
        g.asked.push(options);
        return new Promise((resolve) => g.answers.push((response) => resolve({ response, checkboxChecked: false })));
      }) as unknown as typeof dialog.showMessageBox;
    });
    const asked = () => app.evaluate(() => (globalThis as unknown as Stub).asked);
    const answer = (n: number, response: number) => app.evaluate((_e, a) => (globalThis as unknown as Stub).answers[a.n]!(a.response), { n, response });
    const opened = async (count: number) => {
      for (let i = 0; (await asked()).length < count && i < 100; i++) await page.waitForTimeout(50);
      assert.equal((await asked()).length, count, '확인창은 한 번만');
    };
    const frames = () => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'AAA' }).click();
    const editor = page.locator('.ProseMirror');
    const banner = page.locator('.conflict');
    const voided = banner.getByText('아무것도 하지 않았습니다', { exact: false });
    const overwrite = page.getByRole('button', { name: '내 것으로 덮어쓰기' });
    const reload = page.getByRole('button', { name: /디스크 내용 불러오기/ });
    const type = async (before: string, add: string) => {
      await editor.getByText(before, { exact: true }).click();
      await page.keyboard.press('End');
      await page.keyboard.type(add);
    };
    await type('Alpha text', ' MINE');
    await writeFile(path, doc('Outside'));
    await overwrite.waitFor({ timeout: 15_000 });

    // 1) 두 확인 모두 기본 버튼·Esc가 머무르기. 머무르면 글·디스크·충돌 그대로
    for (const [n, button, action] of [[0, overwrite, '덮어쓰기'], [1, reload, '내 수정을 버리고 불러오기']] as const) {
      await button.click();
      await opened(n + 1);
      const options = (await asked())[n]!;
      assert.deepEqual(options.buttons, [action, '머무르기']);
      assert.equal(options.defaultId, 1, 'Enter는 머무르기');
      assert.equal(options.cancelId, 1, 'Esc는 머무르기');
      await answer(n, options.defaultId);
      await frames();
      assert.equal(await editor.innerText(), 'Alpha text MINE');
      assert.equal(await readFile(path, 'utf8'), doc('Outside'));
      assert.equal(await banner.count(), 1);
    }

    // 2) 덮어쓰기 확인 중 화면의 글이 바뀌면 승인해도 쓰지 않는다
    await overwrite.click();
    await opened(3);
    await type('Alpha text MINE', ' LATER');
    await answer(2, 0);
    await voided.waitFor();
    assert.equal(await readFile(path, 'utf8'), doc('Outside'), '쓰지 않는다');

    // 3) 불러오기 확인 중 파일이 지워지면 승인해도 화면의 글을 버리지 않는다
    await reload.click();
    await opened(4);
    await rm(path);
    await page.getByRole('button', { name: '내 것으로 다시 만들기' }).waitFor({ timeout: 15_000 });
    await answer(3, 0);
    await voided.waitFor();
    assert.equal(await editor.innerText(), 'Alpha text MINE LATER', '글이 남는다');

    // 4) 그대로일 때 직접 고르면 적용된다
    await writeFile(path, doc('Outside again'));
    await overwrite.waitFor({ timeout: 15_000 });
    await overwrite.click();
    await opened(5);
    await answer(4, 0);
    await banner.waitFor({ state: 'detached', timeout: 15_000 });
    assert.equal(await readFile(path, 'utf8'), doc('Alpha text MINE LATER'));
  } finally {
    await closeWindow(app);
  }
});
