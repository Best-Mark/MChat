import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.nexuschat.app',
  appName: 'NexusChat',
  webDir: 'dist',
  // 不从远程加载，全部本地打包——秒开、离线可读
  server: {
    androidScheme: 'https',
    iosScheme: 'https',
  },
  ios: {
    // 允许内联媒体（相机预览、音频）
    contentInset: 'automatic',
    // 允许 JS→Native 桥接
    limitsNavigationsToAppBoundDomains: true,
  },
  plugins: {
    SplashScreen: {
      // 启动屏：品牌色背景 + Logo，200ms 淡出（不要转圈，像原生 APP 一样直接进界面）
      launchShowDuration: 300,
      launchAutoHide: true,
      backgroundColor: '#1a1a2e',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
    },
    StatusBar: {
      // 顶部状态栏跟 APP 主题走
      style: 'LIGHT', // 浅色文字（深色背景）
      backgroundColor: '#1a1a2e',
    },
    Keyboard: {
      // 键盘弹出时界面平滑上推（原生体验的关键）
      resize: 'body',
      resizeOnFullScreen: true,
    },
    Haptics: {},
    App: {
      // 退出前确认（防止误触丢失聊天上下文）
    },
  },
};

export default config;
