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

    // 2-1) 덮어쓰기 확인 중 디스크가 또 바뀌면 승인해도 그 새 내용을 덮지 않고, 아무것도 하지 않았다고 알린다 (조용하면 같은 선택을 다시 눌러 보지 못한 내용을 지운다)
    await overwrite.click();
    await opened(4);
    assert.equal(await voided.count(), 0, '새로 물으면 앞의 안내는 지워진다');
    await writeFile(path, doc('Outside newer'));
    await page.waitForTimeout(1500); // 감시 알림이 도착할 시간
    await answer(3, 0);
    await voided.waitFor({ timeout: 10_000 });
    assert.equal(await readFile(path, 'utf8'), doc('Outside newer'), '새 바깥 내용은 그대로');
    assert.equal(await editor.innerText(), 'Alpha text MINE LATER', '화면의 글도 그대로');
    assert.equal(await banner.count(), 1);

    // 3) 불러오기 확인 중 파일이 지워지면 승인해도 화면의 글을 버리지 않는다
    await reload.click();
    await opened(5);
    await rm(path);
    await page.getByRole('button', { name: '내 것으로 다시 만들기' }).waitFor({ timeout: 15_000 });
    await answer(4, 0);
    await voided.waitFor();
    assert.equal(await editor.innerText(), 'Alpha text MINE LATER', '글이 남는다');

    // 4) 그대로일 때 직접 고르면 적용된다
    await writeFile(path, doc('Outside again'));
    await overwrite.waitFor({ timeout: 15_000 });
    await overwrite.click();
    await opened(6);
    // 배너는 쓰기를 시작할 때(저장 중) 먼저 사라진다: 늦은 쓰기를 흉내 내고, 저장 완료 표시와 파일 내용을 기다린다. 쓰기 결과도 기록해 실패가 아님을 본다
    await app.evaluate(({ ipcMain }) => {
      const g = globalThis as unknown as { writeResults: string[] };
      g.writeResults = [];
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<{ status: string }>> })._invokeHandlers;
      const original = handlers.get('chapter:write')!;
      handlers.set('chapter:write', async (...args: unknown[]) => {
        await new Promise((r) => setTimeout(r, 700));
        const result = await original(...args);
        g.writeResults.push(result.status);
        return result;
      });
    });
    await answer(5, 0);
    await page.getByRole('status').getByText('저장됨', { exact: true }).waitFor({ timeout: 15_000 });
    assert.deepEqual(await app.evaluate(() => (globalThis as unknown as { writeResults: string[] }).writeResults), ['saved'], '쓰기 한 번, 성공');
    assert.equal(await readFile(path, 'utf8'), doc('Alpha text MINE LATER'));
    assert.equal(await banner.count(), 0, '충돌 안내가 사라진 채다');
  } finally {
    await closeWindow(app);
  }
});

test('불러오기 승인 시 감시 알림이 늦어도: 디스크를 읽어 확인하기 전에는 글·undo·충돌을 버리지 않고, 모르는 확인 종류는 거절한다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('confirm-lag');
  await mkdir(join(dir, 'chapters'));
  const path = join(dir, 'chapters', '001.md');
  await writeFile(path, doc('Alpha text'));
  const { app, page } = await launchIsolated('confirm-lag-ud');
  try {
    await app.evaluate(({ ipcMain, dialog, BrowserWindow }) => {
      const g = globalThis as unknown as Stub & { drop: boolean; dropped: number };
      (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set('app:confirm-discard', g.realConfirmDiscard);
      g.asked = [];
      g.answers = [];
      dialog.showMessageBox = ((_win: unknown, options: Asked) => {
        g.asked.push(options);
        return new Promise((resolve) => g.answers.push((response) => resolve({ response, checkboxChecked: false })));
      }) as unknown as typeof dialog.showMessageBox;
      // 감시 알림을 renderer에 보내지 않는 것으로 늦은 전달을 흉내 낸다
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      const send = contents.send.bind(contents);
      g.drop = false;
      g.dropped = 0;
      contents.send = (channel: string, ...args: unknown[]) => {
        if (g.drop && channel === 'chapter:changed-outside') g.dropped++;
        else send(channel, ...args);
      };
    });
    const asked = () => app.evaluate(() => (globalThis as unknown as Stub).asked.length);
    const dropped = () => app.evaluate(() => (globalThis as unknown as { dropped: number }).dropped);
    const accept = async (n: number) => {
      for (let i = 0; (await asked()) <= n && i < 100; i++) await page.waitForTimeout(50);
      await app.evaluate((_e, i) => (globalThis as unknown as Stub).answers[i]!(0), n);
    };
    const waitDropped = async (more: number) => {
      for (let i = 0; (await dropped()) <= more && i < 200; i++) await page.waitForTimeout(50);
      assert.ok((await dropped()) > more, '감시 알림을 붙잡았다');
    };

    assert.equal(await page.evaluate(() => window.loreweave.app.confirmDiscard('x', 'toString' as never)), false, '모르는 종류는 false');
    assert.equal(await asked(), 0, '확인창도 띄우지 않는다');

    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'AAA' }).click();
    const editor = page.locator('.ProseMirror');
    const banner = page.locator('.conflict');
    const voided = banner.getByText('아무것도 하지 않았습니다', { exact: false });
    const reload = page.getByRole('button', { name: /디스크 내용 불러오기/ });
    await editor.getByText('Alpha text', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' MINE');
    await writeFile(path, doc('Outside'));
    await reload.waitFor({ timeout: 15_000 });
    /** 글과 실행 취소가 남아 있다 */
    const kept = async () => {
      assert.equal(await editor.innerText(), 'Alpha text MINE');
      await editor.getByText('Alpha text MINE', { exact: true }).click();
      await page.keyboard.press('Control+z');
      await editor.getByText('Alpha text', { exact: true }).waitFor();
      await page.keyboard.press('Control+y');
      await editor.getByText('Alpha text MINE', { exact: true }).waitFor();
      assert.equal(await banner.count(), 1, '충돌 유지');
    };

    // 1) 확인창 동안 삭제, 알림 없음: 읽기 실패
    await app.evaluate(() => void ((globalThis as unknown as { drop: boolean }).drop = true));
    await reload.click();
    await rm(path);
    await waitDropped(0);
    await accept(0);
    await voided.waitFor();
    assert.equal(await page.getByRole('button', { name: '내 것으로 덮어쓰기' }).count(), 1, 'renderer는 삭제를 아직 모른다');
    await kept();

    // 2) 다른 내용으로 다시 생김, 알림 없음: 해시 불일치
    const before = await dropped();
    await writeFile(path, doc('Outside newer'));
    await waitDropped(before);
    await reload.click();
    await accept(1);
    await voided.waitFor();
    await kept();
    assert.equal(await readFile(path, 'utf8'), doc('Outside newer'));

    // 3) 읽은 내용을 대상으로 다시 고르면 정상으로 불러온다
    await reload.click();
    await accept(2);
    await editor.getByText('Outside newer', { exact: true }).waitFor();
    await banner.waitFor({ state: 'detached' });
    await page.getByRole('status').getByText('저장됨', { exact: true }).waitFor();
    assert.equal(await readFile(path, 'utf8'), doc('Outside newer'));
  } finally {
    await closeWindow(app);
  }
});
