// macOS: hands the keyboard focus straight back when a story's VS Code takes it,
// so the stories can run while someone types in another app.
//
//   osascript -l JavaScript keep-focus.jxa.js <the story's --user-data-dir> <VS Code's bundle id>
//
// Started by launch.mjs before the window; prints "ready" once it knows which
// app is in front. It acts only when the app in front was started with this
// story's profile (its command line holds it), so a person's own VS Code is
// never touched, and it gives the focus to the app that had it. AppKit only: no
// Accessibility permission. killByProfile() ends it with the story (its own
// command line holds the profile too).
ObjC.import('AppKit');

function run([profile, bundleId]) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const story = {};
  /** Whether the process `pid` belongs to this story (asked once for each). */
  const isStory = (pid) => {
    if (story[pid] === undefined) {
      try { story[pid] = app.doShellScript(`/bin/ps -ww -o command= -p ${pid}`).includes(profile); } catch (e) { return false; }
    }
    return story[pid];
  };
  let before;
  for (;;) {
    // The run loop is what brings NSWorkspace the change of the app in front.
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02));
    // Asked as soon as each VS Code starts, so it is known by the time its window shows (`ps` takes a moment).
    for (const a of ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId))) isStory(a.processIdentifier);
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (front.isNil()) continue;
    if (isStory(front.processIdentifier)) {
      if (before) before.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
      continue;
    }
    if (!before) $.NSFileHandle.fileHandleWithStandardOutput.writeData($('ready\n').dataUsingEncoding($.NSUTF8StringEncoding));
    before = front;
  }
}
