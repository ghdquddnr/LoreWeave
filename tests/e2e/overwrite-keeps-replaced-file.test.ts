// 열린 화의 경로에 다른 화가 들어온 뒤의 [내 것으로 덮어쓰기]: 그 파일이 다른 화의 하나뿐인 사본이어도 바꾸기 전 바이트가 남아야 한다.
// 실제 파일 감시를 그대로 둔다. 합성 원고·격리 userData, 확인창은 main의 dialog.showMessageBox 대역(네이티브 창이 아니다), 외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const doc = (id: string, title: string, body: string) => `\ufeff---\r\nid: ${id}\r\ntitle: ${title}\r\n---\r\n${body}\r\n`;
const plain = (title: string, body: string) => `# ${title}\n\n${body}\n`;
type Asked = { title: string; message: string; buttons: string[]; defaultId: number; cancelId: number };

const cases = [
  { name: '다른 id의 화', one: doc('one', 'One', 'Alpha text'), two: doc('two', 'Two', 'Beta text') },
  { name: 'id 없는 Markdown', one: plain('One', 'Alpha text'), two: plain('Two', 'Beta text') },
  { name: '같은 id를 가진 화', one: doc('dup', 'One', 'Alpha text'), two: doc('dup', 'Two', 'Beta text') },
];

for (const c of cases) {
  test(`교체된 경로를 덮어써도 바꾸기 전 파일이 남는다: ${c.name}`, { timeout: 90_000 }, async () => {
    const dir = await tempDir('overwrite-replaced');
    await mkdir(join(dir, 'chapters'));
    const at = (f: string) => join(dir, 'chapters', f);
    await writeFile(at('001.md'), c.one);
    await writeFile(at('002.md'), c.two);
    const { app, page } = await launch(await tempDir('overwrite-replaced-ud'));
    try {
      await app.evaluate(({ dialog, ipcMain }) => {
        const g = globalThis as unknown as { asked: unknown[]; realConfirmDiscard: never };
        g.asked = [];
        // launch()의 renderer confirm 대역 대신 제품 main의 확인 처리기를 쓴다
        (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.set('app:confirm-discard', g.realConfirmDiscard);
        dialog.showMessageBox = ((_win: unknown, options: unknown) => {
          g.asked.push(options);
          return Promise.resolve({ response: 0, checkboxChecked: false });
        }) as typeof dialog.showMessageBox;
      });
      await stubFolderDialog(app, dir);
      await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
      await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'One', exact: true }).click();
      const editor = page.locator('.ProseMirror');
      await editor.getByText('Alpha text').click();
      await page.keyboard.press('End');
      await page.keyboard.insertText(' MINE');
      await rename(at('001.md'), at('003.md'));
      await rename(at('002.md'), at('001.md'));
      const overwrite = page.getByRole('button', { name: '내 것으로 덮어쓰기' });
      await overwrite.waitFor({ timeout: 15_000 });
      const banner = await page.locator('.conflict').innerText();
      assert.equal(await readFile(at('001.md'), 'utf8'), c.two, '고르기 전에는 덮지 않는다');

      await overwrite.click();
      await page.locator('footer.statusbar').getByText('저장됨', { exact: true }).waitFor({ timeout: 15_000 });
      const asked = await app.evaluate(() => (globalThis as unknown as { asked: unknown[] }).asked as Asked[]);
      console.error('OVERWRITE', JSON.stringify({ banner, asked }));
      assert.equal(await readFile(at('001.md'), 'utf8'), c.one.replace('Alpha text', 'Alpha text MINE'));
      assert.equal(await readFile(at('003.md'), 'utf8'), c.one);
      const files = await readdir(join(dir, 'chapters'));
      const kept: string[] = [];
      for (const f of files) if ((await readFile(at(f), 'utf8')) === c.two) kept.push(f);
      assert.equal(kept.length, 1, `바꾸기 전 파일이 하나 남는다: ${files.join(', ')}`);
      assert.ok(!kept[0]!.endsWith('.md'), '사본은 화 파일이 아니다');
      // 사본의 이름을 확인창이 예고하고 저장 뒤 알림이 다시 알려 준다
      await page.locator('footer.statusbar .notice').getByText(kept[0]!, { exact: false }).waitFor();
      assert.match(banner, /다른 화/);
      assert.equal(asked.length, 1);
      assert.match(asked[0]!.message, /다른 화.*\.bak/s);
      assert.deepEqual([asked[0]!.buttons, asked[0]!.defaultId, asked[0]!.cancelId], [['덮어쓰기', '머무르기'], 1, 1]);
    } finally {
      await closeWindow(app);
    }
  });
}
