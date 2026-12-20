using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AkariDraftTray
{
    sealed class TrayOptions
    {
        public int Port = 3842;
        public bool NoOpen = false;
        public bool NoElevate = false;
        public bool ElevatedAttempt = false;
        public bool SmokeTest = false;
        public List<string> RawArgs = new List<string>();
    }

    sealed class TrayAppContext : ApplicationContext
    {
        private const string AppVersion = RiftDraftMeta.BuildVersion.Value;
        private const string IconResourceName = "RiftDraft.icon.ico";
        private const string UninstallKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\RiftDraft";
        private const int HotUpdateExitCode = 42;

        private readonly TrayOptions opts;
        private readonly string baseDir;
        private readonly string runtimeNodeExe;
        private readonly string appServerScript;
        private readonly string legacyServerExe;
        private readonly string appUrl;
        private readonly object procLock = new object();
        private readonly object trayLock = new object();
        private readonly SynchronizationContext uiCtx;

        private Process serverProc;
        private NotifyIcon trayIcon;
        private Icon loadedIcon;
        private volatile bool exiting = false;
        private volatile bool restarting = false;
        private volatile bool applyingHotUpdate = false;
        private bool balloonShown = false;
        private int lastOpenTick = 0;

        public TrayAppContext(TrayOptions options)
        {
            this.opts = options;
            this.baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            this.runtimeNodeExe = Path.Combine(this.baseDir, "runtime", "rift-draft-node.exe");
            this.appServerScript = Path.Combine(this.baseDir, "app", "server.cjs");
            this.legacyServerExe = Path.Combine(this.baseDir, "rift-draft-server.exe");
            this.appUrl = "http://127.0.0.1:" + this.opts.Port;
            this.uiCtx = SynchronizationContext.Current;

            this.loadedIcon = LoadAppIcon();
            BuildTrayIcon();

            Application.ApplicationExit += OnApplicationExit;
            SystemEvents.SessionEnding += OnSessionEnding;

            TryApplyPendingAppUpdate();
            StartServerProcess();
            WaitAndOpenAsync(true);
        }

        private Icon LoadAppIcon()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream(IconResourceName))
                {
                    if (s != null) return new Icon(s);
                }
            }
            catch
            {
            }
            try
            {
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return SystemIcons.Application;
            }
        }

        private void BuildTrayIcon()
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem openItem = new ToolStripMenuItem("打开面板");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { TrayHostHelper.OpenAppWindow(appUrl); };
            menu.Items.Add(openItem);

            ToolStripMenuItem logsItem = new ToolStripMenuItem("打开日志目录");
            logsItem.Click += delegate { OpenLogsFolder(); };
            menu.Items.Add(logsItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem restartItem = new ToolStripMenuItem("重启后台服务");
            restartItem.Click += delegate { RestartServer(); };
            menu.Items.Add(restartItem);

            ToolStripMenuItem exitItem = new ToolStripMenuItem("退出 RiftDraft");
            exitItem.Click += delegate { ExitApp(); };
            menu.Items.Add(exitItem);

            trayIcon = new NotifyIcon();
            trayIcon.Icon = loadedIcon;
            trayIcon.Text = "RiftDraft v" + AppVersion + "（运行中）";
            trayIcon.ContextMenuStrip = menu;
            trayIcon.Visible = true;
            trayIcon.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    OpenAppWindowDebounced();
                }
            };
        }

        private void OpenAppWindowDebounced()
        {
            int now = Environment.TickCount;
            if (unchecked(now - lastOpenTick) < 1000 && lastOpenTick != 0) return;
            lastOpenTick = now;
            TrayHostHelper.OpenAppWindow(appUrl);
        }

        private void OpenLogsFolder()
        {
            try
            {
                string logsDir = Path.Combine(baseDir, "logs");
                Directory.CreateDirectory(logsDir);
                ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "\"" + logsDir + "\"");
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch
            {
            }
        }

        private string ReadCurrentAppVersion()
        {
            try
            {
                string metaPath = Path.Combine(baseDir, "app", "app-meta.json");
                if (File.Exists(metaPath))
                {
                    string json = File.ReadAllText(metaPath);
                    System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(
                        json,
                        "\"version\"\\s*:\\s*\"([^\"]+)\""
                    );
                    if (m.Success && !string.IsNullOrEmpty(m.Groups[1].Value))
                    {
                        return m.Groups[1].Value.Trim();
                    }
                }
            }
            catch
            {
            }
            return AppVersion;
        }

        private void UpdateInstalledVersionMetadata(string version)
        {
            lock (trayLock)
            {
                if (trayIcon != null)
                {
                    try
                    {
                        trayIcon.Text = "RiftDraft v" + version + "（运行中）";
                    }
                    catch
                    {
                    }
                }
            }
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallKeyPath, true))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayVersion", version);
                    }
                }
            }
            catch
            {
            }
        }

        private bool TryApplyPendingAppUpdate()
        {
            string appDir = Path.Combine(baseDir, "app");
            string pendingDir = Path.Combine(baseDir, "app-pending");
            string backupDir = Path.Combine(baseDir, "app-backup");
            if (!Directory.Exists(pendingDir)) return false;

            string pendingEntry = Path.Combine(pendingDir, "server.cjs");
            if (!File.Exists(pendingEntry))
            {
                try { Directory.Delete(pendingDir, true); } catch { }
                return false;
            }

            Thread.Sleep(150);
            try
            {
                if (Directory.Exists(backupDir))
                {
                    Directory.Delete(backupDir, true);
                }
                if (Directory.Exists(appDir))
                {
                    Directory.Move(appDir, backupDir);
                }
                Directory.Move(pendingDir, appDir);
                if (Directory.Exists(backupDir))
                {
                    try { Directory.Delete(backupDir, true); } catch { }
                }
                string newVer = ReadCurrentAppVersion();
                UpdateInstalledVersionMetadata(newVer);
                return true;
            }
            catch
            {
                try
                {
                    if (!Directory.Exists(appDir) && Directory.Exists(backupDir))
                    {
                        Directory.Move(backupDir, appDir);
                    }
                }
                catch
                {
                }
                return false;
            }
        }

        private void HandleHotUpdateRestart()
        {
            if (exiting || applyingHotUpdate) return;
            applyingHotUpdate = true;
            restarting = true;
            Thread worker = new Thread(delegate()
            {
                try
                {
                    StopServerProcess();
                    TryApplyPendingAppUpdate();
                    StartServerProcess();
                    bool ready = TrayHostHelper.WaitForServerReady(opts.Port, 15000);
                    if (ready && !exiting)
                    {
                        string ver = ReadCurrentAppVersion();
                        ShowBalloonSafe(
                            2200,
                            "RiftDraft 已完成轻量更新",
                            "已无缝切换至 v" + ver + "。",
                            ToolTipIcon.Info
                        );
                    }
                }
                finally
                {
                    restarting = false;
                    applyingHotUpdate = false;
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void StartServerProcess()
        {
            lock (procLock)
            {
                bool useSplitRuntime = File.Exists(runtimeNodeExe) && File.Exists(appServerScript);
                string exeToRun = useSplitRuntime ? runtimeNodeExe : legacyServerExe;
                if (!File.Exists(exeToRun))
                {
                    MessageBox.Show(
                        "未找到后台服务文件：\n" + exeToRun + "\n\n请重新运行安装包修复。",
                        "RiftDraft 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    ExitApp();
                    return;
                }

                string args = useSplitRuntime
                    ? "\"" + appServerScript + "\" --port " + opts.Port + " --no-open --no-elevate"
                    : "--port " + opts.Port + " --no-open --no-elevate";
                ProcessStartInfo psi = new ProcessStartInfo(exeToRun, args);
                psi.WorkingDirectory = baseDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;

                try
                {
                    Process p = Process.Start(psi);
                    if (p != null)
                    {
                        p.EnableRaisingEvents = true;
                        p.Exited += delegate(object s, EventArgs e)
                        {
                            if (exiting || restarting || applyingHotUpdate) return;
                            int code = -1;
                            try { code = p.ExitCode; } catch { }
                            if (code == HotUpdateExitCode)
                            {
                                HandleHotUpdateRestart();
                                return;
                            }
                            if (code == 0)
                            {
                                DispatchExit();
                            }
                        };
                    }
                    serverProc = p;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "启动后台服务失败：\n" + ex.Message,
                        "RiftDraft 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    ExitApp();
                }
            }
        }

        private void StopServerProcess()
        {
            lock (procLock)
            {
                if (serverProc == null) return;
                try
                {
                    if (!serverProc.HasExited)
                    {
                        serverProc.Kill();
                        serverProc.WaitForExit(3000);
                    }
                }
                catch
                {
                }
                try
                {
                    serverProc.Dispose();
                }
                catch
                {
                }
                serverProc = null;
            }
        }

        private void DispatchExit()
        {
            if (uiCtx != null)
            {
                try
                {
                    uiCtx.Post(delegate { ExitApp(); }, null);
                    return;
                }
                catch
                {
                }
            }
            ExitApp();
        }

        private void ShowBalloonSafe(int timeoutMs, string title, string text, ToolTipIcon icon)
        {
            lock (trayLock)
            {
                if (exiting || trayIcon == null) return;
                try
                {
                    trayIcon.ShowBalloonTip(timeoutMs, title, text, icon);
                }
                catch
                {
                }
            }
        }

        private void WaitAndOpenAsync(bool showBalloonOnFirstStart)
        {
            Thread worker = new Thread(delegate()
            {
                bool ready = TrayHostHelper.WaitForServerReady(opts.Port, 15000);
                if (exiting) return;

                if (ready)
                {
                    if (!opts.NoOpen)
                    {
                        TrayHostHelper.OpenAppWindow(appUrl);
                    }
                    if (showBalloonOnFirstStart && !balloonShown)
                    {
                        balloonShown = true;
                        ShowBalloonSafe(
                            2500,
                            "RiftDraft 已在后台运行",
                            "关闭面板后服务仍会保留在托盘；右键托盘图标可随时重启或退出。",
                            ToolTipIcon.Info
                        );
                    }
                }
                else
                {
                    ShowBalloonSafe(
                        3500,
                        "RiftDraft 后台启动较慢",
                        "请稍后点击托盘图标重试打开面板，或右键打开日志目录排查。",
                        ToolTipIcon.Warning
                    );
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void RestartServer()
        {
            if (exiting) return;
            restarting = true;
            try
            {
                StopServerProcess();
                StartServerProcess();
            }
            finally
            {
                restarting = false;
            }
            WaitAndOpenAsync(false);
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            StopServerProcess();
        }

        private void OnApplicationExit(object sender, EventArgs e)
        {
            Cleanup();
        }

        private void ExitApp()
        {
            if (exiting) return;
            exiting = true;
            Cleanup();
            Application.Exit();
        }

        private void Cleanup()
        {
            try
            {
                SystemEvents.SessionEnding -= OnSessionEnding;
            }
            catch
            {
            }
            StopServerProcess();
            lock (trayLock)
            {
                if (trayIcon != null)
                {
                    try
                    {
                        trayIcon.Visible = false;
                        trayIcon.Dispose();
                    }
                    catch
                    {
                    }
                    trayIcon = null;
                }
                if (loadedIcon != null)
                {
                    try
                    {
                        loadedIcon.Dispose();
                    }
                    catch
                    {
                    }
                    loadedIcon = null;
                }
            }
        }
    }

    static class TrayHostHelper
    {
        public static bool IsServerListening(int port, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/status");
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        public static bool WaitForServerReady(int port, int maxWaitMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < maxWaitMs)
            {
                if (IsServerListening(port, 500)) return true;
                Thread.Sleep(150);
            }
            return false;
        }

        public static bool IsAdministrator()
        {
            try
            {
                WindowsIdentity identity = WindowsIdentity.GetCurrent();
                WindowsPrincipal principal = new WindowsPrincipal(identity);
                return principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch
            {
                return false;
            }
        }

        public static void OpenAppWindow(string url)
        {
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i]))
                {
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo(
                            candidates[i],
                            "--app=" + url + " --window-size=560,860"
                        );
                        psi.UseShellExecute = false;
                        Process.Start(psi);
                        return;
                    }
                    catch
                    {
                    }
                }
            }
            try
            {
                ProcessStartInfo fallback = new ProcessStartInfo(url);
                fallback.UseShellExecute = true;
                Process.Start(fallback);
            }
            catch
            {
            }
        }

        public static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            if (arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }
    }

    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            TrayOptions opts = new TrayOptions();
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i];
                    opts.RawArgs.Add(a);
                    if (string.Equals(a, "--no-open", StringComparison.OrdinalIgnoreCase))
                    {
                        opts.NoOpen = true;
                    }
                    else if (string.Equals(a, "--no-elevate", StringComparison.OrdinalIgnoreCase))
                    {
                        opts.NoElevate = true;
                    }
                    else if (string.Equals(a, "--elevated-attempt", StringComparison.OrdinalIgnoreCase))
                    {
                        opts.ElevatedAttempt = true;
                    }
                    else if (string.Equals(a, "--smoke-test", StringComparison.OrdinalIgnoreCase))
                    {
                        opts.SmokeTest = true;
                        opts.NoOpen = true;
                    }
                    else if (string.Equals(a, "--port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                    {
                        string next = args[++i];
                        opts.RawArgs.Add(next);
                        int parsed;
                        if (int.TryParse(next, out parsed) && parsed > 0 && parsed <= 65535)
                        {
                            opts.Port = parsed;
                        }
                    }
                }
            }

            // 1. 单实例检测：已运行则直接拉起小窗并退出
            if (!opts.SmokeTest && TrayHostHelper.IsServerListening(opts.Port, 700))
            {
                if (!opts.NoOpen)
                {
                    TrayHostHelper.OpenAppWindow("http://127.0.0.1:" + opts.Port);
                }
                return 0;
            }

            // 2. 纯 GUI 方式请求管理员权限（无黑框/无 PowerShell 闪屏）
            if (!opts.SmokeTest && !opts.NoElevate && !opts.ElevatedAttempt && !TrayHostHelper.IsAdministrator())
            {
                try
                {
                    List<string> fwd = new List<string>();
                    for (int i = 0; i < opts.RawArgs.Count; i++)
                    {
                        fwd.Add(TrayHostHelper.QuoteArg(opts.RawArgs[i]));
                    }
                    fwd.Add("--elevated-attempt");

                    ProcessStartInfo psi = new ProcessStartInfo(Application.ExecutablePath, string.Join(" ", fwd.ToArray()));
                    psi.WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory;
                    psi.UseShellExecute = true;
                    psi.Verb = "runas";
                    Process.Start(psi);
                    return 0;
                }
                catch (Win32Exception)
                {
                    // 用户取消 UAC，降级为普通模式启动
                }
                catch
                {
                }
            }

            // 3. 自动化冒烟测试模式：验证后台隐藏启动、/api/status 200 及退出时清理子进程
            if (opts.SmokeTest)
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
                string runtimeNode = Path.Combine(baseDir, "runtime", "rift-draft-node.exe");
                string appScript = Path.Combine(baseDir, "app", "server.cjs");
                string legacyServer = Path.Combine(baseDir, "rift-draft-server.exe");
                bool useSplit = File.Exists(runtimeNode) && File.Exists(appScript);
                string exeToRun = useSplit ? runtimeNode : legacyServer;
                if (!File.Exists(exeToRun)) return 2;

                Process proc = null;
                try
                {
                    string launchArgs = useSplit
                        ? "\"" + appScript + "\" --port " + opts.Port + " --no-open --no-elevate"
                        : "--port " + opts.Port + " --no-open --no-elevate";
                    ProcessStartInfo psi = new ProcessStartInfo(exeToRun, launchArgs);
                    psi.WorkingDirectory = baseDir;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.WindowStyle = ProcessWindowStyle.Hidden;
                    proc = Process.Start(psi);
                    bool ok = TrayHostHelper.WaitForServerReady(opts.Port, 15000);
                    return ok ? 0 : 1;
                }
                finally
                {
                    if (proc != null)
                    {
                        try
                        {
                            if (!proc.HasExited)
                            {
                                proc.Kill();
                                proc.WaitForExit(3000);
                            }
                        }
                        catch
                        {
                        }
                        try
                        {
                            proc.Dispose();
                        }
                        catch
                        {
                        }
                    }
                }
            }

            // 4. 正常系统托盘宿主模式
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TrayAppContext(opts));
            return 0;
        }
    }
}
