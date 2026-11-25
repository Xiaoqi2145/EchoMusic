import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const require = createRequire(import.meta.url);
const { parse, compileScript } = require('vue/compiler-sfc');

test('version info requires five intentional clicks and leaves a cooldown', (t) => {
  const source = readFileSync(
    new URL('../src/renderer/views/settings/components/AboutSettingsSection.vue', import.meta.url),
    'utf8',
  );
  const code = transformSync(
    compileScript(parse(source).descriptor, { id: 'vip-version-toggle' }).content,
    { loader: 'ts', format: 'cjs' },
  ).code;
  const timers = new Map();
  const setting = {
    vipClaimEnabled: false,
    setVipClaimEnabled(value) {
      this.vipClaimEnabled = value;
    },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      if (name === 'vue') {
        return {
          ...vue,
          onUnmounted(fn) {
            timers.set(-1, fn);
          },
        };
      }
      if (name === '@/stores/setting') return { useSettingStore: () => setting };
      return {};
    },
    module,
    module.exports,
  );
  const scope = vue.effectScope();
  const view = scope.run(() => module.exports.default.setup({}, { expose() {} }));
  t.after(() => scope.stop());
  for (let index = 0; index < 4; index++) view.handleVersionClick();
  assert.equal(setting.vipClaimEnabled, false);
  view.handleVersionClick();
  assert.equal(setting.vipClaimEnabled, true);
  timers.forEach((fn) => fn());
});

test('the experimental auto VIP switch is hidden until the feature is enabled', () => {
  const source = readFileSync(
    new URL(
      '../src/renderer/views/settings/components/ExperimentalSettingsSection.vue',
      import.meta.url,
    ),
    'utf8',
  );
  const code = transformSync(
    compileScript(parse(source).descriptor, { id: 'vip-settings-section' }).content,
    { loader: 'ts', format: 'cjs' },
  ).code;
  const scope = vue.effectScope();
  const setting = vue.reactive({ vipClaimEnabled: false, autoReceiveVip: false });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      if (name === 'vue') return vue;
      if (name === '@/stores/setting') return { useSettingStore: () => setting };
      if (name === '@/stores/user') return { useUserStore: () => ({ info: null }) };
      if (name === '@/stores/device') return { useDeviceStore: () => ({ info: null }) };
      if (name === '@/stores/toast') return { useToastStore: () => ({}) };
      if (name === '@vueuse/core') return { useClipboard: () => ({ copy: async () => {} }) };
      return {};
    },
    module,
    module.exports,
    { electron: {}, setTimeout, clearTimeout },
  );
  const view = scope.run(() => module.exports.default.setup({}, { expose() {} }));
  assert.equal(view.vipClaimFeatureVisible.value, false);
  setting.vipClaimEnabled = true;
  assert.equal(view.vipClaimFeatureVisible.value, true);
  scope.stop();
});
