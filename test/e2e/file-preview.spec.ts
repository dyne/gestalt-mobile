/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';

function silentWav(): Buffer {
  const samples = 8000;
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}

for (const width of [390, 1280]) {
  test(`chat and Markdown links play media and download files at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await mockAuthenticatedStatus(page);
    const fixture = new ChatRelayFixture(page);
    await fixture.install([
      {
        id: 's',
        state: 'ready',
        threadId: 't',
        workspaceId: 'w',
        workspacePath: '/workspace',
        profile: 'default',
        activeTurnId: null,
        pendingInteractions: [],
      },
    ]);
    fixture.snapshot(
      's',
      chatSnapshot({
        items: [
          {
            id: 'assets',
            kind: 'agent',
            turnId: 't',
            phase: 'final_answer',
            text: '[Play video](clips/clip.webm) · [Get archive](out/archive.zip) · [Open notes](docs/README.md)',
            occurredAt: Date.now(),
          },
        ],
      }),
    );
    const video = await readFile(new URL('../fixtures/media/clip.webm', import.meta.url));
    const audio = silentWav();
    const archive = Buffer.from([0x50, 0x4b, 3, 4, 0, 1, 255]);
    let downloadRequests = 0;
    await page.route('**/api/sessions/s/files/preview?**', (route) => {
      const query = new URL(route.request().url()).searchParams;
      const path = posix.normalize(query.get('path') ?? '');
      const content = query.get('content');
      if (content === 'media') {
        return route.fulfill({
          contentType: path.endsWith('.wav') ? 'audio/wav' : 'video/webm',
          body: path.endsWith('.wav') ? audio : video,
        });
      }
      if (content === 'download') {
        downloadRequests++;
        const headers = { 'content-disposition': `attachment; filename="${posix.basename(path)}"` };
        if (route.request().method() === 'HEAD') return route.fulfill({ status: 200, headers });
        return route.fulfill({ contentType: 'application/octet-stream', headers, body: archive });
      }
      if (path === 'docs/README.md') {
        const text =
          '# Audio notes\n\n[Play audio](../audio/tone.wav) · [Get bundle](../out/bundle.tar.gz)';
        return route.fulfill({ json: { kind: 'file', path, content: text, size: text.length } });
      }
      if (/\.(webm|wav)$/.test(path)) {
        const media = path.endsWith('.wav')
          ? { mediaType: 'audio/wav', size: audio.length }
          : { mediaType: 'video/webm', size: video.length };
        return route.fulfill({ json: { kind: 'media', path, ...media } });
      }
      return route.fulfill({ json: { kind: 'download', path, size: archive.length } });
    });

    await page.goto('/');
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await page.getByRole('link', { name: 'Play video' }).click();
    const clip = page.getByRole('dialog', { name: 'clip.webm' });
    const videoPlayer = clip.locator('video[controls]');
    await expect(videoPlayer).toBeVisible();
    await expect
      .poll(() => videoPlayer.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(0);
    await expect
      .poll(() => clip.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth))
      .toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`native-media-${width}.png`) });
    await clip.getByRole('button', { name: 'Close file preview' }).click();

    const downloadFrom = async (label: string, filename: string) => {
      const before = downloadRequests;
      await page.getByRole('link', { name: label }).click();
      const archivePreview = page.getByRole('dialog', { name: filename });
      await expect(
        archivePreview.getByText(`${archive.length} bytes`, { exact: true }),
      ).toBeVisible();
      expect(downloadRequests).toBe(before);
      const pending = page.waitForEvent('download');
      await archivePreview.getByRole('button', { name: 'Download file' }).click();
      const download = await pending;
      expect(download.suggestedFilename()).toBe(filename);
      expect(new URL(download.url()).searchParams.get('content')).toBe('download');
    };
    await downloadFrom('Get archive', 'archive.zip');
    await page.getByRole('button', { name: 'Close file preview' }).click();
    await page.getByRole('link', { name: 'Open notes' }).click();
    const notes = page.getByRole('dialog', { name: 'README.md' });
    await downloadFrom('Get bundle', 'bundle.tar.gz');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(notes.getByRole('heading', { name: 'Audio notes' })).toBeVisible();
    await notes.getByRole('link', { name: 'Play audio' }).click();
    const tone = page.getByRole('dialog', { name: 'tone.wav' });
    const audioPlayer = tone.locator('audio[controls]');
    await expect(audioPlayer).toBeVisible();
    await expect
      .poll(() => audioPlayer.evaluate((player: HTMLAudioElement) => player.currentTime))
      .toBeGreaterThan(0);
    await tone.getByRole('button', { name: 'Back' }).click();
    await expect(notes.getByRole('heading', { name: 'Audio notes' })).toBeVisible();
  });
}

for (const width of [390, 1280]) {
  test(`plan Notes opens shared previews and file trees at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await mockAuthenticatedStatus(page);
    const planName = 'repo/.gestalt/plans/roadmap.org';
    const requests: string[] = [];
    const referenceChecks: string[][] = [];
    let releaseChecks = () => {};
    const checkGate = new Promise<void>((resolve) => {
      releaseChecks = resolve;
    });
    await page.route('**/api/bootstrap', (route) =>
      route.fulfill({
        json: {
          workspaces: [
            { id: 'root', name: '/', relativePath: '.', isGitRepository: false, children: [] },
          ],
          profiles: [],
          sessions: [],
        },
      }),
    );
    await page.route('**/api/sessions/recent-threads', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/sessions', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/skill-profiles', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/api/workspaces/root/plans', (route) =>
      route.fulfill({ json: [{ planName, title: 'Preview roadmap', previewAvailable: false }] }),
    );
    await page.route(`**/api/workspaces/root/plans/${encodeURIComponent(planName)}`, (route) =>
      route.fulfill({
        json: {
          kind: 'org-source',
          planName,
          title: 'Preview roadmap',
          source:
            '#+TITLE: Preview roadmap\n* TODO Read files\n- Notes :: Read [[file:docs/README.md][docs/README.md]]\n  Then =config.json=\n  Browse =docs=\n  Missing =missing.txt=',
        },
      }),
    );
    await page.route('**/api/workspaces/root/files/references', async (route) => {
      const paths = (route.request().postDataJSON() as { paths: string[] }).paths;
      referenceChecks.push(paths);
      await checkGate;
      return route.fulfill({
        json: { paths: paths.filter((path) => path !== 'repo/missing.txt') },
      });
    });
    await page.route('**/api/workspaces/root/files/preview?**', (route) => {
      const path = new URL(route.request().url()).searchParams.get('path') ?? '';
      requests.push(path);
      if (path === 'repo/missing.txt')
        return route.fulfill({ status: 404, json: { code: 'FILE_PREVIEW_NOT_FOUND' } });
      return route.fulfill({
        json:
          path === 'repo/docs'
            ? { kind: 'directory', path }
            : {
                kind: 'file',
                path,
                size: 70,
                content: path.endsWith('.json')
                  ? '{"count":2,"enabled":true}'
                  : '# Project notes\n\n- First item\n- **Second item**\n\n[Config](../config.json)\n<script>window.previewUnsafe = true</script>',
              },
      });
    });
    await page.route('**/api/workspaces/root/files?**', (route) => {
      const directory = new URL(route.request().url()).searchParams.get('directory') ?? '';
      return route.fulfill({
        json: {
          directory,
          entries:
            directory === 'repo/docs'
              ? [
                  { name: 'nested', path: 'repo/docs/nested', kind: 'directory' },
                  { name: 'README.md', path: 'repo/docs/README.md', kind: 'file' },
                ]
              : [{ name: 'extra.json', path: 'repo/docs/nested/extra.json', kind: 'file' }],
        },
      });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await page.getByRole('button', { name: 'Open Preview roadmap' }).click();
    const notes = page.locator('.descriptions .notes').filter({ hasText: /^Read docs/ });
    await expect(notes).toBeVisible();
    await expect(notes.getByRole('link')).toHaveCount(0);
    expect(requests).toHaveLength(0);
    releaseChecks();
    await expect(notes).toHaveCSS('white-space', 'pre-wrap');
    await expect(notes).toContainText('Read docs/README.md\nThen config.json');
    await page.getByRole('link', { name: 'docs/README.md', exact: true }).click();
    let viewer = page.getByRole('dialog', { name: 'README.md' });
    await expect(viewer.getByRole('heading', { name: 'Project notes' })).toBeVisible();
    await expect(viewer.getByRole('listitem')).toHaveCount(2);
    expect(
      await page.evaluate(() => (window as Window & { previewUnsafe?: boolean }).previewUnsafe),
    ).toBeUndefined();
    await viewer.getByRole('link', { name: 'Config' }).click();
    viewer = page.getByRole('dialog', { name: 'config.json' });
    await expect(viewer.getByLabel('JSON contents')).toContainText('"count": 2');
    await viewer.getByRole('button', { name: 'Show source' }).click();
    await expect(viewer.locator('pre')).toHaveText('{"count":2,"enabled":true}');
    await viewer.getByRole('button', { name: 'Close file preview' }).click();
    await expect(page.getByRole('link', { name: 'docs/README.md', exact: true })).toBeFocused();
    await page.getByRole('link', { name: 'docs', exact: true }).click();
    viewer = page.getByRole('dialog', { name: 'docs', exact: true });
    await viewer.getByRole('treeitem', { name: /nested/ }).click();
    await expect(viewer.getByRole('treeitem', { name: /extra.json/ })).toBeVisible();
    await viewer.getByRole('treeitem', { name: /extra.json/ }).click();
    viewer = page.getByRole('dialog', { name: 'extra.json' });
    await expect(viewer.getByLabel('JSON contents')).toContainText('"count": 2');
    await viewer.getByRole('button', { name: 'Back', exact: true }).click();
    viewer = page.getByRole('dialog', { name: 'docs', exact: true });
    await expect(viewer.getByRole('treeitem', { name: /README.md/ })).toBeVisible();
    await expect.poll(() => viewer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`file-preview-${width}.png`) });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('link', { name: 'docs', exact: true })).toBeFocused();
    await expect(page.getByRole('link', { name: 'missing.txt' })).toHaveCount(0);
    await expect(notes).toContainText('Missing missing.txt');
    expect(requests).not.toContain('repo/missing.txt');
    expect(referenceChecks).toHaveLength(1);
    expect(referenceChecks[0]).toContain('repo/docs/README.md');
    expect(requests).toContain('repo/docs/README.md');
  });
}
