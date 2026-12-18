// 패키지 smoke의 합성 개발 서버(tests/e2e/package-launch.ts) 수명: 검사가 어떻게 끝나든 loopback 서버가 남지 않아야 한다. Electron은 띄우지 않는다.

import assert from 'node:assert/strict';
import { createConnection, type Socket } from 'node:net';
import { test } from 'node:test';
import { withSyntheticDevServer } from '../e2e/package-launch.ts';

/** url의 포트에 새로 연결해 본다: 서버가 닫혔으면 'ECONNREFUSED', 아직 듣고 있으면 'listening' (fetch는 연결을 재사용해 결과가 흐려진다) */
const portState = (url: string) =>
  new Promise<string>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
    socket.once('connect', () => {
      socket.destroy();
      resolve('listening');
    });
    socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  });

test('합성 개발 서버: 검사가 성공하면 결과를 돌려주고 서버를 닫는다', { timeout: 20_000 }, async () => {
  let url = '';
  const result = await withSyntheticDevServer(async (server) => {
    url = server.url;
    assert.deepEqual(server.requests, [], '준비 확인 요청은 세지 않는다');
    assert.match(await (await fetch(url)).text(), /SYNTHETIC DEV SERVER/);
    assert.deepEqual(server.requests, ['GET /index.html'], '받은 요청을 기록한다');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(await portState(url), 'ECONNREFUSED');
});

// smoke의 개발 서버 차단 검사가 끝날 수 있는 실패 모양들
const failures: [string, () => Promise<never>][] = [
  ['장벽 실행이 던짐', () => Promise.reject(new Error('장벽 실행 실패'))],
  [
    '장벽 거절 (단언 실패)',
    async () => {
      const launched: { refused: boolean } = { refused: true };
      assert.ok(!launched.refused, '장벽을 통과해야 한다');
      throw new Error('여기에 오면 안 된다');
    },
  ],
  [
    '검사 뒤 앱 close가 던짐',
    async () => {
      try {
        throw new Error('검사 실패');
      } finally {
        await Promise.reject(new Error('close 실패'));
      }
    },
  ],
];

for (const [name, fail] of failures) {
  test(`합성 개발 서버: ${name} → 원래 오류를 그대로 전달하고 서버를 닫는다`, { timeout: 20_000 }, async () => {
    let url = '';
    let thrown: unknown;
    await assert.rejects(
      withSyntheticDevServer(async (server) => {
        url = server.url;
        return fail().catch((e: unknown) => {
          thrown = e;
          throw e;
        });
      }),
      (e) => e === thrown,
    );
    assert.equal(await portState(url), 'ECONNREFUSED');
  });
}

test('합성 개발 서버: 요청 없이 열린 연결이 남아 있어도(끝나지 않은 앱) 기다리지 않고 닫는다', { timeout: 20_000 }, async () => {
  let url = '';
  let held: Socket | undefined;
  try {
    const run = withSyntheticDevServer(async (server) => {
      url = server.url;
      held = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
      held.on('error', () => undefined); // 서버가 끊는 것은 기대한 일이다
      await new Promise<void>((resolve) => held!.once('connect', () => resolve()));
      throw new Error('앱이 남은 채 실패');
    }).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([run, new Promise<string>((resolve) => (timer = setTimeout(() => resolve('3초 안에 끝나지 않음'), 3_000)))]);
    clearTimeout(timer);
    assert.equal(outcome, '앱이 남은 채 실패');
    assert.equal(await portState(url), 'ECONNREFUSED');
  } finally {
    held?.destroy(); // RED에서도 서버가 닫혀 시험 프로세스가 끝나게 한다
  }
});
