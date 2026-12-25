// Optional, per-user LaunchAgent. It never modifies the host app or its updater.
#import <AppKit/AppKit.h>
#import <libproc.h>
#import <string.h>
#import <os/log.h>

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

// Retries only exist for a newly observed host or a quit we requested.
// Keep every state transition on the workspace's main run loop.
static const NSTimeInterval startupWindow = 15;
static const NSTimeInterval exitWindow = 15;
static NSTimeInterval uptime(void) { return NSProcessInfo.processInfo.systemUptime; }
static void later(NSTimeInterval delay, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay*NSEC_PER_SEC)),
                   dispatch_get_main_queue(), block);
}
static NSArray<NSRunningApplication *> *hosts(void) {
    return [NSRunningApplication runningApplicationsWithBundleIdentifier:hostID];
}

typedef NS_ENUM(NSInteger, LaunchState) {
    Native, Managed, Existing, WaitingForIdentity, WaitingForProcess,
    WaitingForFiles, WaitingForSingleHost, WaitingForLaunch, WaitingForHandoff
};

static const char *reason(LaunchState state) {
    switch (state) {
        case Native: return "ready";
        case Managed: return "Node-managed";
        case Existing: return "pre-existing or outside launch window";
        case WaitingForIdentity: return "bundle path";
        case WaitingForProcess: return "process identity";
        case WaitingForFiles: return "launcher or host files";
        case WaitingForSingleHost: return "overlapping instances";
        case WaitingForLaunch: return "launch completion";
        case WaitingForHandoff: return "previous handoff";
    }
}

// Inspect only process identifiers, age and the parent executable path.
static LaunchState stateFor(NSRunningApplication *app, NSTimeInterval watcherStart) {
    if (!matches(app)) return WaitingForIdentity;
    struct proc_bsdinfo info = {0};
    pid_t pid = app.processIdentifier;
    if (pid <= 1 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info))
        return WaitingForProcess;
    NSTimeInterval start = info.pbi_start_tvsec + info.pbi_start_tvusec / 1e6;
    NSTimeInterval age = NSDate.date.timeIntervalSince1970 - start;
    if (start < watcherStart || age < 0 || age >= startupWindow) return Existing;
    if (info.pbi_ppid != 1) {
        char buf[PROC_PIDPATHINFO_MAXSIZE] = {0};
        if (proc_pidpath(info.pbi_ppid, buf, sizeof(buf)) <= 0) return WaitingForProcess;
        NSString *parent = [NSString stringWithUTF8String:buf];
        if (!parent) return WaitingForProcess;
        if ([parent.lastPathComponent isEqualToString:@"node"] ||
            [parent.stringByResolvingSymlinksInPath isEqualToString:resource(@"node").stringByResolvingSymlinksInPath])
            return Managed;
    }
    if (!ready()) return WaitingForFiles;
    NSArray *running = hosts();
    if (running.count != 1 || ![running.firstObject isEqual:app]) return WaitingForSingleHost;
    return app.finishedLaunching ? Native : WaitingForLaunch;
}

@interface LensWatcher : NSObject
@property(nonatomic,strong) NSMutableSet<NSRunningApplication *> *observed;
@property(nonatomic,strong) NSRunningApplication *pending;
@property(nonatomic) NSTimeInterval started;
@property(nonatomic) NSTimeInterval lastRequest;
@property(nonatomic) NSTimeInterval previousRequest;
@end

@implementation LensWatcher
- (void)consider:(NSRunningApplication *)app deadline:(NSTimeInterval)deadline delay:(NSTimeInterval)delay {
    if (app.terminated) return;
    NSTimeInterval now = uptime();
    LaunchState state = stateFor(app,self.started);
    if (state == Managed) {
        os_log(OS_LOG_DEFAULT,"Context Lens: managed host pid=%d",app.processIdentifier);
        return;
    }
    if (now >= deadline || state == Existing) {
        os_log(OS_LOG_DEFAULT,"Context Lens: skipped pid=%d (%{public}s)",app.processIdentifier,reason(state));
        return;
    }
    if (self.pending) state = WaitingForHandoff;
    if (state != Native) {
        if (delay == 0.2)
            os_log(OS_LOG_DEFAULT,"Context Lens: waiting for %{public}s pid=%d",reason(state),app.processIdentifier);
        later(MIN(delay,deadline-now), ^{
            [self consider:app deadline:deadline delay:MIN(1.0,delay*2)];
        });
        return;
    }
    if (self.previousRequest > 0 && now-self.previousRequest < 30) {
        os_log(OS_LOG_DEFAULT,"Context Lens: restart limit reached pid=%d",app.processIdentifier);
        return;
    }
    self.pending = app;
    self.previousRequest = self.lastRequest;
    self.lastRequest = now;
    // Never repeat a quit request, even if the app refuses or times out.
    if (![app terminate]) {
        self.pending = nil;
        os_log(OS_LOG_DEFAULT,"Context Lens: normal quit refused pid=%d",app.processIdentifier);
        return;
    }
    os_log(OS_LOG_DEFAULT,"Context Lens: requested normal quit pid=%d",app.processIdentifier);
    [self checkExit:app attempt:0];
}

- (void)checkExit:(NSRunningApplication *)app attempt:(NSUInteger)attempt {
    if (self.pending != app) return;
    if (uptime()-self.lastRequest >= exitWindow) {
        self.pending = nil;
        os_log(OS_LOG_DEFAULT,"Context Lens: handoff timed out pid=%d",app.processIdentifier);
        return;
    }
    if (!app.terminated) {
        later(0.2, ^{ [self checkExit:app attempt:attempt]; });
        return;
    }
    // A new process may have won the relaunch race. Its own event handles it.
    NSArray<NSRunningApplication *> *running = hosts();
    for (NSRunningApplication *other in running) {
        if (!other.terminated && ![other isEqual:app]) {
            self.pending = nil;
            os_log(OS_LOG_DEFAULT,"Context Lens: replacement host already running pid=%d",other.processIdentifier);
            [self observeHost:other];
            return;
        }
    }
    if (running.count || !ready()) {
        later(0.4, ^{ [self checkExit:app attempt:attempt]; });
        return;
    }
    NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
    config.arguments = @[@"--auto"];
    config.activates = NO;
    [NSWorkspace.sharedWorkspace openApplicationAtURL:[NSURL fileURLWithPath:lensPath]
        configuration:config completionHandler:^(NSRunningApplication *launched, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.pending != app) return;
                if (launched) {
                    self.pending = nil;
                    os_log(OS_LOG_DEFAULT,"Context Lens: launcher opened pid=%d",launched.processIdentifier);
                } else {
                    os_log(OS_LOG_DEFAULT,"Context Lens: launch failed code=%ld attempt=%lu",
                           (long)error.code,(unsigned long)attempt+1);
                    if (attempt >= 2) { self.pending = nil; return; }
                    later(0.5*(attempt+1), ^{ [self checkExit:app attempt:attempt+1]; });
                }
            });
        }];
    // Also bound a missing LaunchServices completion callback.
    if (attempt == 0) {
        later(MAX(0,exitWindow-(uptime()-self.lastRequest)), ^{
            if (self.pending == app) {
                self.pending = nil;
                os_log(OS_LOG_DEFAULT,"Context Lens: launcher deadline reached");
            }
        });
    }
}

- (void)observeHost:(NSRunningApplication *)app {
    if (![app.bundleIdentifier isEqualToString:hostID] || app.terminated ||
        [self.observed containsObject:app]) return;
    [self.observed addObject:app];
    NSTimeInterval deadline = uptime()+startupWindow;
    // Let LaunchServices settle before inspecting a just-replaced bundle.
    later(0.25, ^{ [self consider:app deadline:deadline delay:0.2]; });
}

- (void)didLaunch:(NSNotification *)notification {
    [self observeHost:notification.userInfo[NSWorkspaceApplicationKey]];
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    @autoreleasepool {
        for (NSRunningApplication *app in self.observed.allObjects)
            if (app.terminated) [self.observed removeObject:app];
        for (NSRunningApplication *app in hosts()) [self observeHost:app];
    }
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc == 2 && strcmp(argv[1],"--status")==0) {
            printf("Launcher ready: %s\n",ready() ? "yes" : "no");
            for (NSRunningApplication *app in hosts())
                if (matches(app)) printf("Host PID %d: %s\n",app.processIdentifier,reason(stateFor(app,0)));
            return ready() ? 0 : 1;
        }
        LensWatcher *watcher = [LensWatcher new];
        watcher.started = NSDate.date.timeIntervalSince1970;
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        watcher.observed = [NSMutableSet setWithArray:hosts()];
        [workspace addObserver:watcher forKeyPath:@"runningApplications" options:0 context:NULL];
        [workspace.notificationCenter addObserver:watcher selector:@selector(didLaunch:)
            name:NSWorkspaceDidLaunchApplicationNotification object:nil];
        @autoreleasepool { [NSRunLoop.currentRunLoop run]; }
        [workspace.notificationCenter removeObserver:watcher];
        [workspace removeObserver:watcher forKeyPath:@"runningApplications"];
    }
    return 0;
}
