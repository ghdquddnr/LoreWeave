// 긴 화를 스크롤한 채 외부 수정 충돌이 나도 안내의 복구 버튼이 원고 글자에 덮이지 않고 눌린다. 확대와 무관하다 (100%와 150%). 실제 앱, 합성 원고.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const BODY = '# 첫 화\n\n' + Array.from({ length: 80 }, (_, i) => `합성 본문 ${i}번째 줄입니다.`).join('\n') + '\n';

/** 배너 버튼 중 가운데 좌표를 눌러도 자기 자신이 아닌 것 (원고에 덮였거나 창 밖) */
const covered = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.conflict button')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) !== el;
      })
      .map((el) => el.textContent),
  );

test('긴 화를 스크롤한 채 충돌이 나도 복구 버튼이 보이고 좌표 클릭으로 눌린다 (100%·150%)', { timeout: 120_000 }, async () => {
  const dir = await tempDir('banner');
  await mkdir(join(dir, 'chapters'));
  const file = join(dir, 'chapters', '001.md');
  await writeFile(file, BODY);
  const { app, page } = await launch(await tempDir('banner-userdata'));
  try {
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').getByText('합성 본문 0번째').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 내 글');
    await writeFile(file, BODY.replace('0번째', '바깥에서 고친'));
    await page.locator('.conflict').waitFor({ timeout: 10_000 });
    const scroll = () => page.evaluate(() => void (document.querySelector('.editor-pane')!.scrollTop = 600));
    for (const zoom of [1, 1.5]) {
      await app.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(zoom), zoom);
      await page.waitForTimeout(300);
      await scroll();
      assert.ok((await page.evaluate(() => document.querySelector('.editor-pane')!.scrollTop)) > 100, '스크롤된 상태');
      assert.deepEqual(await covered(page), [], `${zoom}배: 덮인 버튼`);
    }
    const box = (await page.getByRole('button', { name: '차이 보기' }).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.diff').waitFor({ state: 'attached', timeout: 3000 });
    assert.match(await readFile(file, 'utf8'), /바깥에서 고친/, '누르기 전에는 디스크 불변');

    // 삭제 충돌의 [내 것으로 다시 만들기]도 같은 배너다
    await rm(file);
    await page.getByRole('button', { name: '내 것으로 다시 만들기' }).waitFor({ state: 'attached', timeout: 10_000 });
    await scroll();
    assert.deepEqual(await covered(page), [], '삭제 충돌: 덮인 버튼');
    const recreate = (await page.getByRole('button', { name: '내 것으로 다시 만들기' }).boundingBox())!;
    await page.mouse.click(recreate.x + recreate.width / 2, recreate.y + recreate.height / 2);
    await page.locator('.conflict').waitFor({ state: 'detached', timeout: 10_000 });
    // 배너는 저장을 시작할 때 사라진다: 파일이 다시 생길 때까지 기다린다
    let saved = '';
    for (let i = 0; i < 100 && !saved; i++) {
      saved = await readFile(file, 'utf8').catch(() => '');
      if (!saved) await page.waitForTimeout(50);
    }
    assert.match(saved, /0번째 줄입니다\. 내 글/);
  } finally {
    await closeWindow(app);
  }
});
