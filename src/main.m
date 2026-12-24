#import <Cocoa/Cocoa.h>
#import <unistd.h>

static NSInteger alert(NSString *title,NSString *message,NSString *action){
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *a=[[NSAlert alloc] init];
    a.messageText=title; a.informativeText=message;
    [a addButtonWithTitle:action];
    return [a runModal];
}
int main(int argc,char **argv){
 @autoreleasepool {
    if(argc>1 && !strcmp(argv[1],"--warn")){
        alert(@"未连接到用量悬浮窗",@"当前会话仍可使用原版界面。请确认完全退出 ChatGPT 后再打开 Context Lens。若仍无法连接，客户端版本可能不兼容。",@"知道了"); return 0;
    }
    NSString *bin=@"/Applications/ChatGPT.app/Contents/Resources/node";
    if(![[NSFileManager defaultManager] isExecutableFileAtPath:bin]){
        alert(@"未找到 ChatGPT 的运行组件",@"请确认 ChatGPT.app 位于「应用程序」中，并包含内置 Node。",@"好");return 1;
    }
    if([NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.openai.codex"].count){
        if(argc>1 && !strcmp(argv[1],"--auto")) return 0;
        alert(@"ChatGPT 正在运行",@"为保护进行中的任务，Context Lens 不会强制重启。请等任务结束，在 ChatGPT 中按 ⌘Q 完全退出，再双击 Context Lens。",@"好");return 0;
    }
    NSString *script=[NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"bridge.cjs"];
    unsetenv("NODE_OPTIONS");unsetenv("NODE_PATH");
    execl(bin.fileSystemRepresentation,"node","--no-warnings",script.fileSystemRepresentation,NULL);
    alert(@"启动失败",@"无法启动本地用量组件。",@"好"); return 1;
 }
}
