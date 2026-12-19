// 감시 알림을 놓친 사이 열린 화의 경로에 다른 내용이 들어온 뒤의 제목 바꾸기: 화면이 아는 내용과 디스크가 다르면 어느 파일도 바꾸지 않고,
// 화를 다시 열어 확인한 뒤에는 바꿀 수 있다. 합성 원고·격리 userData, 외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const doc = (id: string, title: string, body: string) => `\ufeff---\r\nid: ${id}\r\ntitle: ${title}\r\n---\r\n${body}\r\n`;
const plain = (title: string, body: string) => `# ${title}\n\n${body}\n`;

// swap: 001→003, 002→001. 아니면 001을 같은 id로 바깥에서 고친다
const cases = [
  { name: '다른 id의 화로 교체', one: doc('one', 'One', 'Alpha text'), two: doc('two', 'Two', 'Beta text'), swap: true },
  { name: 'id 없는 Markdown으로 교체', one: plain('One', 'Alpha text'), two: plain('Two', 'Beta text'), swap: true },
  { name: '같은 id를 가진 화로 교체', one: doc('dup', 'One', 'Alpha text'), two: doc('dup', 'Two', 'Beta text'), swap: true },
  { name: '같은 화의 바깥 수정', one: doc('one', 'One', 'Alpha text'), two: doc('two', 'Two', 'Beta text'), swap: false },
];

for (const c of cases) {
  test(`알림 누락 뒤 제목 바꾸기 거절: ${c.name}`, { timeout: 90_000 }, async () => {
    const dir = await tempDir('retitle-replaced');
    await mkdir(join(dir, 'chapters'));
    const at = (f: string) => join(dir, 'chapters', f);
    await writeFile(at('001.md'), c.one);
    await writeFile(at('002.md'), c.two);
    const { app, page } = await launch(await tempDir('retitle-replaced-ud'));
    try {
      await app.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0]!.webContents;
        const send = wc.send.bind(wc);
        wc.send = ((channel: string, ...args: unknown[]) => {
          if (channel !== 'chapter:changed-outside') send(channel, ...args);
        }) as typeof wc.send;
      });
      await stubFolderDialog(app, dir);
      await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
      const nav = page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'One', exact: true });
      const editor = page.locator('.ProseMirror');
      await nav.click();
      await editor.getByText('Alpha text').waitFor();

      let expected: [string, string][];
      if (c.swap) {
        await rename(at('001.md'), at('003.md'));
        await rename(at('002.md'), at('001.md'));
        expected = [['001.md', c.two], ['003.md', c.one]];
      } else {
        const edited = c.one.replace('Alpha text', 'Outside text');
        await writeFile(at('001.md'), edited);
        expected = [['001.md', edited], ['002.md', c.two]];
      }
      const retitle = async () => {
        await page.getByRole('button', { name: '제목 바꾸기', exact: true }).click();
        const input = page.getByRole('textbox', { name: '화 제목' });
        await input.fill('New title');
        await input.press('Enter');
      };
      await retitle();
      // 거절 안내나 바뀐 제목 가운데 하나가 보일 때까지 기다린 뒤 바이트를 먼저 본다
      const refusal = page.getByText('제목을 바꾸지 못했습니다', { exact: false });
      await refusal.or(page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'New title', exact: true })).first().waitFor({ timeout: 15_000 });
      for (const [file, text] of expected) assert.equal(await readFile(at(file), 'utf8'), text, `${file} 바이트 불변`);
      assert.match(await refusal.innerText(), /화면에 연 내용과 파일이 달라/);

      // 안내대로 탭을 닫았다가 다시 열면 지금 파일이 보이고, 그 내용의 제목은 바꿀 수 있다
      await page.getByRole('button', { name: '취소', exact: true }).click();
      await page.getByRole('button', { name: '탭 닫기: One', exact: true }).click();
      await nav.click();
      await editor.getByText(c.swap ? 'Beta text' : 'Outside text').waitFor();
      await retitle();
      await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'New title', exact: true }).waitFor({ timeout: 15_000 });
      assert.match(await readFile(at('001.md'), 'utf8'), /title: New title/);
      assert.equal(await readFile(at(expected[1]![0]), 'utf8'), expected[1]![1], '다른 파일 불변');
    } finally {
      await closeWindow(app);
    }
  });
}
