// 패키지 실행본 e2e가 공유하는 합성 원고와 화면 도우미 (package-win-smoke / package-win-branded-smoke). 이 파일은 테스트가 아니다.
// 실행본을 띄우는 일은 packaged-barrier.ts만 한다 (제품 main 실행 전에 userData·argv를 확인한다).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from 'playwright';

/** 합성 loopback 개발 서버(127.0.0.1만)를 준비해 use에 넘긴다. 받은 요청을 기록하고 식별 가능한 HTML을 돌려준다. use가 어떻게 끝나든 남은 연결까지 끊고 닫는다 */
export async function withSyntheticDevServer<T>(use: (server: { url: string; requests: string[] }) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>SYNTHETIC DEV SERVER</title><body>SYNTHETIC DEV SERVER</body>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/index.html`;
    const probe = await fetch(url);
    await probe.text();
    assert.equal(probe.status, 200, '서버 준비 장벽: 앱 실행 전에 서버가 응답한다');
    requests.length = 0; // 준비 확인 요청은 세지 않는다
    return await use({ url, requests });
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections(); // 요청 없이 열린 연결이 남으면 close가 끝나지 않는다
    await closed;
  }
}

export const BOM = '﻿';
export const chapter = (id: string, title: string, body: string) => `${BOM}---\r\nid: ${id}\r\ntitle: ${title}\r\n---\r\n${body}\r\n`;
export const ONE = chapter('pk-1', '첫째 화', '포장 검사 본문 하나');
export const TWO = chapter('pk-2', '둘째 화', '포장 검사 이웃 본문');
export const editor = (page: Page) => page.locator('.ProseMirror');
export const chapterButton = (page: Page, title: string) => page.getByRole('navigation', { name: '화 목록' }).getByRole('button', { name: title });
