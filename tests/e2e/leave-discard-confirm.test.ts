// 저장하지 못한 글을 두고 다른 화로 옮길 때의 폐기 확인(main의 native 확인창): 기본 버튼과 Esc는 머무르기이고, 머무르면 글을 복사할 수 있다고 알린다.
// 합성 원고(BOM + CRLF + frontmatter)·격리 userData. chapter:write는 실패 대역, dialog.showMessageBox는 선택을 테스트가 정하는 대역이다
// (실제 OS 대화상자에서 Enter를 누른 확인이 아니라 넘긴 옵션의 확인이다). 유료·외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchIsolated } from './isolated-launch.ts';
import { closeWindow, stubFolderDialog, tempDir } from './launch.ts';

const envelope = (id: string, title: string) => `﻿---\r\nid: ${id}\r\ntitle: ${title}\r\n---\r\n`;
const A = `${envelope('a', 'AAA')}Alpha text\r\n`;
const B = `${envelope('b', 'BBB')}Beta text\r\n`;

interface Asked {
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

test('저장 실패 중 화 이동: 기본값은 머무르기이고 글·복사가 남으며, 버리기를 직접 골라야 옮긴다. 디스크는 그대로다', { timeout: 90_000 }, async () => {
  const dir = await tempDir('leave-discard');
  await mkdir(join(dir, 'chapters'));
  await writeFile(join(dir, 'chapters', '001.md'), A);
  await writeFile(join(dir, 'chapters', '002.md'), B);
  const { app, page } = await launchIsolated('leave-discard-ud');
  try {
    // launch의 대역을 걷고 제품 처리기를 쓴다. native 창만 대역으로 바꾼다
    await app.evaluate(({ ipcMain, dialog }) => {
      const g = globalThis as unknown as { realConfirmDiscard: never; asked: unknown[]; response: number };
      (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set('app:confirm-discard', g.realConfirmDiscard);
      (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set('chapter:write', () => {
        throw new Error('EACCES (synthetic)');
      });
      g.asked = [];
      g.response = 1;
      dialog.showMessageBox = (async (_win: unknown, options: unknown) => {
        g.asked.push(options);
        return { response: g.response, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    const asked = () => app.evaluate(() => (globalThis as unknown as { asked: Asked[] }).asked);
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    const chapter = (name: string) => page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name });
    const editor = page.locator('.ProseMirror');
    const bar = page.locator('footer.statusbar');
    await chapter('AAA').click();
    await editor.getByText('Alpha text').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' MINE');
    await page.keyboard.press('Control+s');
    await bar.getByText('저장 실패', { exact: false }).waitFor();

    await chapter('BBB').click();
    await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent === 'Alpha text MINE');
    for (let i = 0; (await asked()).length < 1 && i < 100; i++) await page.waitForTimeout(50);
    const [first] = await asked();
    assert.equal(first!.message, '저장되지 않은 변경이 있습니다. 그래도 계속할까요? (변경은 사라집니다)');
    assert.deepEqual(first!.buttons, ['저장하지 않고 계속', '머무르기']);
    assert.equal(first!.defaultId, 1, 'Enter는 머무르기');
    assert.equal(first!.cancelId, 1, 'Esc는 머무르기');
    assert.match(first!.detail, /\[머무르기\]를 고르면 글이 화면에 남습니다.*\[본문 복사\]/);
    await bar.getByText('저장 실패', { exact: false }).waitFor();
    await bar.getByRole('button', { name: '본문 복사', exact: true }).waitFor();
    assert.equal(await editor.innerText(), 'Alpha text MINE', '머무르면 글이 남는다');
    assert.equal(await readFile(join(dir, 'chapters', '001.md'), 'utf8'), A, '디스크 그대로');

    await app.evaluate(() => void ((globalThis as unknown as { response: number }).response = 0));
    await chapter('BBB').click();
    await editor.getByText('Beta text', { exact: true }).waitFor();
    assert.equal((await asked()).length, 2);
    assert.equal(await readFile(join(dir, 'chapters', '001.md'), 'utf8'), A, '버린 글은 파일에 쓰지 않는다');
    assert.equal(await readFile(join(dir, 'chapters', '002.md'), 'utf8'), B);
  } finally {
    await closeWindow(app);
  }
});
