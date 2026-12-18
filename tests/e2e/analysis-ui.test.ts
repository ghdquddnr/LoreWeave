// AI 분석 화면 (M3-PLAN 1·5절): 설정 → 동의 → 분석 → 사실 패널 → 인용으로 이동. 가짜 OpenAI 서버를 쓴다.

import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startFakeOpenAi, type FakeOpenAi } from './fake-openai.ts';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

const M0A = join(__dirname, '../../spikes/m0a-ai-feasibility/benchmark/chapters');
let fake: FakeOpenAi;
let project: string;

before(async () => {
  fake = await startFakeOpenAi((user) =>
    user.includes('n="1"')
      ? {
          summary: '민수와 성진이 대학에 입학한다.',
          entities: [{ name: '김민수', aliases: ['민수'] }],
          facts: [
            { entity: '김민수', predicate: '나이', value: '스무 살', quote: '둘 다 스무 살이었다.' },
            { entity: '김정호', predicate: '직업', value: '공장 운영', quote: "김정호는 수원에서 '대성정밀'이라는 자동차 부품 공장을 25년째 운영하고 있었다." },
          ],
        }
      : { summary: '요약', entities: [], facts: [] },
  );
  project = await tempDir('analysis-ui');
  await mkdir(join(project, 'chapters'));
  for (const n of ['01', '02', '03']) await copyFile(join(M0A, `ch${n}.md`), join(project, 'chapters', `0${n}.md`));
});

after(async () => {
  await fake.close();
});

test('설정에서 키 저장 → 동의 → 이 화 분석 → 사실 패널 → 인용을 누르면 그 문장이 선택된다', async () => {
  const { app, page } = await launch(await tempDir('ud-ui'), { OPENAI_BASE_URL: fake.baseUrl });
  try {
    await stubFolderDialog(app, project);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').waitFor();
    const facts = page.getByRole('complementary', { name: 'AI가 찾은 사실' });
    await facts.getByText('아직 분석하지 않은 화입니다').waitFor();

    // 키 없이 분석하면 설정이 열린다
    await page.getByRole('button', { name: '이 화 분석' }).click();
    const settings = page.getByRole('dialog', { name: '환경설정' });
    await settings.getByRole('textbox', { name: 'API 키' }).fill('sk-ui-test');
    await settings.getByRole('button', { name: '저장' }).click();
    await settings.getByText('저장됨 (암호화해 이 컴퓨터에만 보관)').waitFor();
    assert.equal(await settings.getByRole('textbox', { name: 'API 키' }).inputValue(), '');
    await settings.getByRole('button', { name: '연결 확인' }).click();
    await settings.getByText(/연결됨/).waitFor();
    await settings.getByRole('button', { name: '닫기' }).click();

    await page.getByRole('button', { name: '이 화 분석' }).click();
    // 동의와 비용 확인은 한 창이다 (이 사용자 데이터에서는 처음이라 동의도 함께 받는다)
    const confirm1 = page.getByRole('dialog', { name: 'AI 실행 확인' });
    await confirm1.getByText('이 화를 분석할까요?').waitFor();
    await confirm1.getByText(/예상 비용\s*약 \$0\.0\d+/).waitFor();
    await confirm1.getByText('원고가 OpenAI로 전송됩니다.').waitFor();
    await confirm1.getByRole('button', { name: '동의하고 실행' }).click();
    await facts.getByRole('heading', { name: '김민수' }).waitFor();
    await facts.getByText('나이: 스무 살').waitFor();
    await page.getByRole('navigation', { name: '화 목록' }).getByLabel('AI 분석됨').waitFor();

    await facts.getByRole('button', { name: '“둘 다 스무 살이었다.”' }).click();
    await page.waitForFunction(() => window.getSelection()?.toString() === '둘 다 스무 살이었다.', null, { timeout: 3000 });
    await facts.getByRole('button', { name: /대성정밀/ }).click();
    await page.waitForFunction(() => window.getSelection()?.toString().includes('대성정밀'), null, { timeout: 3000 });
  } finally {
    await closeWindow(app);
  }
});

test('분석 뒤 고친 화는 "바뀜"으로 표시되고, 남은 화 분석은 예상 비용을 먼저 보여 준다', async () => {
  const { app, page } = await launch(await tempDir('ud-ui2'), { OPENAI_BASE_URL: fake.baseUrl });
  try {
    await stubFolderDialog(app, project);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').waitFor();
    await page.evaluate(() => window.loreweave.ai.setKey('sk-ui-test'));
    // 1화는 앞 테스트에서 분석됐다 (같은 프로젝트). 바깥에서 고친다
    await writeFile(join(project, 'chapters', '001.md'), '# 1화. 입학\n\n바뀐 본문\n');
    await page.getByRole('navigation', { name: '화 목록' }).getByLabel('AI 분석 뒤 바뀜').waitFor();

    await page.getByRole('button', { name: '남은 화 분석 (3)' }).click();
    // 동의와 비용 확인은 한 창이다: 이 사용자 데이터에서는 처음이라 동의도 함께 받는다
    const confirm = page.getByRole('dialog', { name: 'AI 실행 확인' });
    await confirm.getByText(/예상 비용\s*약 \$0\.0\d+/).waitFor();
    await confirm.getByText('화 3개의 본문').waitFor();
    const before = fake.requests.length;
    await confirm.getByRole('button', { name: '취소' }).click();
    assert.equal(fake.requests.length, before, '취소하면 아무것도 보내지 않는다');
    assert.equal((await page.evaluate(() => window.loreweave.ai.analysisStatus(1))).consent, false, '취소해도 동의는 저장되지 않는다');

    await page.getByRole('button', { name: '남은 화 분석 (3)' }).click();
    await page.getByRole('dialog', { name: 'AI 실행 확인' }).getByRole('button', { name: '동의하고 실행' }).click();
    await page.getByText(/화 3개 분석 · \$/).waitFor();
    await page.getByRole('button', { name: '남은 화 분석 (0)' }).waitFor();
  } finally {
    await closeWindow(app);
  }
});

test('부분 실패와 실행 중 취소: 저장한 화 수만 분석으로 세고, 응답 없이 끝난 요청은 비용에서 빠졌다고 알린다', { timeout: 90_000 }, async () => {
  let hang = false;
  let noUsage = false;
  // 001은 형식이 틀린 응답(200)으로 실패, 002는 성공. hang이면 응답하지 않는다
  const own = await startFakeOpenAi((user) => (hang ? new Promise(() => undefined) : user.includes('n="1"') && !noUsage ? {} : { summary: '요약', entities: [], facts: [] }), { omitUsage: () => noUsage });
  const dir = await tempDir('analysis-partial');
  await mkdir(join(dir, 'chapters'));
  for (const n of ['1', '2']) await writeFile(join(dir, 'chapters', `00${n}.md`), `# ${n}화\n\n본문 ${n}\n`);
  const { app, page } = await launch(await tempDir('ud-partial'), { OPENAI_BASE_URL: own.baseUrl });
  try {
    await stubFolderDialog(app, dir);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').waitFor();
    await page.evaluate(() => window.loreweave.ai.setKey('sk-partial'));
    const slot = page.locator('.analysis');
    const confirm = page.getByRole('dialog', { name: 'AI 실행 확인' });
    await page.getByRole('button', { name: '남은 화 분석 (2)' }).click();
    await confirm.getByRole('button', { name: '동의하고 실행' }).click();
    await slot.getByRole('button', { name: '실패한 화 1개 다시 분석' }).waitFor();
    const partial = await slot.innerText();
    assert.match(partial, /화 1개 분석 · \$/, '저장한 화만 분석으로 센다');
    assert.match(partial, /실패 001\.md/);
    assert.doesNotMatch(partial, /비용을 모르는 채/, '응답을 받은 요청의 비용은 셌다');
    await page.getByRole('button', { name: '남은 화 분석 (1)' }).waitFor();

    // 다시 분석하다가 취소: 요청은 이미 나갔고 응답이 없어 비용을 알 수 없다
    hang = true;
    const sentBefore = own.requests.length;
    await slot.getByRole('button', { name: '실패한 화 1개 다시 분석' }).click();
    await confirm.getByRole('button', { name: '실행', exact: true }).click();
    for (let i = 0; i < 100 && own.requests.length === sentBefore; i += 1) await page.waitForTimeout(50);
    assert.equal(own.requests.length, sentBefore + 1, '요청이 서버에 도착했다');
    await slot.getByRole('button', { name: '취소', exact: true }).click();
    await slot.getByText(/멈춤: /).waitFor({ timeout: 10_000 });
    const cancelled = await slot.innerText();
    assert.match(cancelled, /화 0개 분석 · \$0\.0000/);
    assert.match(cancelled, /비용을 모르는 채 끝난 요청 1건\(자동 재시도는 따로 세지 않음\)은 이 금액에 없습니다\. 청구될 수 있으니/);
    // 취소한 화는 [실패한 화 다시 분석]이 아니라 [남은 화 분석]으로 다시 시킨다
    await page.getByRole('button', { name: '남은 화 분석 (1)' }).waitFor();
    assert.equal(await slot.getByRole('button', { name: /^실패한 화/ }).count(), 0);

    // 사용량 없는 정상 응답: 결과는 저장하고, 0원이 아니라 비용을 모른다고 알린다
    hang = false;
    noUsage = true;
    await page.getByRole('button', { name: '남은 화 분석 (1)' }).click();
    await confirm.getByRole('button', { name: '실행', exact: true }).click();
    await slot.getByText(/화 1개 분석 · \$0\.0000 · 비용을 모르는 채 끝난 요청 1건/).waitFor();
    await page.getByRole('button', { name: '남은 화 분석 (0)' }).waitFor();
  } finally {
    await closeWindow(app);
    await own.close();
  }
});
