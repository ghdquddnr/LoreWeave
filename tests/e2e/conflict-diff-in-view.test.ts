// 긴 화를 스크롤한 채 [차이 보기]를 누르면 바뀐 줄이 화면 안에 열린다 (마우스·키보드, 100%와 확대 150%). 디스크와 화면의 글은 그대로다. 실제 앱, 합성 원고.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

// 40번째 줄을 바꾸고 그 앞 문단들을 길게 해서, 바뀐 줄이 비교 목록(36vh) 안에서도 밀리게 한다
const line = (i: number) => `합성 본문 ${i}번째 줄입니다.` + (i >= 37 && i < 40 ? ' 앞 문맥을 길게 채우는 합성 문장입니다.'.repeat(12) : '');
const BODY = '# 첫 화\n\n' + Array.from({ length: 80 }, (_, i) => line(i)).join('\n') + '\n';
const OUTSIDE = BODY.replace('40번째', '바깥에서 고친');

/** 요소의 가운데가 화면에 보이고 다른 것에 덮이지 않았다 (스크롤하지 않고 판정) */
const visible = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const el = document.querySelector(selector)!;
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }, selector);

test('스크롤한 채 [차이 보기]를 누르면 비교가 화면 안에 열리고 원고와 디스크는 그대로다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('diffview');
  await mkdir(join(dir, 'chapters'));
  const file = join(dir, 'chapters', '001.md');
  await writeFile(file, BODY);
  const { app, page } = await launch(await tempDir('diffview-userdata'));
  try {
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').getByText('합성 본문 40번째').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 내 글');
    await writeFile(file, OUTSIDE);
    await page.locator('.conflict').waitFor({ timeout: 10_000 });
    const open = page.getByRole('button', { name: '차이 보기' });
    const scroll = () => page.evaluate(() => void (document.querySelector('.editor-pane')!.scrollTop = 600));

    // 100%: 마우스. 추가 스크롤 없이 두 쪽의 바뀐 줄이 보인다
    await scroll();
    const box = (await open.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.diff .diff-add').waitFor({ state: 'attached' });
    assert.equal(await visible(page, '.diff .diff-del'), true, '100%: 내 화면에만 있는 줄');
    assert.equal(await visible(page, '.diff .diff-add'), true, '100%: 디스크에만 있는 줄');
    await page.getByRole('button', { name: '차이 닫기' }).click();

    // 150%: 키보드. 바뀐 줄이 보이고 포커스는 버튼에 남으며 Tab이 비교의 [다시 비교]로 간다
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1.5));
    await page.waitForTimeout(300);
    await scroll();
    await open.focus();
    await page.keyboard.press('Enter');
    await page.locator('.diff .diff-add').waitFor({ state: 'attached' });
    assert.equal(await visible(page, '.diff .diff-del'), true, '150%: 내 화면에만 있는 줄');
    assert.equal(await visible(page, '.diff .diff-add'), true, '150%: 디스크에만 있는 줄');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '차이 닫기');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '다시 비교');

    // 200%: 바뀐 줄을 보이려고 올린 뒤에도 Tab으로 옮긴 비교 버튼이 안내 뒤에 가리지 않는다
    await page.getByRole('button', { name: '차이 닫기' }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(2));
    await page.waitForTimeout(300);
    await scroll();
    await open.focus();
    await page.keyboard.press('Enter');
    await page.locator('.diff .diff-add').waitFor({ state: 'attached' });
    for (const [key, name] of [['Tab', '다시 비교'], ['Tab', '내 내용 복사'], ['Shift+Tab', '다시 비교']] as const) {
      await page.keyboard.press(key);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), name);
      assert.equal(await visible(page, '.compare button:focus'), true, `200%: 포커스된 [${name}]`);
    }

    assert.equal(await readFile(file, 'utf8'), OUTSIDE, '보기만으로는 디스크 불변');
    assert.match(await page.locator('.ProseMirror').innerText(), /40번째 줄입니다\. 내 글/);
    assert.equal(await page.locator('.conflict').count(), 1, '충돌은 그대로');
  } finally {
    await closeWindow(app);
  }
});
