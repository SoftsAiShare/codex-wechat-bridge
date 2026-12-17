#import <Cocoa/Cocoa.h>

@interface BridgeMenu : NSObject
@property(nonatomic,strong) NSStatusItem *item;
@property(nonatomic,strong) NSDictionary *view;
@end

@implementation BridgeMenu
- (void)send:(NSString *)action {
    printf("%s\n", action.UTF8String);
    fflush(stdout);
}
- (void)performAction:(NSMenuItem *)sender {
    [self send:sender.representedObject];
}
- (NSMenu *)menu {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:self.view[@"title"]];
    menu.autoenablesItems = NO;
    menu.font = [NSFont menuFontOfSize:12];
    menu.showsStateColumn = NO;
    NSDictionary *symbols = @{@"open":@"rectangle.split.2x1", @"tasks":@"calendar",
        @"start":@"play", @"restart":@"arrow.clockwise", @"stop":@"stop", @"exit":@"power"};
    for (NSString *key in @[@"state", @"detail", @"-", @"open", @"tasks", @"-", @"start", @"restart", @"stop", @"-", @"exit"]) {
        if ([key isEqualToString:@"detail"] && [self.view[key] isEqual:self.view[@"open"]]) continue;
        if ([key isEqualToString:@"-"]) {
            [menu addItem:[NSMenuItem separatorItem]];
            continue;
        }
        NSMenuItem *item = [menu addItemWithTitle:self.view[key] action:@selector(performAction:) keyEquivalent:@""];
        if (symbols[key]) {
            NSImage *glyph = [NSImage imageWithSystemSymbolName:symbols[key] accessibilityDescription:nil];
            item.image = [glyph imageWithSymbolConfiguration:
                [NSImageSymbolConfiguration configurationWithPointSize:12 weight:NSFontWeightRegular]];
        }
        item.target = self;
        item.representedObject = key;
        NSString *flag = @{@"start":@"canStart", @"stop":@"canStop", @"restart":@"canStop", @"exit":@"canExit"}[key];
        item.enabled = flag ? [self.view[flag] boolValue] : ![@[@"state", @"detail"] containsObject:key];
        if ([key isEqualToString:@"exit"]) item.toolTip = self.view[@"hint"];
    }
    return menu;
}
- (void)click:(NSStatusBarButton *)button {
    NSEvent *event = NSApp.currentEvent;
    if (event.type == NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl)) {
        [[self menu] popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, NSHeight(button.bounds)) inView:button];
    } else if (event.clickCount < 2) {
        [self send:@"open"];
    }
}
- (void)update:(NSDictionary *)model {
    self.view = model;
    NSStatusBarButton *button = self.item.button;
    NSString *directory = NSProcessInfo.processInfo.arguments.firstObject.stringByDeletingLastPathComponent;
    NSString *file = [NSString stringWithFormat:@"tray-%@.png", model[@"color"]];
    NSImage *icon = [[NSImage alloc] initWithContentsOfFile:[directory stringByAppendingPathComponent:file]];
    icon.size = NSMakeSize(18, 18);
    icon.accessibilityDescription = model[@"title"];
    button.image = icon;
    button.toolTip = [NSString stringWithFormat:@"%@ · %@\n%@", model[@"title"], model[@"state"], model[@"detail"]];
    if ([model[@"error"] length]) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = model[@"title"];
        alert.informativeText = model[@"error"];
        [alert runModal];
    }
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        BridgeMenu *bridge = [BridgeMenu new];
        bridge.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
        bridge.item.button.target = bridge;
        bridge.item.button.action = @selector(click:);
        [bridge.item.button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
        BOOL test = argc == 2 && strcmp(argv[1], "--self-test") == 0;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            char *line = NULL;
            size_t size = 0;
            ssize_t bytes;
            while ((bytes = getline(&line, &size, stdin)) > 0) {
                @autoreleasepool {
                    NSData *data = [NSData dataWithBytes:line length:bytes];
                    NSDictionary *model = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
                    if (!model[@"state"]) continue;
                    dispatch_sync(dispatch_get_main_queue(), ^{
                        [bridge update:model];
                        if (test) {
                            NSMenu *menu = [bridge menu];
                            if (!bridge.item.button.image || menu.numberOfItems != 11 || ![[menu itemAtIndex:3].title isEqual:model[@"open"]]) exit(1);
                            NSMenuItem *restart = [menu itemAtIndex:7];
                            if (![restart.representedObject isEqual:@"restart"] || !restart.image ||
                                restart.enabled != [model[@"canStop"] boolValue]) exit(1);
                            [bridge send:@"verified"];
                        }
                    });
                }
            }
            free(line);
            dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
        });
        [bridge send:@"ready"];
        [NSApp run];
    }
    return 0;
}
