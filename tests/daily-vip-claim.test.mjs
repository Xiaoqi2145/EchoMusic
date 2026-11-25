import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';

const require = createRequire(import.meta.url);
const { parse, compileScript } = require('vue/compiler-sfc');

const compileSfc = (file, id) => {
  const source = readFileSync(new URL(`../src/renderer/views/${file}`, import.meta.url), 'utf8');
  const descriptor = parse(source).descriptor;
  return transformSync(compileScript(descriptor, { id }).content, {
    loader: 'ts',
    format: 'cjs',
  }).code;
};

const mountScript = (code, deps, window = {}) => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', code)(
    (name) => {
      if (name.endsWith('.vue')) return {};
      assert.ok(name in deps, name);
      return deps[name];
    },
    module,
    module.exports,
    window,
  );
  return module.exports;
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('startup auto claim only runs with both hidden feature and auto switch enabled', async (t) => {
  const calls = [];
  const settings = vue.reactive({ autoReceiveVip: true, vipClaimEnabled: true });
  const user = {
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 1, token: 'one' },
    fetchUserInfoOnce: async () => calls.push('profile'),
    autoReceiveVipIfNeeded: async () => calls.push('claim'),
  };
  const router = { push: () => calls.push('navigate') };
  const timers = [];
  const scope = vue.effectScope();
  const module = mountScript(
    compileSfc('Loading.vue', 'daily-vip-loading'),
    {
      vue: { ...vue, onMounted() {}, onUnmounted() {} },
      'vue-router': { useRouter: () => router },
      '@/icons': {},
      '@/stores/device': { useDeviceStore: () => ({ info: { dfid: 'device' } }) },
      '@/stores/setting': { useSettingStore: () => settings },
      '@/stores/toast': { useToastStore: () => ({ actionFailed() {} }) },
      '@/stores/user': { useUserStore: () => user },
      '@/utils/device': { ensureDevice: async () => {} },
      '@/utils/logger': { warn() {}, error() {}, info() {} },
      '@/utils/startupTiming': { markStartup() {} },
      '@/components/ui/Button.vue': {},
      '@/layouts/OverlayHeader.vue': {},
      '@/../shared/apiServer': {},
    },
    {
      electron: { player: { available: async () => true } },
      setTimeout(fn) {
        timers.push(fn);
        return timers.length;
      },
    },
  );
  const view = scope.run(() => module.default.setup({}, { expose() {} }));
  t.after(() => scope.stop());
  await view.completeStartup();
  assert.deepEqual(calls, ['profile', 'claim']);
  timers.forEach((fn) => fn());
  assert.deepEqual(calls, ['profile', 'claim', 'navigate']);
  calls.length = 0;
  settings.vipClaimEnabled = false;
  await view.completeStartup();
  assert.deepEqual(calls, []);
});

test('a late startup response cannot auto claim after logout', async (t) => {
  const pending = deferred();
  const calls = [];
  const settings = vue.reactive({ autoReceiveVip: true, vipClaimEnabled: true });
  const user = {
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 1, token: 'one' },
    fetchUserInfoOnce: () => pending.promise,
    autoReceiveVipIfNeeded: async () => calls.push('claim'),
  };
  const scope = vue.effectScope();
  const module = mountScript(
    compileSfc('Loading.vue', 'daily-vip-startup-session'),
    {
      vue: { ...vue, onMounted() {}, onUnmounted() {} },
      'vue-router': { useRouter: () => ({ push() {} }) },
      '@/icons': {},
      '@/stores/device': { useDeviceStore: () => ({ info: { dfid: 'device' } }) },
      '@/stores/setting': { useSettingStore: () => settings },
      '@/stores/toast': { useToastStore: () => ({ actionFailed() {} }) },
      '@/stores/user': { useUserStore: () => user },
      '@/utils/device': { ensureDevice: async () => {} },
      '@/utils/logger': { warn() {}, error() {}, info() {} },
      '@/utils/startupTiming': { markStartup() {} },
      '@/components/ui/Button.vue': {},
      '@/layouts/OverlayHeader.vue': {},
      '@/../shared/apiServer': {},
    },
    {
      electron: { player: { available: async () => true } },
      setTimeout() {
        return 1;
      },
    },
  );
  const view = scope.run(() => module.default.setup({}, { expose() {} }));
  t.after(() => scope.stop());
  const startup = view.completeStartup();
  user.isLoggedIn = false;
  pending.resolve();
  await startup;
  assert.deepEqual(calls, []);
});

test('daily VIP after login is deferred until profile data is available', async () => {
  const order = [];
  const settings = vue.reactive({ autoReceiveVip: true, vipClaimEnabled: true });
  const user = {
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: 1, token: 'one' },
    login: () => order.push('login'),
    fetchUserInfoOnce: async () => order.push('fetch'),
    autoReceiveVipIfNeeded: async () => order.push('claim'),
  };
  const module = mountScript(
    compileSfc('Login.vue', 'daily-vip-login'),
    {
      vue: { ...vue, onMounted() {}, onUnmounted() {} },
      'vue-router': { useRouter: () => ({ currentRoute: vue.ref({ query: {} }) }) },
      '@/stores/setting': { useSettingStore: () => settings },
      '@/stores/user': { useUserStore: () => user },
      '@/components/ui/tooltip': { vTooltip: {} },
      '@/utils/watchUserSession': { watchUserSession() {} },
      '@/utils/userSession': { captureUserSession: () => () => true },
      '@/api/user': {},
      '@/utils/kugouVerification': {
        cancelKugouVerification() {},
        completeKugouLoginVerification() {},
        kugouVerificationState: {},
      },
      '@/utils/logger': { warn() {}, error() {}, info() {} },
      '@/utils/navigation': { closeTransientView: async () => {} },
      '@/icons': {},
    },
    {},
  );
  const scope = vue.effectScope();
  const view = scope.run(() => module.default.setup({}, { expose() {} }));
  view.completeLogin({ userid: 1, token: 'one' });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(order, ['login', 'fetch', 'claim']);
  scope.stop();
});
