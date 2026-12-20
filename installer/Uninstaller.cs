using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AkariDraftUninstaller
{
    static class Program
    {
        private const string AppName = "RiftDraft";
        private const string UninstallKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\RiftDraft";

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string installDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            bool silent = false;
            bool removeData = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], "--silent", StringComparison.OrdinalIgnoreCase))
                    silent = true;
                else if (string.Equals(args[i], "--remove-data", StringComparison.OrdinalIgnoreCase))
                    removeData = true;
            }

            if (!silent)
            {
                DialogResult confirm = MessageBox.Show(
                    "确定要卸载 " + AppName + " 吗？\n\n安装目录：\n" + installDir,
                    AppName + " 卸载程序",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (confirm != DialogResult.Yes) return;

                DialogResult dataChoice = MessageBox.Show(
                    "是否同时删除本地缓存战绩与日志（cache / logs 目录）？\n\n选择“否”将保留个人战绩缓存，方便日后重装。",
                    AppName + " 卸载选项",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                removeData = (dataChoice == DialogResult.Yes);
            }

            EnsureProcessesStopped(
                silent,
                Path.Combine(installDir, "RiftDraft.exe"),
                Path.Combine(installDir, "runtime", "rift-draft-node.exe"),
                Path.Combine(installDir, "rift-draft-server.exe"),
                Path.Combine(installDir, "rift-draft.exe"),
                Path.Combine(installDir, "AkariDraft.exe"),
                Path.Combine(installDir, "akari-draft-server.exe"),
                Path.Combine(installDir, "akari-draft.exe")
            );
            RemoveShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"));
            RemoveShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"));
            RemoveRegistryEntry();

            try
            {
                string hostExe = Path.Combine(installDir, "RiftDraft.exe");
                string serverExe = Path.Combine(installDir, "rift-draft-server.exe");
                string legacyExe = Path.Combine(installDir, "akari-draft.exe");
                string legacyHostExe = Path.Combine(installDir, "AkariDraft.exe");
                string legacyServerExe = Path.Combine(installDir, "akari-draft-server.exe");
                string iconFile = Path.Combine(installDir, "icon.ico");
                string dataDir = Path.Combine(installDir, "data");
                string[] appDirs = new string[] { "runtime", "app", "app-pending", "app-staging", "app-backup" };
                if (File.Exists(hostExe)) File.Delete(hostExe);
                if (File.Exists(serverExe)) File.Delete(serverExe);
                if (File.Exists(legacyExe)) File.Delete(legacyExe);
                if (File.Exists(legacyHostExe)) File.Delete(legacyHostExe);
                if (File.Exists(legacyServerExe)) File.Delete(legacyServerExe);
                if (File.Exists(iconFile)) File.Delete(iconFile);
                if (Directory.Exists(dataDir)) Directory.Delete(dataDir, true);
                for (int i = 0; i < appDirs.Length; i++)
                {
                    string d = Path.Combine(installDir, appDirs[i]);
                    if (Directory.Exists(d)) Directory.Delete(d, true);
                }
                if (removeData)
                {
                    string cacheDir = Path.Combine(installDir, "cache");
                    string logsDir = Path.Combine(installDir, "logs");
                    if (Directory.Exists(cacheDir)) Directory.Delete(cacheDir, true);
                    if (Directory.Exists(logsDir)) Directory.Delete(logsDir, true);
                }
            }
            catch
            {
                // Ignore locked files; cleanup script handles remaining files below.
            }

            ScheduleSelfDelete(installDir, removeData);

            if (!silent)
            {
                MessageBox.Show(
                    AppName + " 已卸载完成。",
                    AppName + " 卸载程序",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
            }
        }

        static void RequestGracefulShutdown(int port)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/shutdown");
                req.Method = "POST";
                req.ContentLength = 0;
                req.Timeout = 800;
                req.ReadWriteTimeout = 800;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                }
                Thread.Sleep(400);
            }
            catch
            {
            }
        }

        static bool HasAnyRunningProcess(string[] names)
        {
            foreach (string name in names)
            {
                try
                {
                    if (Process.GetProcessesByName(name).Length > 0) return true;
                }
                catch
                {
                }
            }
            return false;
        }

        static void EnsureProcessesStopped(bool silent, params string[] targetExes)
        {
            string[] names = new string[] { "RiftDraft", "rift-draft-node", "rift-draft-server", "rift-draft", "AkariDraft", "akari-draft-server", "akari-draft" };
            while (true)
            {
                RequestGracefulShutdown(3842);
                bool blocked = StopRunningInstances(targetExes);
                if (!blocked) return;

                for (int i = 0; i < 10; i++)
                {
                    Thread.Sleep(200);
                    if (!HasAnyRunningProcess(names)) return;
                }

                if (silent) return;

                DialogResult choice = MessageBox.Show(
                    "检测到正在运行的 RiftDraft（可能是管理员权限进程），无法自动关闭。\n\n请先右键右下角托盘图标 → 点击「退出 RiftDraft」，然后点“重试”。",
                    AppName + " 卸载提示",
                    MessageBoxButtons.RetryCancel,
                    MessageBoxIcon.Warning
                );
                if (choice != DialogResult.Retry) return;
            }
        }

        static bool StopRunningInstances(params string[] targetExes)
        {
            string[] names = new string[] { "RiftDraft", "rift-draft-node", "rift-draft-server", "rift-draft", "AkariDraft", "akari-draft-server", "akari-draft" };
            bool anyBlocked = false;
            foreach (string name in names)
            {
                try
                {
                    Process[] procs = Process.GetProcessesByName(name);
                    foreach (Process p in procs)
                    {
                        try
                        {
                            string pPath = p.MainModule != null ? p.MainModule.FileName : "";
                            bool match = false;
                            for (int i = 0; i < targetExes.Length; i++)
                            {
                                if (string.Equals(pPath, targetExes[i], StringComparison.OrdinalIgnoreCase))
                                {
                                    match = true;
                                    break;
                                }
                            }
                            if (match)
                            {
                                p.Kill();
                                p.WaitForExit(3000);
                            }
                        }
                        catch
                        {
                            anyBlocked = true;
                        }
                    }
                }
                catch
                {
                }
            }
            return anyBlocked;
        }

        static void RemoveShortcut(string lnkPath)
        {
            try
            {
                if (File.Exists(lnkPath)) File.Delete(lnkPath);
            }
            catch
            {
            }
        }

        static void RemoveRegistryEntry()
        {
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(UninstallKeyPath, false);
            }
            catch
            {
            }
        }

        static void ScheduleSelfDelete(string installDir, bool removeDir)
        {
            try
            {
                string selfExe = Process.GetCurrentProcess().MainModule.FileName;
                string cmdArgs = removeDir
                    ? "/c ping -n 2 127.0.0.1 >nul & del /f /q \"" + selfExe + "\" & rmdir /s /q \"" + installDir + "\""
                    : "/c ping -n 2 127.0.0.1 >nul & del /f /q \"" + selfExe + "\" & rmdir \"" + installDir + "\" 2>nul";

                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", cmdArgs);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
            }
            catch
            {
            }
        }
    }
}
