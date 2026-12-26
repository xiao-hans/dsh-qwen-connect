import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearSiteCatalogCache,
  loadSiteCatalogCache,
  resetSettingsStore,
  saveSiteCatalogCache,
} from '../../lib/settings-store.js';
import { createSiteCatalog } from '../../lib/maas-catalog.js';

function withTempDataDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qwen-catcache-'));
  const prev = process.env.QWEN_CONNECT_DATA_DIR;
  process.env.QWEN_CONNECT_DATA_DIR = dir;
  resetSettingsStore();
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.QWEN_CONNECT_DATA_DIR;
      else process.env.QWEN_CONNECT_DATA_DIR = prev;
      resetSettingsStore();
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('createSiteCatalog hydrates synchronously from disk cache, revalidates via SWR, and clears on reset', async () => {
  await withTempDataDir(async () => {
    const sampleModels = [
      { id: 'flash', displayName: '标准', format: 'anthropic/messages', isVl: true, supportsImages: true },
      { id: 'deepseek-flash', displayName: 'DeepSeek V4.1 Flash', format: 'openai/chat-completions', isVl: false },
    ];
    assert.equal(saveSiteCatalogCache('cn', { models: sampleModels, subtaskRouting: {}, fetchedAt: 1000 }), true);

    const persistence = {
      load: () => loadSiteCatalogCache('cn'),
      save: (snap) => saveSiteCatalogCache('cn', snap),
      clear: () => clearSiteCatalogCache('cn'),
    };

    let changedCount = 0;
    const cat = createSiteCatalog({
      siteId: 'cn',
      persistence,
      resolveAuth: async () => ({
        siteId: 'cn',
        endpoint: 'https://gateway.qwenwork.cn',
        token: 'tok-test',
        headers: { Authorization: 'Bearer tok-test' },
      }),
      fetchForEndpoint: () => async () =>
        new Response(
          JSON.stringify({
            schema_version: 2,
            catalog: [
              {
                key: 'flash',
                display_name: '标准',
                format: 'anthropic/messages',
                is_vl: true,
              },
              {
                key: 'deepseek-flash',
                display_name: 'DeepSeek V4.1 Flash',
                format: 'openai/chat-completions',
                is_vl: false,
              },
              {
                key: 'glm-5.3',
                display_name: 'GLM-5.3',
                format: 'openai/chat-completions',
                is_vl: false,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      onChanged: () => {
        changedCount += 1;
      },
      now: () => 5000,
    });

    // 1. Cold start: hydrated synchronously from disk with stale=true
    assert.equal(cat.hasLoaded(), true);
    assert.equal(cat.getModels().length, 2);
    assert.equal(cat.getMeta().source, 'cache');
    assert.equal(cat.getMeta().stale, true);

    // 2. SWR refresh updates from upstream, persists 3 models, emits onChanged once
    await cat.refresh(false);
    assert.equal(cat.getModels().length, 3);
    assert.equal(cat.getMeta().source, 'upstream');
    assert.equal(cat.getMeta().stale, false);
    assert.equal(changedCount, 1);
    assert.equal(loadSiteCatalogCache('cn')?.models.length, 3);

    // 3. reset() clears both memory and disk cache
    cat.reset();
    assert.equal(cat.hasLoaded(), false);
    assert.equal(loadSiteCatalogCache('cn'), null);
  });
});

test('createSiteCatalog hydration self-heals stale isVl:false cache entries while keeping text-only intact', async () => {
  await withTempDataDir(async () => {
    const staleModels = [
      { id: 'minimax-m4', displayName: 'MiniMax M4', format: 'anthropic/messages', isVl: false },
      { id: 'glm-5.3', displayName: 'GLM-5.3', format: 'openai/chat-completions', isVl: false },
    ];
    assert.equal(saveSiteCatalogCache('cn', { models: staleModels, subtaskRouting: {}, fetchedAt: 2000 }), true);

    const cat = createSiteCatalog({
      siteId: 'cn',
      persistence: {
        load: () => loadSiteCatalogCache('cn'),
        save: (snap) => saveSiteCatalogCache('cn', snap),
        clear: () => clearSiteCatalogCache('cn'),
      },
    });

    const models = cat.getModels();
    assert.equal(models.length, 2);
    const mm4 = models.find((m) => m.id === 'minimax-m4');
    const glm53 = models.find((m) => m.id === 'glm-5.3');
    assert.equal(mm4.isVl, true);
    assert.equal(mm4.supportsImages, true);
    assert.equal(mm4.supportsVideo, true);
    assert.deepEqual(mm4.inputModalities, ['text', 'image', 'video']);
    assert.equal(glm53.isVl, false);
    assert.equal(glm53.supportsImages, false);
    assert.deepEqual(glm53.inputModalities, ['text']);
  });
});
