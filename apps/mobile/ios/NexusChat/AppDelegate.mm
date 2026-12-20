#import "AppDelegate.h"

#import <React/RCTBundleURLProvider.h>
#import <React/RCTBridgeModule.h>
#import <AudioToolbox/AudioToolbox.h>

/** 本机提示音：iOS 系统音，零音频文件、零第三方依赖；Android 同名模块对齐 */
@interface NexusAlerts : NSObject <RCTBridgeModule>
@end

@implementation NexusAlerts
RCT_EXPORT_MODULE()

RCT_EXPORT_METHOD(playBeep:(BOOL)video)
{
  // 1005 = 系统提示单响；1007 = 稍长的提示音（视频来电双响的第二声）
  AudioServicesPlaySystemSound(video ? 1005 : 1005);
  if (video) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.22 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      AudioServicesPlaySystemSound(1007);
    });
  }
}
@end

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  self.moduleName = @"NexusChat";
  // You can add your custom initial props in the dictionary below.
  // They will be passed down to the ViewController used by React Native.
  self.initialProps = @{};

  return [super application:application didFinishLaunchingWithOptions:launchOptions];
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
  return [self bundleURL];
}

- (NSURL *)bundleURL
{
#if DEBUG
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@"index"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end
