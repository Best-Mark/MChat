/**
 * 原生能力桥接层：CAPACITOR 环境调用原生插件，浏览器环境降级为 Web API。
 * 页面业务代码只 import 这一个模块，不直接碰 @capacitor/*。
 *
 * 设计原则：
 *  1. 每个 API 都有 Web 降级，浏览器里开发/测试不报错
 *  2. 震动、剪贴板、分享等「锦上添花」能力失败不影响主流程
 *  3. Face ID / Keychain 等安全能力在浏览器中显式返回不支持，让调用方决定降级策略
 */
import { Capacitor } from '@capacitor/core';

// ---------- 环境判定 ----------
export const isNative: boolean = Capacitor.isNativePlatform();
export const platform: 'ios' | 'android' | 'web' = Capacitor.getPlatform() as any;

// ---------- 动效 & 触感 ----------
/** 轻触反馈：按钮点击、开关切换 */
export function tapLight(): void {
  if (isNative) {
    import('@capacitor/haptics').then(({ Haptics, ImpactStyle }) =>
      Haptics.impact({ style: ImpactStyle.Light }).catch(() => {})
    );
  }
}

/** 中等反馈：重要操作（发送消息、确认） */
export function tapMedium(): void {
  if (isNative) {
    import('@capacitor/haptics').then(({ Haptics, ImpactStyle }) =>
      Haptics.impact({ style: ImpactStyle.Medium }).catch(() => {})
    );
  }
}

/** 成功反馈：扫码成功、连接建立 */
export function notifySuccess(): void {
  if (isNative) {
    import('@capacitor/haptics').then(({ Haptics, NotificationType }) =>
      Haptics.notification({ type: NotificationType.Success }).catch(() => {})
    );
  }
}

/** 警告反馈：错误操作、断线 */
export function notifyWarning(): void {
  if (isNative) {
    import('@capacitor/haptics').then(({ Haptics, NotificationType }) =>
      Haptics.notification({ type: NotificationType.Warning }).catch(() => {})
    );
  }
}

// ---------- 剪贴板 ----------
export async function copyText(text: string): Promise<boolean> {
  try {
    if (isNative) {
      const { Clipboard } = await import('@capacitor/clipboard');
      await Clipboard.write({ string: text });
      return true;
    }
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 降级：execCommand
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch {
      return false;
    }
  }
}

// ---------- 系统分享 ----------
export async function shareText(title: string, text: string, url?: string): Promise<boolean> {
  try {
    if (isNative) {
      const { Share } = await import('@capacitor/share');
      await Share.share({ title, text, url, dialogTitle: title });
      return true;
    }
    if (navigator.share) {
      await navigator.share({ title, text, url });
      return true;
    }
    // 降级：复制到剪贴板
    return await copyText(url ? `${text}\n${url}` : text);
  } catch {
    return false;
  }
}

// ---------- 状态栏 ----------
export async function setStatusBarStyle(dark: boolean): Promise<void> {
  if (!isNative) return;
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar');
    await StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light });
    await StatusBar.setBackgroundColor({ color: dark ? '#1a1a2e' : '#ffffff' }).catch(() => {});
  } catch {}
}

// ---------- 应用生命周期 ----------
/** 监听 APP 从后台回到前台（恢复 WS 连接、刷新密钥状态） */
export function onAppResume(fn: () => void): () => void {
  if (!isNative) return () => {};
  let un: (() => void) | undefined;
  import('@capacitor/app').then(({ App }) => {
    App.addListener('resume', fn).then((l) => { un = () => l.remove(); });
  });
  return () => un?.();
}

/** 监听返回键/手势（Android 物理返回、iOS 侧滑） */
export function onBackButton(fn: () => void): () => void {
  if (!isNative) return () => {};
  let un: (() => void) | undefined;
  import('@capacitor/app').then(({ App }) => {
    App.addListener('backButton', fn).then((l) => { un = () => l.remove(); });
  });
  return () => un?.();
}

// ---------- 设备信息 ----------
export function getSafeAreaInsets(): { top: number; bottom: number; left: number; right: number } {
  const cs = getComputedStyle(document.documentElement);
  return {
    top: parseInt(cs.getPropertyValue('--sat') || '0'),
    bottom: parseInt(cs.getPropertyValue('--sab') || '0'),
    left: parseInt(cs.getPropertyValue('--sal') || '0'),
    right: parseInt(cs.getPropertyValue('--sar') || '0'),
  };
}

// ---------- 生物识别（Face ID / 指纹）----------
/**
 * 检测设备是否支持生物识别。浏览器中返回 'none'。
 * 原生侧后续接 @capacitor/biometric-authentication 插件。
 */
export async function getBiometricType(): Promise<'faceId' | 'fingerprint' | 'none'> {
  if (!isNative) return 'none';
  // 预留：接入 @capacitor/biometric-authentication
  return 'none';
}

// ---------- 启动屏 ----------
export async function hideSplash(): Promise<void> {
  if (!isNative) return;
  try {
    const { SplashScreen } = await import('@capacitor/splash-screen');
    await SplashScreen.hide();
  } catch {}
}
