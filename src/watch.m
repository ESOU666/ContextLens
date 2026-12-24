// Optional, per-user LaunchAgent. It never modifies the host app or its updater.
#import <AppKit/AppKit.h>
#import <libproc.h>
#import <string.h>

#ifndef LENS_WATCH_TEST
static NSString *const hostID = @"com.openai.codex";
static NSString *const hostPath = @"/Applications/ChatGPT.app";
static NSString *const lensPath = @"/Applications/Context Lens.app";
#else
#import "watch-fixture.h"
#endif

static NSString *resource(NSString *name) {
    return [hostPath stringByAppendingPathComponent:[@"Contents/Resources" stringByAppendingPathComponent:name]];
}
static NSString *launcher(void) {
    return [lensPath stringByAppendingPathComponent:@"Contents/MacOS/ContextLens"];
}
static BOOL ready(void) {
    NSFileManager *fm = NSFileManager.defaultManager;
    return [fm isExecutableFileAtPath:launcher()] &&
           [fm isExecutableFileAtPath:resource(@"node")] &&
           [fm isReadableFileAtPath:[lensPath stringByAppendingPathComponent:@"Contents/Resources/bridge.cjs"]] &&
           [fm isReadableFileAtPath:[lensPath stringByAppendingPathComponent:@"Contents/Resources/panel.js"]] &&
           [fm isReadableFileAtPath:[lensPath stringByAppendingPathComponent:@"Contents/Resources/usage.cjs"]];
}

static BOOL matches(NSRunningApplication *app) {
    return [app.bundleIdentifier isEqualToString:hostID] &&
           [app.bundleURL.path isEqualToString:hostPath];
}

// Inspect only process identifiers, age and the parent executable path.
// Do not read command lines, launch arguments, or the user's conversations.
static BOOL eligible(NSRunningApplication *app) {
    if (!matches(app) || app.terminated || !ready()) return NO;
    struct proc_bsdinfo info = {0};
    pid_t pid = app.processIdentifier;
    if (pid <= 1 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) return NO;
    NSTimeInterval age = NSDate.date.timeIntervalSince1970 - (info.pbi_start_tvsec + info.pbi_start_tvusec / 1e6);
    if (age < 0 || age > 15) return NO;
    if (info.pbi_ppid != 1) {
        char buf[PROC_PIDPATHINFO_MAXSIZE] = {0};
        if (proc_pidpath(info.pbi_ppid, buf, sizeof(buf)) <= 0) return NO;
        NSString *parent = [NSString stringWithUTF8String:buf];
        if (!parent || [parent.lastPathComponent isEqualToString:@"node"] ||
            [parent.stringByResolvingSymlinksInPath isEqualToString:resource(@"node").stringByResolvingSymlinksInPath]) return NO;
    }
    return YES;
}

static NSArray *hosts(void) {
    return [NSRunningApplication runningApplicationsWithBundleIdentifier:hostID];
}

@interface LensWatcher : NSObject
@property(nonatomic,strong) NSRunningApplication *pending;
@property(nonatomic) NSTimeInterval lastRequest;
@property(nonatomic) NSTimeInterval previousRequest;
@property(nonatomic) pid_t handled;
@end

@implementation LensWatcher
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    @autoreleasepool {
      for (NSRunningApplication *app in hosts()) {
        if (matches(app) && self.handled!=app.processIdentifier && !self.pending) {
            self.handled=app.processIdentifier;
            [self consider:app];
        }
      }
    }
}
- (void)consider:(NSRunningApplication *)app {
    if (app.terminated || self.pending || self.handled != app.processIdentifier) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    // Permit a second quick restart but stop a failing launch loop.
    if (self.previousRequest > 0 && now-self.previousRequest < 30) return;
    if (!eligible(app) || hosts().count != 1) return;
    if (!app.finishedLaunching) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            [self consider:app];
        });
        return;
    }
    self.pending = app;
    self.previousRequest = self.lastRequest;
    self.lastRequest = now;
    // Request a normal quit once. A refusal or timeout leaves the host alone.
    if (![app terminate]) { self.pending = nil; return; }
    [self checkExit:app];
}
- (void)checkExit:(NSRunningApplication *)app {
    if (self.pending != app) return;
    if (NSProcessInfo.processInfo.systemUptime-self.lastRequest > 15) {
        self.pending = nil;
        return;
    }
    if (app.terminated && hosts().count == 0) {
        self.pending = nil;
        if (!ready()) return;
        // Launch via LaunchServices so unloading the watcher cannot kill the bridge.
        NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
        config.arguments = @[@"--auto"];
        config.activates = NO;
        [NSWorkspace.sharedWorkspace openApplicationAtURL:[NSURL fileURLWithPath:lensPath]
            configuration:config completionHandler:^(NSRunningApplication *launched, NSError *error) {
                if (!launched) NSLog(@"Context Lens could not start (%ld)", (long)error.code);
            }];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [self checkExit:app];
    });
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc == 2 && strcmp(argv[1],"--status")==0) {
            printf("Launcher ready: %s\n", ready() ? "yes" : "no");
            for (NSRunningApplication *app in hosts()) {
                if(matches(app)) printf("Host PID %d: %s\n",app.processIdentifier,
                    eligible(app) ? "new native launch" : "leave running");
            }
            return ready() ? 0 : 1;
        }
        LensWatcher *watcher = [LensWatcher new];
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        [workspace addObserver:watcher forKeyPath:@"runningApplications" options:0 context:NULL];
        // Loading or updating this helper must never close an existing session.
        for (NSRunningApplication *app in hosts()) if(matches(app)) watcher.handled = app.processIdentifier;
        @autoreleasepool { [NSRunLoop.currentRunLoop run]; }
        [workspace removeObserver:watcher forKeyPath:@"runningApplications"];
    }
    return 0;
}
