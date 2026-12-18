// 패키지 시작 장벽(tests/e2e/packaged-barrier.ts)의 합성 대역 회귀. Electron은 띄우지 않는다:
// 실행본 자리에 `node --inspect-brk`로 도는 대역 스크립트를 두고, 대역의 첫 문장이 남기는 표지 파일로 "제품 main이 실행됐는가"를 본다.
// 확인하는 것은 장벽의 재개/거절 순서와 실제 V8 inspector의 동작까지다. electron.exe에서 첫 정지 위치가 같은지는 이 검사로 알 수 없다.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchBarriered } from '../e2e/packaged-barrier.ts';

const temp = (prefix: string) => mkdtemp(join(tmpdir(), `loreweave-barrier-${prefix}-`));

/** 대역 실행본: 첫 문장이 표지를 남기고 스스로 끝난다. 'electron' 모듈은 --user-data-dir 값을 돌려주는 대역이다 */
async function standIn(options: { brokenElectron?: boolean } = {}) {
  const dir = await temp('standin');
  const marker = join(dir, 'product-main-ran');
  const script = join(dir, 'main.cjs');
  // abort로 즉시 끝낸다: 이 Windows에서 관측하니 inspector가 연결된 node는 process.exit·자기 kill 뒤에도 "debugger 연결이 끊기길" 기다려 남았다
  await writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.abort();\n`);
  await mkdir(join(dir, 'node_modules', 'electron'), { recursive: true });
  await writeFile(
    join(dir, 'node_modules', 'electron', 'index.js'),
    options.brokenElectron
      ? "throw new Error('대역: electron을 읽을 수 없다');\n"
      : "const arg = process.argv.find((a) => a.startsWith('--user-data-dir='));\nmodule.exports = { app: { getPath: () => arg.slice('--user-data-dir='.length), getName: () => 'stand-in', isPackaged: false, whenReady: () => new Promise(() => {}) } };\n",
  );
  const calls: { pid: number | undefined }[] = [];
  // node는 --inspect-brk가 스크립트 앞에 있어야 한다. 나머지 인자는 장벽이 준 그대로 스크립트에 간다
  const spawnApp = ((_exe: string, args: string[], spawnOptions: object) => {
    const inspect = args.find((a) => a.startsWith('--inspect-brk='))!;
    const child = spawn(process.execPath, [inspect, script, ...args.filter((a) => a !== inspect)], spawnOptions);
    calls.push({ pid: child.pid });
    return child;
  }) as unknown as typeof spawn;
  return { marker, spawnApp, calls };
}

const alive = (pid: number | undefined) => {
  try {
    process.kill(pid!, 0);
    return true;
  } catch {
    return false;
  }
};

test('장벽 대조군: 인자와 기대값이 같으면 재개되어 대역 main이 실행된다 (표지 파일이 실행을 잡아낸다)', { timeout: 60_000 }, async () => {
  const { marker, spawnApp, calls } = await standIn();
  const userData = await temp('userdata 한글 (괄호)');
  // 대역에는 DevTools 포트와 창이 없으므로 재개 뒤의 창 연결 단계에서 끝난다
  await assert.rejects(launchBarriered('stand-in.exe', userData, userData, {}, spawnApp), /DevTools 포트가 열리기 전에 종료했다/);
  assert.equal(existsSync(marker), true, '재개된 대역 main이 실행됐다');
  assert.equal(alive(calls[0]!.pid), false);
});

test('장벽 거절: 인자 A와 기대값 B가 다르면 main을 재개하지 않고 그 프로세스를 끝낸다', { timeout: 60_000 }, async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { marker, spawnApp, calls } = await standIn();
    const actual = await temp('neg-actual');
    const expected = await temp('neg-expected');
    const result = await launchBarriered('stand-in.exe', actual, expected, {}, spawnApp);
    assert.equal(result.refused, true);
    assert.equal(alive(calls[0]!.pid), false, '대역 프로세스가 끝났다');
    assert.equal(existsSync(marker), false, `대역 main이 실행되지 않았다 (${attempt + 1}번째)`);
  }
});

test('장벽 확인 실패: 실제 userData를 읽지 못하면 main을 재개하지 않고 그 프로세스를 끝낸다', { timeout: 60_000 }, async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { marker, spawnApp, calls } = await standIn({ brokenElectron: true });
    const userData = await temp('userdata');
    await assert.rejects(launchBarriered('stand-in.exe', userData, userData, {}, spawnApp), /장벽이 실제 userData를 읽지 못했다/);
    assert.equal(alive(calls[0]!.pid), false, '대역 프로세스가 끝났다');
    assert.equal(existsSync(marker), false, `대역 main이 실행되지 않았다 (${attempt + 1}번째)`);
  }
});

test('장벽 실행 전 검사: userData 인자나 기대값이 임시 폴더 안이 아니면 실행본을 띄우지 않는다', { timeout: 60_000 }, async () => {
  const { spawnApp, calls } = await standIn();
  const inside = await temp('userdata');
  const outside = process.cwd(); // 임시 폴더 밖의 해롭지 않은 경로 (실제 프로필 경로는 쓰지 않는다)
  for (const [actual, expected] of [[outside, inside], [inside, outside], ['relative-userdata', inside]] as const) {
    await assert.rejects(launchBarriered('stand-in.exe', actual, expected, {}, spawnApp), /userData는/);
  }
  assert.equal(calls.length, 0, '아무 프로세스도 띄우지 않았다');
});

test('장벽 환경: 호스트의 NODE_OPTIONS를 물려주지 않는다 (제품 main보다 먼저 도는 preload를 막는다)', { timeout: 60_000 }, async () => {
  const { spawnApp } = await standIn();
  const dir = await temp('preload');
  const preloaded = join(dir, 'preload-ran');
  const preload = join(dir, 'preload.cjs');
  await writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(preloaded)}, 'ran');\n`);
  const actual = await temp('neg-actual');
  const expected = await temp('neg-expected');
  const before = process.env['NODE_OPTIONS'];
  process.env['NODE_OPTIONS'] = `--require "${preload.replaceAll('\\', '/')}"`;
  try {
    assert.equal((await launchBarriered('stand-in.exe', actual, expected, {}, spawnApp)).refused, true);
  } finally {
    if (before === undefined) delete process.env['NODE_OPTIONS'];
    else process.env['NODE_OPTIONS'] = before;
  }
  assert.equal(existsSync(preloaded), false, '상속된 preload가 실행되지 않았다');
});
