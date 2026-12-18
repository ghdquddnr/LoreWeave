// [내 것으로 다시 만들기]의 쓰기가 실패했을 때(예: 하드 링크를 지원하지 않는 폴더)의 사용자 화면: 입력 보존·실패 사유 표시·[본문 복사]·[다시 저장], 자동 재시도로 사유가 사라지지 않음.
// 합성 원고(BOM + CRLF + frontmatter)·격리 userData. 외부 삭제는 실제 파일 삭제(rm)다.
// 결함 주입: main의 chapter:write 처리기를 감싸 "파일이 없어야 한다"(기대 해시 null) 쓰기만 실패시킨다. 실패 문구는 main(project-files.ts)이 링크 미지원 때 던지는 문구와 같은 형식이며,
// 그 문구가 만들어지는 경로(링크 결함 주입)는 tests/core/project-files.test.ts가 확인한다. 실제 FAT·네트워크 드라이브가 아니다.
// 1500ms(자동 저장) setTimeout은 파일을 지우고 충돌 안내가 뜰 때까지만 가로챈다(미저장 입력이 삭제 전에 저장되는 경합을 없애기 위해서다). 그 뒤에는 막지 않아, 실패 전후의 자동 저장 타이머와 5초 재시도가 실제로 동작한다.
// 결함 주입 쓰기는 보류(hold)할 수 있다: 쓰기가 실패하기 전에 입력해, 기다리던 자동 저장이 실패 직후 옛 해시로 실행되는 경합을 결정적으로 만든다.
// 합성 Electron 검사이며 실제 OS 클립보드·수동 GUI·물리 IME 확인이 아니다. 유료·외부 호출 없음.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const ONE = '\ufeff---\r\nid: one\r\ntitle: One\r\n---\r\nAlpha text\r\n';
const FAIL_MESSAGE = '이 위치에서는 원고 파일을 안전하게 새로 만들 수 없어 저장하지 않았습니다. 하드 링크를 지원하지 않거나 권한이 없는 폴더일 수 있습니다. 입력은 화면에 남아 있으니 [본문 복사]로 따로 보관하세요 (ENOTSUP: link failed (synthetic))';

interface Clip {
  auto: 'ok' | 'fail' | 'hold';
  calls: { text: string; settle(ok: boolean): void }[];
}
type G = { nullWrites: number; hashWrites: number; failNull: boolean; hold: boolean; held: boolean; release?: () => void };
const editor = (page: Page) => page.locator('.ProseMirror');
const bar = (page: Page) => page.locator('footer.statusbar');
const recreate = (page: Page) => page.getByRole('button', { name: '내 것으로 다시 만들기' });
const copyButton = (page: Page) => bar(page).getByRole('button', { name: '본문 복사', exact: true });
const texts = (page: Page) => page.evaluate(() => (window as unknown as { __clip: Clip }).__clip.calls.map((c) => c.text));
const counts = (app: ElectronApplication) => app.evaluate(() => { const g = globalThis as unknown as G; return { nullWrites: g.nullWrites, hashWrites: g.hashWrites }; });
const setFail = (app: ElectronApplication, on: boolean) => app.evaluate((_e, on) => void ((globalThis as unknown as G).failNull = on), on);
const setAuto = (page: Page, auto: Clip['auto']) => page.evaluate((a) => void ((window as unknown as { __clip: Clip }).__clip.auto = a), auto);
const gflag = (app: ElectronApplication, key: 'held') => app.evaluate((_e, key) => (globalThis as unknown as G)[key], key);
const arm = (app: ElectronApplication) => app.evaluate(() => void ((globalThis as unknown as G).hold = true));
const release = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as G).release?.());
const exists = (path: string) => stat(path).then(() => true, () => false);

test('다시 만들기 쓰기가 실패해도(링크 미지원 흉내) 입력은 남고 실패 사유가 자동 재시도로 사라지지 않으며, [본문 복사]·[다시 저장] 뒤 다시 만들기가 성공한다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('recreate-link-failure');
  await mkdir(join(dir, 'chapters'));
  const path = join(dir, 'chapters', '001.md');
  await writeFile(path, ONE);
  const { app, page } = await launch(await tempDir('recreate-link-failure-ud'));
  page.on('dialog', (d) => void d.accept()); // 정리용으로만: 판정에 쓰지 않는다
  try {
    await app.evaluate(({ ipcMain }, msg) => {
      const g = globalThis as unknown as G;
      Object.assign(g, { nullWrites: 0, hashWrites: 0, failNull: true, hold: false, held: false });
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      const original = handlers.get('chapter:write')!;
      handlers.set('chapter:write', async (...args: unknown[]) => {
        if (args[3] === null) {
          g.nullWrites++;
          if (g.hold) {
            g.hold = false;
            g.held = true;
            await new Promise<void>((resolve) => (g.release = resolve));
            g.held = false;
          }
          if (g.failNull) throw new Error(msg);
        } else g.hashWrites++;
        return original(...args);
      });
    }, FAIL_MESSAGE);
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기', exact: true }).click();
    await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: 'One' }).click();
    await editor(page).getByText('Alpha text').waitFor();
    // 문자열로 넘긴다: 테스트 변환기가 함수에 붙이는 이름 도우미(__name)가 renderer에는 없다
    await page.evaluate(`(() => {
      const w = window;
      const real = w.setTimeout.bind(w);
      w.setTimeout = (fn, delay, ...rest) => (delay === 1500 && w.__block1500 ? 0 : real(fn, delay, ...rest));
      w.__block1500 = true;
      const clip = { auto: 'fail', calls: [] };
      w.__clip = clip;
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: (text) =>
          new Promise((resolve, reject) => {
            clip.calls.push({ text, settle: (ok) => (ok ? resolve() : reject(new Error('NotAllowedError (synthetic)'))) });
            if (clip.auto === 'ok') resolve();
            else if (clip.auto === 'fail') reject(new Error('NotAllowedError (synthetic)'));
          }),
      });
    })()`);

    const typeAtEnd = async (text: string) => {
      await editor(page).click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(text);
    };
    // 1) 미저장 입력 뒤 파일이 지워진다. 충돌 안내가 뜬 뒤에는 자동 저장 타이머를 실제로 둔다
    await editor(page).getByText('Alpha text').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' A');
    await rm(path);
    await recreate(page).waitFor({ timeout: 15_000 });
    await page.evaluate(() => void ((window as unknown as { __block1500: boolean }).__block1500 = false));
    const before = await counts(app);

    // 2) 다시 만들기 쓰기를 실패 직전에 보류한다: 그 사이 입력해 자동 저장이 대기하게 한다(실패 직후 옛 해시로 실행되는 경합)
    await arm(app);
    await recreate(page).click();
    for (let n = 0; n < 200 && !(await gflag(app, 'held')); n++) await page.waitForTimeout(25);
    assert.equal(await gflag(app, 'held'), true, '쓰기가 보류됐다');
    await typeAtEnd(' D');
    await page.waitForTimeout(2500); // 1.5초 자동 저장 타이머가 지나 기존 쓰기를 기다리는 상태
    // 쓰기가 보류된 채 창이 포커스를 잃는다: 이 blur flush는 기존 쓰기를 기다리다가 실패 뒤 옛 해시로 실행되면 안 된다
    await page.evaluate(() => void window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(300);
    await release(app);
    await bar(page).getByText('저장 실패', { exact: false }).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1500);
    assert.match(await bar(page).innerText(), /안전하게 새로 만들 수 없어 저장하지 않았습니다/, '실패 사유가 보인다');
    assert.equal(await recreate(page).count(), 0, '대기 중이던 자동 저장이 충돌 안내로 되돌리지 않았다');
    assert.deepEqual(await counts(app), { nullWrites: before.nullWrites + 1, hashWrites: before.hashWrites }, '다시 만들기 쓰기 한 건뿐, 자동 저장 쓰기는 없다');
    assert.equal(await editor(page).getByText('Alpha text A D', { exact: true }).count(), 1, '입력 보존');
    assert.equal(await exists(path), false, '원고 파일은 만들어지지 않았다');
    await copyButton(page).waitFor();

    // 2a) 창이 포커스를 잃는 자동 flush(blur)도 실패 안내를 지우지 않고 쓰기를 만들지 않는다
    await page.evaluate(() => void window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(1000);
    assert.match(await bar(page).innerText(), /저장 실패/, 'blur 뒤에도 실패 안내가 남아 있다');
    assert.equal(await recreate(page).count(), 0, 'blur가 충돌 안내로 되돌리지 않았다');
    assert.deepEqual(await counts(app), { nullWrites: before.nullWrites + 1, hashWrites: before.hashWrites }, 'blur 쓰기가 없다');

    // 2b) 실패 뒤 계속 입력하고 한글 조합이 끝나도(compositionend) 실패 안내가 저장 대기로 바뀌지 않고, 5초 재시도 시간이 지나도 사라지지 않는다
    await typeAtEnd(' B');
    await page.evaluate(() => document.querySelector('.ProseMirror')!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await page.waitForTimeout(6500);
    const text = await bar(page).innerText();
    assert.match(text, /저장 실패/, '입력·조합 뒤에도 실패 안내가 남아 있다');
    assert.doesNotMatch(text, /저장 대기/, '저장 대기로 바뀌지 않았다');
    assert.equal(await recreate(page).count(), 0, '충돌 안내로 되돌아가지 않았다');
    assert.deepEqual(await counts(app), { nullWrites: before.nullWrites + 1, hashWrites: before.hashWrites }, '추가 쓰기가 없다');
    assert.equal(await exists(path), false);

    // 3) [본문 복사]: 누른 순간의 본문 글자 (저장이 아님)
    await setAuto(page, 'ok');
    await copyButton(page).click();
    await bar(page).locator('.copy-note').getByText('본문 글자만 복사했습니다 (저장된 것은 아닙니다)').waitFor();
    assert.deepEqual(await texts(page), ['Alpha text A D B']);
    assert.equal(await exists(path), false, '복사는 파일을 만들지 않는다');

    // 4) [다시 저장]은 이미 없는 파일의 옛 해시로 쓰므로 충돌 안내로 돌아온다(덮어쓰지 않고 파일도 만들지 않는다). 거기서 다시 만들기를 성공시킨다
    await setFail(app, false);
    await bar(page).getByRole('button', { name: '다시 저장' }).click();
    await recreate(page).waitFor({ timeout: 15_000 });
    assert.equal(await exists(path), false, '충돌 상태에서 파일은 여전히 없다');
    assert.equal(await editor(page).getByText('Alpha text A D B', { exact: true }).count(), 1, '입력 보존');
    await recreate(page).click();
    await bar(page).getByText('저장됨', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await readFile(path, 'utf8'), ONE.replace('Alpha text', 'Alpha text A D B'), '최신 본문이 envelope과 함께 만들어졌다');

    // 5) 정상 상태의 blur 저장은 그대로다: 1.5초 자동 저장보다 먼저 blur가 저장한다
    await typeAtEnd(' Z');
    await page.evaluate(() => void window.dispatchEvent(new Event('blur')));
    for (let n = 0; n < 32 && !(await readFile(path, 'utf8')).includes('Alpha text A D B Z'); n++) await page.waitForTimeout(25);
    assert.equal((await readFile(path, 'utf8')).includes('Alpha text A D B Z'), true, 'blur가 1.5초 자동 저장보다 먼저 저장했다');
  } finally {
    await closeWindow(app);
  }
});
