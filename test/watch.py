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
    int lifetime=argc>1 && !strcmp(argv[1],"--short") ? 2 : 12;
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
    watcher=subprocess.Popen([d/'watch'])
    try:
        time.sleep(.6)
        assert watcher.poll() is None
        bridge='const p=require("child_process").spawn(process.argv[1],["--short"]);p.on("exit",()=>{});'
        run('/Applications/ChatGPT.app/Contents/Resources/node','-e',bridge,host/'Contents/MacOS/ContextLens')
        assert (d/'host').exists() and not (d/'auto').exists()
        (d/'host').unlink()
        time.sleep(.5)
        assert not (d/'auto').exists()
        print('Node-managed launch and normal user exit left alone')
        run('open','-g',host)
        wait_for(d/'host')
        wait_for(d/'auto')
        assert watcher.poll() is None
        print('New launch -> normal quit -> launcher --auto OK')
    finally:
        watcher.terminate()
        watcher.wait()
