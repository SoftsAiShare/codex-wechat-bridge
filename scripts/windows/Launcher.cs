using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using System.Reflection;

[assembly: AssemblyTitle("Codex WeChat Bridge")]
[assembly: AssemblyProduct("Codex WeChat Bridge")]

internal static class Launcher {
    [STAThread]
    static int Main(string[] args) {
        bool headless = args.Length == 1 && args[0] == "--no-browser";
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            var info = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"),
                @"src\open-dashboard.mjs" + (headless ? " --no-browser" : "")) {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true
            };
            // Child processes inherit this location even when Node.js is absent from PATH.
            using (var launcher = Process.Start(info)) {
                launcher.WaitForExit();
                if (launcher.ExitCode == 0) return 0;
            }
        } catch (Exception error) {
            if (!headless) MessageBox.Show(error.Message, "Codex WeChat Bridge");
            return 1;
        }
        if (!headless) MessageBox.Show("无法打开微信桥接管理页。请检查本地端口是否被占用，或重新安装应用。", "Codex WeChat Bridge");
        return 1;
    }
}
