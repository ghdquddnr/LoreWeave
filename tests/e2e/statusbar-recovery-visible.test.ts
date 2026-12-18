// 저장에 실패하면 [다시 저장]·[본문 복사]·[기술 상세]가 창 안에 보이고 눌린다 (기본 창·좁은 창·2배 확대). 실제 앱, 합성 원고.
// locator.click은 overflow가 숨겨진 상태줄도 스크롤해 눌러 버리므로, 보이는 자리를 재고 그 좌표를 마우스로 누른다.
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const SIZES: [number, number, number][] = [
  [1280, 860, 1],
  [700, 600, 1],
  [500, 500, 1],
  [1280, 720, 2],
];
const NAMES = ['다시 저장', '본문 복사', '기술 상세'];

/** 화면에서 실제로 누를 수 있는 버튼 중심. 창 밖이거나 다른 것에 가려졌으면 null */
const centers = (page: Page) =>
  page.evaluate((names) => {
    const buttons = [...document.querySelectorAll<HTMLElement>('footer.statusbar button')];
    return names.map((name) => {
      const el = buttons.find((b) => b.textContent === name || (name === '기술 상세' && b.textContent === '상세 닫기'));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const inside = r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
      return inside && document.elementFromPoint(x, y) === el ? { x, y } : null;
    });
  }, NAMES);

test('저장 실패의 복구 버튼은 기본 창·좁은 창·확대에서 창 안에 보이고 눌린다', { timeout: 120_000 }, async () => {
  const dir = await tempDir('statusbar');
  await mkdir(join(dir, 'chapters'));
  const file = join(dir, 'chapters', '001.md');
  await writeFile(file, '# 첫 화\n\nalpha\n');
  const { app, page } = await launch(await tempDir('statusbar-userdata'));
  try {
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').getByText('alpha').click();
    const height = () => page.evaluate(() => document.querySelector('footer.statusbar')!.getBoundingClientRect().height);
    assert.equal(await height(), 26, '평소 상태줄 높이');
    await chmod(file, 0o444);
    await page.keyboard.press('End');
    await page.keyboard.type(' beta');
    await page.keyboard.press('Control+S');
    await page.locator('.save-error').waitFor();
    for (const [w, h, z] of SIZES) {
      await app.evaluate(
        ({ BrowserWindow }, [w, h, z]) => {
          const win = BrowserWindow.getAllWindows()[0]!;
          win.setContentSize(w!, h!);
          win.webContents.setZoomFactor(z!);
        },
        [w, h, z],
      );
      // 자동 재시도 중에는 버튼이 잠시 없다: 실패 안내가 다시 보일 때 잰다
      await page.waitForTimeout(300);
      await page.locator('.save-error').waitFor();
      const found = await centers(page);
      const size = `${w}x${h}@${z}`;
      assert.deepEqual(NAMES.filter((_, i) => !found[i]), [], `${size}: 가려진 버튼`);
      const editorHeight = await page.evaluate(() => document.querySelector('.workspace')!.getBoundingClientRect().height);
      console.log(size, '상태줄', await height(), '편집 영역', editorHeight);
      // 기술 상세를 펼쳐도 상태줄의 버튼을 가리지 않는다
      await page.mouse.click(found[2]!.x, found[2]!.y);
      await page.locator('.tech-popover').waitFor();
      const open = await centers(page);
      assert.deepEqual(NAMES.filter((_, i) => !open[i]), [], `${size}: 상세를 펼친 뒤 가려진 버튼`);
      await page.mouse.click(open[2]!.x, open[2]!.y);
      await page.locator('.tech-popover').waitFor({ state: 'detached' });
    }
    // 원인을 없애고 보이는 [다시 저장]을 마우스로 누르면 저장된다
    await chmod(file, 0o666);
    await page.locator('.save-error').waitFor();
    const retry = (await centers(page))[0]!;
    await page.mouse.click(retry.x, retry.y);
    await page.getByRole('status').getByText('저장됨', { exact: true }).waitFor({ timeout: 10_000 });
    assert.match(await readFile(file, 'utf8'), /alpha beta/);
    assert.equal(await height(), 26, '저장 뒤 상태줄 높이');
  } finally {
    await chmod(file, 0o666);
    await closeWindow(app);
  }
});
