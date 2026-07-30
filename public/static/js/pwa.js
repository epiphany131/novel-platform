/**
 * PWA 支撑：Service Worker 注册、版本更新提示、离线状态、安装引导。
 *
 * 全部功能都做能力检测后再启用，浏览器不支持时静默跳过，
 * 不影响普通网页访问。
 */

const INSTALL_DISMISS_KEY = 'novel.pwa.installDismissedAt';
const INSTALL_DISMISS_DAYS = 14;

/** 是否运行在已安装的独立窗口里。 */
export function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches ||
    matchMedia('(display-mode: minimal-ui)').matches ||
    // iOS Safari 至今只提供这个私有属性。
    navigator.standalone === true;
}

/* ---------- Service Worker ---------- */

/**
 * 注册 Service Worker，并在检测到新版本时回调。
 * @param {(activate: () => void) => void} onUpdateReady 新版本已就绪，调用参数即可切换
 */
export function registerServiceWorker(onUpdateReady) {
  if (!('serviceWorker' in navigator)) return;
  // file:// 或非安全上下文下注册必定失败，直接跳过避免控制台噪音。
  if (!isSecureContext) return;

  addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });

      const notify = (worker) => {
        if (!worker) return;
        onUpdateReady(() => {
          worker.postMessage({ type: 'SKIP_WAITING' });
        });
      };

      // 已经有等待中的新版本（上次访问时下载完但没切换）。
      if (registration.waiting && navigator.serviceWorker.controller) notify(registration.waiting);

      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          // 没有 controller 说明是首次安装，此时不该提示「有新版本」。
          if (installing.state === 'installed' && navigator.serviceWorker.controller) notify(installing);
        });
      });

      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading) return;
        reloading = true;
        location.reload();
      });

      // 定期检查更新：长期停留在 standalone 窗口里的用户不会主动刷新。
      setInterval(() => registration.update().catch(() => {}), 60 * 60 * 1000);
    } catch {
      // 注册失败不影响任何在线功能。
    }
  }, { once: true });
}

/* ---------- 离线状态 ---------- */

/**
 * 监听在线/离线切换。
 * @param {(offline: boolean) => void} onChange
 */
export function watchConnection(onChange) {
  const emit = () => onChange(!navigator.onLine);
  addEventListener('online', emit);
  addEventListener('offline', emit);
  emit();
}

/* ---------- 安装引导 ---------- */

function installDismissedRecently() {
  const raw = Number(localStorage.getItem(INSTALL_DISMISS_KEY) || 0);
  if (!raw) return false;
  return Date.now() - raw < INSTALL_DISMISS_DAYS * 24 * 60 * 60 * 1000;
}

function rememberDismiss() {
  try { localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now())); } catch { /* 隐私模式下忽略 */ }
}

/**
 * 捕获 Chromium 的 beforeinstallprompt，把安装时机交给我们自己决定。
 * @param {(prompt: () => Promise<void>) => void} onAvailable 可安装时回调
 */
export function watchInstallPrompt(onAvailable) {
  if (isStandalone() || installDismissedRecently()) return;
  addEventListener('beforeinstallprompt', (event) => {
    // 阻止浏览器自带的迷你信息栏，改由站内提示触发。
    event.preventDefault();
    onAvailable(async () => {
      try {
        await event.prompt();
        await event.userChoice;
      } finally {
        rememberDismiss();
      }
    });
  });
}

/** iOS 不提供安装事件，只能给出手动步骤说明。 */
export function iosInstallHint() {
  const ua = navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/.test(ua) ||
    // iPadOS 13+ 的 UA 与桌面 Safari 相同，靠触点数区分。
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  if (!isIos || !isSafari || isStandalone() || installDismissedRecently()) return null;
  return { dismiss: rememberDismiss };
}
