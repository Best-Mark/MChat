package com.nexuschat.app

import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.uimanager.ViewManager

/**
 * 本机提示音：系统 ToneGenerator 合成，零音频文件、零第三方依赖。
 * 与 web 的 playBeep 同口径——文本提示音单响，视频来电升调双响。
 */
class NexusAlertsModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = "NexusAlerts"

  @ReactMethod
  fun playBeep(video: Boolean) {
    try {
      val generator = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 70)
      if (video) {
        generator.startTone(ToneGenerator.TONE_PROP_BEEP, 130)
        Handler(Looper.getMainLooper()).postDelayed({
          try { generator.startTone(ToneGenerator.TONE_PROP_BEEP2, 160) } catch (_: Exception) { }
        }, 210)
      } else {
        generator.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
      }
      Handler(Looper.getMainLooper()).postDelayed({ try { generator.release() } catch (_: Exception) { } }, 900)
    } catch (_: Exception) {
      // 提示音失败不打断收信：原生能力不可用时静默降级
    }
  }
}

class NexusAlertsPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(NexusAlertsModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
