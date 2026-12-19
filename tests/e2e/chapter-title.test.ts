// 열린 화의 제목 바꾸기: frontmatter title 줄만 바뀌고 파일 이름·본문·미저장 입력·BOM·CRLF·다른 필드는 남는다. 바꾼 뒤의 자동 저장이 옛 제목을 되돌리거나 거짓 충돌을 만들지 않고,
// 선행 저장 실패·읽기와 쓰기 사이의 외부 수정에서는 아무것도 잃지 않는다. 합성 원고·격리 userData. 조합은 CDP `Input.imeSetComposition`이며 실제 OS IME·수동 GUI 확인이 아니다. 유료·외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const BOM = '\uFEFF';
const doc = (title: string, body: string) => `${BOM}---\r\nid: one\r\npov: 하나\r\ntitle: ${title}\r\n---\r\n${body}\r\n`;
const TWO = `${BOM}---\r\nid: two\r\ntitle: 둘째\r\n---\r\n둘째 본문\r\n`;

interface G {
  sets: number;
  failRename: boolean;
  holdNextTemp: boolean;
  held: boolean;
  release?: () => void;
}
const hook = (app: ElectronApplication, target: string) =>
  app.evaluate(
    ({ ipcMain }, target) => {
      const g = globalThis as unknown as G;
      Object.assign(g, { sets: 0, failRename: false, holdNextTemp: false, held: false });
      // 이 함수는 앱 안에서 실행된다: 이름 붙은 도우미 함수를 두지 않는다
      const fsp = process.getBuiltinModule('fs/promises');
      const open = fsp.open;
      fsp.open = (async (path: string, ...args: unknown[]) => {
        const handle = await (open as (...a: unknown[]) => Promise<unknown>)(path, ...args);
        if (g.holdNextTemp && String(path).startsWith(`${target}.`) && String(path).endsWith('.tmp')) {
          g.holdNextTemp = false;
          g.held = true;
          await new Promise<void>((resolve) => (g.release = resolve));
          g.held = false;
        }
        return handle;
      }) as typeof fsp.open;
      const rename = fsp.rename;
      fsp.rename = (async (from: string, to: string) => {
        if (g.failRename && String(from).startsWith(`${target}.`)) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        return (rename as (...a: unknown[]) => Promise<unknown>)(from, to);
      }) as typeof fsp.rename;
      const map = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      const set = map.get('chapter:set-title')!;
      map.set('chapter:set-title', (...args: unknown[]) => {
        g.sets += 1;
        return set(...args);
      });
    },
    target,
  );
const flag = (app: ElectronApplication, patch: Partial<G>) => app.evaluate((_e, patch) => void Object.assign(globalThis, patch), patch);
const state = (app: ElectronApplication) => app.evaluate(() => ({ sets: (globalThis as unknown as G).sets, held: (globalThis as unknown as G).held }));
const nav = (page: Page, title: string) => page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: title, exact: true });
const editor = (page: Page) => page.locator('.ProseMirror');
const input = (page: Page) => page.getByRole('textbox', { name: '화 제목' });
const openTitle = async (page: Page, value: string) => {
  await page.getByRole('button', { name: '제목 바꾸기', exact: true }).click();
  await input(page).fill(value);
};
const type = async (page: Page, text: string) => {
  await editor(page).getByText('본문', { exact: false }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
};
async function eventually(what: string, ok: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`대기 시간 초과: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('화 제목 바꾸기: title 줄만 바뀌고 미저장 입력이 남으며, 실패·외부 수정에서는 아무것도 덮지 않는다', { timeout: 150_000 }, async () => {
  const dir = await tempDir('chapter-title');
  await mkdir(join(dir, 'chapters'));
  const path = join(dir, 'chapters', '001.md');
  const disk = () => readFile(path, 'utf8');
  await writeFile(path, doc('옛 제목', '첫 본문'));
  await writeFile(join(dir, 'chapters', '002.md'), TWO);
  const { app, page } = await launch(await tempDir('chapter-title-ud'));
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.accept();
  });
  try {
    await stubFolderDialog(app, dir);
    await hook(app, path);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await nav(page, '옛 제목').click();
    await editor(page).waitFor();

    // 1) 조합 중 Enter·Escape는 저장도 닫기도 아니다
    const cdp = await page.context().newCDPSession(page);
    const ime = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await openTitle(page, '조합');
    await ime('감');
    await page.keyboard.press('Enter');
    await ime('감');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.equal(await input(page).count(), 1, '조합 중 Escape가 입력란을 닫지 않았다');
    assert.equal((await state(app)).sets, 0, '조합 중 Enter가 제목을 저장하지 않았다');
    await ime('');
    await page.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await disk(), doc('옛 제목', '첫 본문'));

    // 2) 자동 저장 전의 입력이 있는 채로 바꾼다
    await type(page, ' B');
    await openTitle(page, '1화: 문');
    await input(page).press('Enter');
    await eventually('새 제목 저장', async () => (await disk()) === doc("'1화: 문'", '첫 본문 B'));
    await nav(page, '1화: 문').waitFor();
    await page.getByRole('tab', { name: '1화: 문', exact: true }).waitFor();
    await eventually('상태줄', async () => (await page.locator('footer.statusbar > span').first().innerText()) === '1화: 문');
    await input(page).waitFor({ state: 'detached' });

    // 3) 바꾼 뒤의 입력과 자동 저장: 새 제목 유지, 거짓 충돌 없음
    await editor(page).getByText('첫 본문 B', { exact: true }).waitFor();
    await type(page, ' C');
    await eventually('뒤이은 자동 저장', async () => (await disk()) === doc("'1화: 문'", '첫 본문 B C'));
    assert.equal(await page.locator('.conflict').count(), 0);

    // 4) 선행 저장 실패: 제목 요청 0, 디스크 불변, 입력 보존, 버림 확인 없음
    await flag(app, { failRename: true });
    await type(page, ' D');
    await openTitle(page, '실패 제목');
    await input(page).press('Enter');
    await page.getByText('저장하지 못한 입력이 있어 제목을 바꾸지 않았습니다', { exact: false }).waitFor();
    assert.equal((await state(app)).sets, 1);
    assert.equal(await disk(), doc("'1화: 문'", '첫 본문 B C'));
    await editor(page).getByText('첫 본문 B C D', { exact: true }).waitFor();
    assert.equal(await input(page).inputValue(), '실패 제목', '입력한 제목이 남는다');
    assert.deepEqual(dialogs, []);
    await flag(app, { failRename: false });
    await page.keyboard.press('Control+s');
    await eventually('풀린 뒤 저장', async () => (await disk()) === doc("'1화: 문'", '첫 본문 B C D'));

    // 5) 제목 쓰기의 읽기와 게시 사이에 외부 수정: 외부 바이트를 덮지 않는다
    await flag(app, { holdNextTemp: true });
    await input(page).press('Enter');
    await eventually('제목 쓰기 붙잡기', async () => (await state(app)).held);
    const external = doc('밖에서', '외부 본문');
    await writeFile(path, external);
    await app.evaluate(() => (globalThis as unknown as G).release?.());
    await page.getByText('제목을 바꾸지 못했습니다', { exact: false }).waitFor();
    assert.equal(await disk(), external);
    await nav(page, '밖에서').waitFor(); // 편집할 것이 없던 화는 외부 내용을 다시 읽는다

    // 6) 바꾼 뒤의 새 검색은 색인의 새 제목을 보인다. 파일 이름·이웃 화는 그대로다
    await page.getByRole('searchbox', { name: '원고 검색' }).fill('외부');
    await page.getByRole('searchbox', { name: '원고 검색' }).press('Enter');
    const results = page.getByRole('list', { name: '검색 결과' });
    await results.getByText('밖에서 · 1줄').waitFor();
    if ((await input(page).count()) > 0) await page.getByRole('button', { name: '취소', exact: true }).click();
    await openTitle(page, '마지막');
    await input(page).press('Enter');
    await nav(page, '마지막').or(page.getByRole('tab', { name: '마지막', exact: true })).first().waitFor();
    await page.getByRole('searchbox', { name: '원고 검색' }).press('Enter');
    await results.getByText('마지막 · 1줄').waitFor();
    assert.equal(await disk(), doc('마지막', '외부 본문'));
    assert.equal(await readFile(join(dir, 'chapters', '002.md'), 'utf8'), TWO);
    assert.deepEqual(await readdir(join(dir, 'chapters')), ['001.md', '002.md']);
  } finally {
    await closeWindow(app);
  }
});

test('화 제목을 바꿔도 본문 실행 취소·다시 실행·커서가 남고, 저장 뒤 다시 열면 새 제목·본문이며, 모르는 사이 바뀐 본문은 다시 읽는다', { timeout: 150_000 }, async () => {
  const dir = await tempDir('title-undo');
  await mkdir(join(dir, 'chapters'));
  const path = join(dir, 'chapters', '001.md');
  const disk = () => readFile(path, 'utf8');
  const userData = await tempDir('title-undo-ud');
  await writeFile(path, doc('옛 제목', '가나다라'));
  await writeFile(join(dir, 'chapters', '002.md'), TWO);
  const open = async () => {
    const launched = await launch(userData);
    await stubFolderDialog(launched.app, dir);
    return launched;
  };
  let { app, page } = await open();
  try {
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await nav(page, '옛 제목').click();
    const line = (text: string) => editor(page).getByText(text, { exact: true }).waitFor();
    await line('가나다라');
    // 본문 가운데에 입력하고 커서를 그 자리에 둔 채 제목을 바꾼다
    // 새 편집기의 시작 포커스가 누른 자리를 되돌리지 않게, 포커스를 받은 뒤에 누르고 선택이 반영될 시간을 둔다
    await page.waitForTimeout(500);
    await editor(page).getByText('가나다라').click();
    await page.waitForTimeout(300);
    // 누른 키가 선택에 반영된 것을 보고 다음 키를 누른다 (바로 이어 누르면 커서 자리가 흔들린다)
    const caretAt = (offset: number) => page.waitForFunction((n) => window.getSelection()?.anchorOffset === n, offset);
    await page.keyboard.press('Home');
    await caretAt(0);
    await page.keyboard.press('ArrowRight');
    await caretAt(1);
    await page.keyboard.press('ArrowRight');
    await caretAt(2);
    await page.keyboard.type('X');
    await openTitle(page, '새 제목');
    await input(page).press('Enter');
    await input(page).waitFor({ state: 'detached' });
    await eventually('제목과 입력 저장', async () => (await disk()) === doc('새 제목', '가나X다라'));
    // 편집기를 누르지 않고 바로 친 글자가 같은 자리에 들어간다
    await page.waitForTimeout(700); // 앞 입력과 다른 실행 취소 묶음
    await page.keyboard.type('Y');
    await line('가나XY다라');
    await page.keyboard.press('Control+z');
    await line('가나X다라');
    await page.keyboard.press('Control+z'); // 제목을 바꾸기 전의 입력까지 되돌린다
    await line('가나다라');
    await eventually('되돌린 본문 저장(새 제목 유지)', async () => (await disk()) === doc('새 제목', '가나다라'));
    await page.keyboard.press('Control+y');
    await page.keyboard.press('Control+y');
    await line('가나XY다라');
    await eventually('다시 실행한 본문 저장', async () => (await disk()) === doc('새 제목', '가나XY다라'));
    assert.equal(await page.locator('.conflict').count(), 0);

    await closeWindow(app);
    ({ app, page } = await open()); // 마지막 폴더가 자동으로 다시 열린다
    await nav(page, '새 제목').click();
    await line('가나XY다라');
    assert.equal(await readFile(join(dir, 'chapters', '002.md'), 'utf8'), TWO);
    assert.deepEqual(await readdir(join(dir, 'chapters')), ['001.md', '002.md']);

    // 편집기가 모르는 사이(감시 알림 전) 본문이 바뀐 화의 제목은 바꾸지 않는다. 알림으로 다시 읽은 뒤에는 바꿀 수 있다
    await app.evaluate(
      ({ ipcMain }, { path, external }) => {
        const map = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
        const set = map.get('chapter:set-title')!;
        (globalThis as unknown as { realSetTitle: typeof set }).realSetTitle = set;
        map.set('chapter:set-title', (...args: unknown[]) => {
          process.getBuiltinModule('fs').writeFileSync(path, external);
          return set(...args);
        });
      },
      { path, external: doc('새 제목', '밖에서 고친 본문') },
    );
    await openTitle(page, '셋째 제목');
    await input(page).press('Enter');
    await page.getByText('화면에 연 내용과 파일이 달라', { exact: false }).waitFor();
    assert.equal(await disk(), doc('새 제목', '밖에서 고친 본문'));
    await line('밖에서 고친 본문');
    await app.evaluate(({ ipcMain }) => {
      const map = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      map.set('chapter:set-title', (globalThis as unknown as { realSetTitle: (...a: unknown[]) => Promise<unknown> }).realSetTitle);
    });
    await input(page).press('Enter');
    await input(page).waitFor({ state: 'detached' });
    await type(page, ' Z');
    await eventually('외부 본문 위의 저장', async () => (await disk()) === doc('셋째 제목', '밖에서 고친 본문 Z'));
    assert.equal(await page.locator('.conflict').count(), 0);
  } finally {
    await closeWindow(app);
  }
});
