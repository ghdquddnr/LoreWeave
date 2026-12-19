// 고친 것이 없는 화의 파일이 지워지거나 이름이 바뀐 뒤: 화면의 글은 그 자리의 디스크에 없으므로, 화 이동·창 닫기가 묻지 않고 버리면 안 된다.
// 합성 원고 2화(BOM + CRLF + frontmatter)·격리 userData. 외부 삭제는 실제 파일 삭제(rm)다. 화 이동·창 닫기 확인은 제품의 main 처리기를 그대로 두고
// dialog.showMessageBox만 대역으로 답한다 (네이티브 확인창·실제 키 입력 확인이 아니다). 유료·외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const doc = (id: string, title: string, body: string) => `\ufeff---\r\nid: ${id}\r\ntitle: ${title}\r\n---\r\n${body}\r\n`;
const editor = (page: Page) => page.locator('.ProseMirror');
const bar = (page: Page) => page.locator('footer.statusbar');
const chapter = (page: Page, name: string) => page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name });
const recreate = (page: Page) => page.getByRole('button', { name: '내 것으로 다시 만들기' });
const exists = (path: string) => stat(path).then(() => true, () => false);
type G = { asked: string[]; discard: boolean; failNull: boolean; realConfirmDiscard: never };

test('고치지 않은 화가 지워진 뒤의 화 이동·창 닫기는 묻고, 다시 만들기가 실패하면 [다시 저장]의 다음 단계를 알린다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('deleted-clean-leave');
  await mkdir(join(dir, 'chapters'));
  const one = join(dir, 'chapters', '001.md');
  await writeFile(one, doc('one', 'One', 'Alpha text'));
  await writeFile(join(dir, 'chapters', '002.md'), doc('two', 'Two', 'Beta text'));
  const { app, page } = await launch(await tempDir('deleted-clean-leave-ud'));
  try {
    await app.evaluate(({ ipcMain, dialog }) => {
      const g = globalThis as unknown as G;
      Object.assign(g, { asked: [], discard: false, failNull: true });
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      handlers.set('app:confirm-discard', g.realConfirmDiscard);
      const original = handlers.get('chapter:write')!;
      handlers.set('chapter:write', async (...args: unknown[]) => {
        if (args[3] === null && g.failNull) throw new Error('쓰기 실패 (합성)');
        return original(...args);
      });
      // 두 확인창 모두 0번이 버리기, 1번이 머무르기다
      dialog.showMessageBox = ((_win: unknown, options: { title: string }) => {
        g.asked.push(options.title);
        return Promise.resolve({ response: g.discard ? 0 : 1, checkboxChecked: false });
      }) as typeof dialog.showMessageBox;
    });
    const asked = () => app.evaluate(() => (globalThis as unknown as G).asked);
    const askedTimes = async (n: number) => {
      for (let i = 0; (await asked()).length < n && i < 100; i++) await page.waitForTimeout(50);
      return (await asked()).length;
    };
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await chapter(page, 'One').click();
    await editor(page).getByText('Alpha text').waitFor();
    await rm(one);
    await recreate(page).waitFor({ timeout: 15_000 });

    // 1) 화 이동: 묻고, 머무르면 글과 안내가 그대로다
    await chapter(page, 'Two').click();
    assert.equal(await askedTimes(1), 1, '화 이동 전에 묻는다');
    await page.waitForTimeout(300);
    assert.equal(await editor(page).getByText('Alpha text').count(), 1, '머무르면 글이 남는다');
    assert.equal(await recreate(page).count(), 1);

    // 2) 창 닫기: main의 폐기 확인이 뜨고, 닫지 않기를 고르면 창과 글이 남는다
    await app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.close());
    assert.equal(await askedTimes(2), 2, '창 닫기 전에 묻는다');
    assert.equal((await asked())[1], '저장하지 못한 변경이 있습니다');
    assert.equal(await editor(page).getByText('Alpha text').count(), 1);

    // 3) 다시 만들기 실패: [다시 저장]이 무엇을 하는지 알리고, 눌러도 저장됨으로 넘어가지 않고 삭제 안내로 돌아온다
    await recreate(page).click();
    await bar(page).getByText('저장 실패', { exact: false }).waitFor();
    assert.match(await bar(page).innerText(), /\[다시 저장\]을 누르면 삭제·이름 변경 안내로 돌아갑니다/);
    await chapter(page, 'Two').click(); // 실패 상태에서도 이동은 조용히 버리지 않는다
    assert.equal(await askedTimes(3), 3, '다시 만들기 실패 뒤의 화 이동도 묻는다');
    await recreate(page).waitFor();
    assert.equal(await exists(one), false, '묻는 동안 파일은 만들어지지 않는다');

    // 4) 다시 만들기에 성공하면 묻지 않고 옮긴다
    await app.evaluate(() => void ((globalThis as unknown as G).failNull = false));
    await recreate(page).click();
    await bar(page).getByText('저장됨', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await readFile(one, 'utf8'), doc('one', 'One', 'Alpha text'));
    await chapter(page, 'Two').click();
    await editor(page).getByText('Beta text').waitFor();
    assert.equal((await asked()).length, 3, '저장된 뒤에는 묻지 않는다');

    // 5) 머무르지 않고 버리기를 고르면 옮긴다 (명시적 선택은 그대로 동작한다)
    await app.evaluate(() => void ((globalThis as unknown as G).discard = true));
    await rm(join(dir, 'chapters', '002.md'));
    await recreate(page).waitFor({ timeout: 15_000 });
    await chapter(page, 'One').click();
    await editor(page).getByText('Alpha text').waitFor();
    assert.equal((await asked()).length, 4);
  } finally {
    await closeWindow(app);
  }
});

test('감시 알림이 누락된 삭제: 화 이동·탭 닫기·프로젝트 열기·창 닫기가 그 자리에서 알아차려 묻고, 멀쩡한 화는 쓰기도 묻기도 없이 옮긴다', { timeout: 150_000 }, async () => {
  const dir = await tempDir('missed-delete');
  await mkdir(join(dir, 'chapters'));
  const one = join(dir, 'chapters', '001.md');
  await writeFile(one, doc('one', 'One', 'Alpha text'));
  await writeFile(join(dir, 'chapters', '002.md'), doc('two', 'Two', 'Beta text'));
  const other = await tempDir('missed-delete-other');
  await mkdir(join(other, 'chapters'));
  await writeFile(join(other, 'chapters', '001.md'), doc('x', 'Other', 'Gamma text'));
  const { app, page } = await launch(await tempDir('missed-delete-ud'));
  try {
    await app.evaluate(({ ipcMain, dialog, BrowserWindow }) => {
      const g = globalThis as unknown as G & { writes: number; hold: boolean; release?: () => void; busy: boolean };
      Object.assign(g, { asked: [], discard: false, writes: 0, hold: false, busy: false });
      const wc = BrowserWindow.getAllWindows()[0]!.webContents;
      const send = wc.send.bind(wc);
      wc.send = ((channel: string, ...args: unknown[]) => {
        if (channel !== 'chapter:changed-outside') send(channel, ...args);
      }) as typeof wc.send;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      handlers.set('app:confirm-discard', g.realConfirmDiscard);
      const write = handlers.get('chapter:write')!;
      handlers.set('chapter:write', async (...args: unknown[]) => {
        g.writes++;
        return write(...args);
      });
      const hash = handlers.get('chapter:hash');
      if (hash)
        handlers.set('chapter:hash', async (...args: unknown[]) => {
          if (g.busy) throw new Error('EBUSY (합성)');
          if (g.hold) await new Promise<void>((r) => (g.release = r));
          return hash(...args);
        });
      dialog.showMessageBox = ((_win: unknown, options: { title: string }) => {
        g.asked.push(options.title);
        return Promise.resolve({ response: g.discard ? 0 : 1, checkboxChecked: false });
      }) as typeof dialog.showMessageBox;
    });
    type M = G & { writes: number; hold: boolean; release?: () => void; busy: boolean };
    const main = () => app.evaluate(() => {
      const g = globalThis as unknown as M;
      return { asked: g.asked.length, writes: g.writes, holding: !!g.release };
    });
    const askedTimes = async (n: number) => {
      for (let i = 0; (await main()).asked < n && i < 100; i++) await page.waitForTimeout(50);
      return (await main()).asked;
    };
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await chapter(page, 'One').click();
    await editor(page).getByText('Alpha text').waitFor();

    // 0) 멀쩡한 화: 옮겨도 쓰기·확인·안내가 없다. 확인하지 못하는 읽기 오류는 삭제로 치지 않는다
    await chapter(page, 'Two').click();
    await editor(page).getByText('Beta text').waitFor();
    await app.evaluate(() => void ((globalThis as unknown as M).busy = true));
    await chapter(page, 'One').click();
    await editor(page).getByText('Alpha text').waitFor();
    await app.evaluate(() => void ((globalThis as unknown as M).busy = false));
    assert.deepEqual(await main(), { asked: 0, writes: 0, holding: false });
    assert.equal(await page.locator('.conflict').count(), 0);

    // 1) 명시적 이동·탭 닫기·프로젝트 열기·창 닫기: 각각 새로 누락된 삭제를 알아차리고, 머무르면 글·화·프로젝트가 그대로다
    await stubFolderDialog(app, other);
    const triggers: [string, () => Promise<unknown>][] = [
      ['화 이동', () => chapter(page, 'Two').click()],
      ['탭 닫기', () => page.getByRole('button', { name: '탭 닫기: One', exact: true }).click()],
      ['프로젝트 열기', () => page.getByRole('button', { name: '열기', exact: true }).click()],
      ['창 닫기', () => app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.close())],
    ];
    for (const [n, [name, act]] of triggers.entries()) {
      await rm(one);
      await page.waitForTimeout(800);
      assert.equal(await page.locator('.conflict').count(), 0, `${name}: 알림이 누락돼 화면은 모른다`);
      await act();
      assert.equal(await askedTimes(n + 1), n + 1, `${name}: 묻는다`);
      await recreate(page).waitFor();
      assert.equal(await editor(page).innerText(), 'Alpha text', `${name}: 머무르면 글이 남는다`);
      assert.equal(await chapter(page, 'Two').count(), 1, `${name}: 같은 프로젝트`);
      assert.equal(await exists(one), false, `${name}: 파일을 만들지 않는다`);
      await recreate(page).click();
      await bar(page).getByText('저장됨', { exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await readFile(one, 'utf8'), doc('one', 'One', 'Alpha text'));
    }

    // 2) 확인하는 사이 입력한 글은 조용히 버리지 않는다 (저장하고 옮긴다)
    await app.evaluate(() => void ((globalThis as unknown as M).hold = true));
    await chapter(page, 'Two').click();
    for (let i = 0; !(await main()).holding && i < 100; i++) await page.waitForTimeout(50);
    assert.equal((await main()).holding, true, '확인이 붙잡혔다');
    await editor(page).getByText('Alpha text').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 늦은 입력');
    await app.evaluate(() => {
      const g = globalThis as unknown as M;
      g.hold = false;
      g.release!();
    });
    await editor(page).getByText('Beta text').waitFor();
    assert.equal(await readFile(one, 'utf8'), doc('one', 'One', 'Alpha text 늦은 입력'));
    assert.equal((await main()).asked, triggers.length);
  } finally {
    await closeWindow(app);
  }
});
