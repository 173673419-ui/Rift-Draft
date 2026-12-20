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

        private readonly TrayOptions opts;
        private readonly string baseDir;
        private readonly string serverExe;
        private readonly string appUrl;
        private readonly object procLock = new object();
        private readonly object trayLock = new object();
        private readonly SynchronizationContext uiCtx;

        private Process serverProc;
        private NotifyIcon trayIcon;
        private Icon loadedIcon;
        private volatile bool exiting = false;
        private volatile bool restarting = false;
        private bool balloonShown = false;
        private int lastOpenTick = 0;

        public TrayAppContext(TrayOptions options)
        {
            this.opts = options;
            this.baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            this.serverExe = Path.Combine(this.baseDir, "rift-draft-server.exe");
            this.appUrl = "http://127.0.0.1:" + this.opts.Port;
            this.uiCtx = SynchronizationContext.Current;

            this.loadedIcon = LoadAppIcon();
            BuildTrayIcon();

            Application.ApplicationExit += OnApplicationExit;
            SystemEvents.SessionEnding += OnSessionEnding;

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

        private void StartServerProcess()
        {
            lock (procLock)
            {
                if (!File.Exists(serverExe))
                {
                    MessageBox.Show(
                        "未找到后台服务文件：\n" + serverExe + "\n\n请重新运行安装包修复。",
                        "RiftDraft 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    ExitApp();
                    return;
                }

                string args = "--port " + opts.Port + " --no-open --no-elevate";
                ProcessStartInfo psi = new ProcessStartInfo(serverExe, args);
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
                            if (exiting || restarting) return;
                            int code = -1;
                            try { code = p.ExitCode; } catch { }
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
                string serverExe = Path.Combine(baseDir, "rift-draft-server.exe");
                if (!File.Exists(serverExe)) return 2;

                Process proc = null;
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(serverExe, "--port " + opts.Port + " --no-open --no-elevate");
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
