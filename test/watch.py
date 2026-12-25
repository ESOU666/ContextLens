"""macOS integration check with two disposable, windowless apps. No ChatGPT launch."""
import plistlib, subprocess, tempfile, time, uuid
from pathlib import Path

def run(*args):
    subprocess.run(args, check=True)

def wait_for(file, timeout=8):
    start=time.monotonic()
    while not file.exists():
        if time.monotonic()-start>timeout:
            raise AssertionError('No event for '+file.name)
        time.sleep(.1)

with tempfile.TemporaryDirectory(prefix='lens-watch-') as tmp:
    d=Path(tmp).resolve()
    host=d/'TestHost.app'
    lens=d/'TestLauncher.app'
    ident='app.contextlens.test.'+uuid.uuid4().hex
    (d/'watch-fixture.h').write_text(f'''
static NSString *const hostID = @"{ident}";
static NSString *const hostPath = @"{host}";
static NSString *const lensPath = @"{lens}";
''')
    (d/'app.m').write_text('''
#import <AppKit/AppKit.h>
int main(int argc, char **argv) {
  @autoreleasepool {
    NSString *dir=NSBundle.mainBundle.bundlePath.stringByDeletingLastPathComponent;
    BOOL launch=[NSBundle.mainBundle.bundlePath hasSuffix:@"TestLauncher.app"];
    NSApplication *app=[NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSString *name=launch ? ((argc>1 && !strcmp(argv[1],"--auto")) ? @"auto" : @"wrong") : @"host";
    [@"started" writeToFile:[dir stringByAppendingPathComponent:name] atomically:YES encoding:NSUTF8StringEncoding error:NULL];
    if (launch) return 0;
    int lifetime=argc>1 && !strcmp(argv[1],"--short") ? 2 : 21;
    if ([[NSFileManager defaultManager] fileExistsAtPath:[dir stringByAppendingPathComponent:@"drop"]]) {
        [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationWillTerminateNotification
           object:app queue:nil usingBlock:^(NSNotification *n) {
            NSString *p=[dir stringByAppendingPathComponent:@"TestLauncher.app/Contents/Resources/usage.cjs"];
            [NSFileManager.defaultManager moveItemAtPath:p toPath:[dir stringByAppendingPathComponent:@"missing"] error:NULL];
        }];
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,lifetime*NSEC_PER_SEC),dispatch_get_main_queue(),^{[app terminate:nil];});
    [app run];
  }
  return 0;
}
''')
    run('clang','-fobjc-arc','-framework','Cocoa',d/'app.m','-o',d/'fixture')
    for bundle,bid in [(host,ident),(lens,ident+'.launcher')]:
        c=bundle/'Contents'
        (c/'MacOS').mkdir(parents=True)
        (c/'Resources').mkdir()
        (c/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleIdentifier=bid,CFBundleName=bundle.stem,
            CFBundleVersion='1',CFBundlePackageType='APPL',CFBundleExecutable='ContextLens',LSUIElement=True)))
        run('cp',d/'fixture',c/'MacOS/ContextLens')
        if bundle==host:
            run('cp','/usr/bin/true',c/'Resources/node')
        else:
            for script in ['usage.cjs','panel.js','bridge.cjs']:
                (c/'Resources'/script).touch()
        run('codesign','--force','-s','-',bundle)
    run('clang','-fobjc-arc','-framework','Cocoa','-DLENS_WATCH_TEST','-I',d,
        Path(__file__).resolve().parent.parent/'src/watch.m','-o',d/'watch')
    resource=lens/'Contents/Resources/usage.cjs'
    node='/Applications/ChatGPT.app/Contents/Resources/node'
    bridge='const p=require("child_process").spawn(process.argv[1],["--short"]);p.on("exit",()=>{});'
    def start():
        proc=subprocess.Popen([d/'watch'])
        time.sleep(.6)
        assert proc.poll() is None
        return proc
    def stop(proc):
        proc.terminate()
        proc.wait()
    def clear():
        for name in ('host','auto','drop'):
            (d/name).unlink(missing_ok=True)
    def native():
        run('open','-g','-n',host)
        wait_for(d/'host')
    def verify():
        wait_for(d/'auto')
        assert watcher.poll() is None and not (d/'wrong').exists()
        time.sleep(.35)
        clear()
    watcher=start()
    try:
        run(node,'-e',bridge,host/'Contents/MacOS/ContextLens')
        assert (d/'host').exists() and not (d/'auto').exists()
        clear()
        print('Node-managed launch and normal exit left alone',flush=True)
        # Simulate rapid replacement with temporarily missing resources.
        resource.rename(d/'missing')
        native()
        time.sleep(.7)
        assert not (d/'auto').exists()
        (d/'missing').rename(resource)
        verify()
        print('Delayed bundle readiness recovered',flush=True)

        old=subprocess.Popen([node,'-e',bridge,host/'Contents/MacOS/ContextLens'])
        wait_for(d/'host')
        clear()
        native()
        time.sleep(.7)
        assert old.poll() is None and not (d/'auto').exists()
        assert old.wait(timeout=5)==0
        verify()
        print('Overlapping old and new hosts recovered',flush=True)

        # A third restart within 30 s must be suppressed.
        run(host/'Contents/MacOS/ContextLens','--short')
        time.sleep(.4)
        assert not (d/'auto').exists()
        clear()
        print('Restart limit respected',flush=True)
    finally:
        stop(watcher)

    existing=subprocess.Popen([host/'Contents/MacOS/ContextLens','--short'])
    wait_for(d/'host')
    watcher=start()
    try:
        assert existing.wait(timeout=5)==0
        time.sleep(.4)
        assert not (d/'auto').exists()
        clear()
        print('Existing app left alone when watcher starts',flush=True)

        # After the requested quit, the launcher may be unavailable briefly.
        (d/'drop').touch()
        native()
        wait_for(d/'missing')
        time.sleep(.65)
        assert not (d/'auto').exists()
        (d/'missing').rename(resource)
        verify()
        print('Launcher became ready after host exit',flush=True)

        # Expiration must protect a process even after readiness returns.
        resource.rename(d/'missing')
        with subprocess.Popen([host/'Contents/MacOS/ContextLens']) as slow:
            wait_for(d/'host')
            time.sleep(16)
            (d/'missing').rename(resource)
            time.sleep(1.5)
            assert slow.poll() is None and not (d/'auto').exists()
            assert slow.wait(timeout=6)==0
        time.sleep(.4)
        assert not (d/'auto').exists()
        clear()
        print('Expired attempts and normal exit do not relaunch',flush=True)

        native()
        verify()
        print('Next normal launch still works',flush=True)
    finally:
        stop(watcher)
