// 전송 대상: 확인 창은 OpenAI로 보낸다고 말하므로, 주변 OPENAI_* 환경 변수가 대상·청구를 바꾸려 하면 연결 확인·분석·검사 모두 보내지 않는다 (ai-client.ts).
// 합성 원고·합성 키. 모든 경우에 main의 fetch를 가로채 loopback 밖으로는 아무것도 나가지 않는다.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright';
import { startFakeOpenAi } from './fake-openai.ts';
import { closeWindow, launch, stubFolderDialog, tempDir } from './launch.ts';

for (const k of Object.keys(process.env)) if (/^OPENAI_/i.test(k)) delete process.env[k];

const CHAPTERS = ['# 1화\n\n민수는 스무 살이었다.\n', '# 2화\n\n두 달 뒤였다.\n'];
type G = typeof globalThis & { sent: string[] };

/** main의 fetch를 가로챈다: loopback은 그대로, 그 밖은 기록만 하고 합성 응답을 준다 (실제로 나가지 않는다) */
const trapFetch = (app: ElectronApplication) =>
  app.evaluate(() => {
    const g = globalThis as G;
    g.sent = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      g.sent.push(url);
      if (url.startsWith('http://127.0.0.1:')) return real(input, init);
      return new Response(JSON.stringify({ id: 'gpt-6-luna', object: 'model', created: 0, owned_by: 'openai' }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  });
const sent = (app: ElectronApplication) => app.evaluate(() => (globalThis as G).sent);
const connect = (page: Page) => page.evaluate(() => window.loreweave.ai.check());

async function withApp(env: Record<string, string>, work: (app: ElectronApplication, page: Page, files: string[]) => Promise<void>) {
  const project = await tempDir('env-override');
  await mkdir(join(project, 'chapters'));
  const files = CHAPTERS.map((_, i) => join(project, 'chapters', `00${i + 1}.md`));
  for (const [i, f] of files.entries()) await writeFile(f, CHAPTERS[i]!);
  const { app, page } = await launch(await tempDir('env-override-ud'), env);
  try {
    await trapFetch(app);
    await stubFolderDialog(app, project);
    await page.getByRole('button', { name: '원고 폴더 열기' }).click();
    await page.locator('.ProseMirror').waitFor();
    await page.evaluate(() => window.loreweave.ai.setKey('sk-env-override'));
    await work(app, page, files);
    for (const [i, f] of files.entries()) assert.equal(await readFile(f, 'utf8'), CHAPTERS[i], '원고는 그대로다');
  } finally {
    await closeWindow(app);
  }
}

/** 분석과 검사를 화면에서 실행해 거절 안내를 본다 */
async function refusesRuns(page: Page, name: string) {
  const slot = page.locator('.analysis');
  const confirm = page.getByRole('dialog', { name: 'AI 실행 확인' });
  await page.getByRole('button', { name: '이 화 분석' }).click();
  await confirm.getByRole('button', { name: '동의하고 실행' }).click();
  await slot.getByRole('alert').getByText(name, { exact: false }).waitFor();
  assert.match(await slot.getByRole('alert').innerText(), /OpenAI에 아무것도 보내지 않았습니다/);
  await page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: /^2화/ }).click();
  await page.getByRole('button', { name: '이 화 검사' }).click();
  await confirm.getByRole('button', { name: '실행', exact: true }).click();
  await slot.getByRole('alert').getByText(name, { exact: false }).waitFor();
}

test('환경 변수가 대상·청구를 바꾸려 하면 연결 확인·분석·검사 모두 아무것도 보내지 않는다 (조직·프로젝트·헤더·loopback이 아닌 주소)', { timeout: 200_000 }, async () => {
  const fake = await startFakeOpenAi(() => ({ summary: '요약', entities: [], facts: [] }));
  try {
    for (const [name, env] of [
      ['OPENAI_PROJECT_ID', { OPENAI_BASE_URL: fake.baseUrl, OPENAI_PROJECT_ID: 'proj_synthetic' }],
      ['OPENAI_ORG_ID', { OPENAI_ORG_ID: 'org_synthetic' }],
      ['OPENAI_CUSTOM_HEADERS', { OPENAI_CUSTOM_HEADERS: 'x-synthetic: 1' }],
      ['OPENAI_BASE_URL', { OPENAI_BASE_URL: 'http://proxy.invalid/v1' }],
    ] as const) {
      await withApp(env, async (app, page) => {
        const result = await connect(page);
        assert.equal(result.ok, false, name);
        assert.match(result.message ?? '', new RegExp(`아무것도 보내지 않았습니다.*${name}`), name);
        await refusesRuns(page, name);
        assert.deepEqual(await sent(app), [], `${name}: 요청 0`);
      });
    }
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});

test('배포 실행처럼 개발 실행이 아니면 loopback 주소도 거절하고, 환경 변수가 없으면 api.openai.com으로 보낸다', { timeout: 120_000 }, async () => {
  const fake = await startFakeOpenAi(() => ({ summary: '요약', entities: [], facts: [] }));
  try {
    await withApp({ OPENAI_BASE_URL: fake.baseUrl }, async (app, page) => {
      assert.equal((await connect(page)).ok, true, '개발 실행의 가짜 서버');
      // process.defaultApp은 읽기 전용이라 판정의 다른 반쪽(app.isPackaged)을 바꿔 배포 실행을 흉내 낸다. 폴더 실행본 자체를 띄운 검증은 아니다.
      assert.equal(await app.evaluate(({ app: a }) => (Object.defineProperty(a, 'isPackaged', { configurable: true, value: true }), a.isPackaged)), true);
      const before = (await sent(app)).length;
      const result = await connect(page);
      assert.equal(result.ok, false);
      assert.match(result.message ?? '', /OPENAI_BASE_URL/);
      assert.equal((await sent(app)).length, before);
    });
    await withApp({}, async (app, page) => {
      assert.equal((await connect(page)).ok, true);
      assert.deepEqual(await sent(app), ['https://api.openai.com/v1/models/gpt-6-luna'], '가로챈 요청이며 실제로 나가지 않았다');
    });
  } finally {
    await fake.close();
  }
});
