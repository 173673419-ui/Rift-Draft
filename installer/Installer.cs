using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AkariDraftSetup
{
    public class InstallOptions
    {
        public string InstallDir;
        public bool CreateDesktopShortcut = true;
        public bool CreateStartMenuShortcut = true;
        public bool LaunchAfterInstall = true;
        public bool WriteRegistry = true;
        public bool Silent = false;
    }

    static class InstallerCore
    {
        public const string AppName = "RiftDraft";
        public const string AppVersion = RiftDraftMeta.BuildVersion.Value;
        public const string AppDescription = "RiftDraft 国服 BP 助手";
        public const string Publisher = "RiftDraft";
        public const string PayloadResourceName = "RiftDraft.payload.zip";
        public const string IconResourceName = "RiftDraft.icon.ico";
        public const string UninstallKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\RiftDraft";

        public static string GetDefaultInstallDir()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                AppName
            );
        }

        public static void RunInstall(InstallOptions opts, Action<int, string> onProgress)
        {
            string targetDir = Path.GetFullPath(opts.InstallDir.Trim());
            string exePath = Path.Combine(targetDir, "RiftDraft.exe");
            string serverExePath = Path.Combine(targetDir, "rift-draft-server.exe");
            string runtimeNodePath = Path.Combine(targetDir, "runtime", "rift-draft-node.exe");
            string legacyExePath = Path.Combine(targetDir, "akari-draft.exe");
            string uninstallPath = Path.Combine(targetDir, "uninstall.exe");
            string iconPath = Path.Combine(targetDir, "icon.ico");

            onProgress(10, "正在检查运行中的进程...");
            EnsureProcessesStopped(
                opts.Silent,
                exePath,
                runtimeNodePath,
                serverExePath,
                legacyExePath,
                Path.Combine(targetDir, "AkariDraft.exe"),
                Path.Combine(targetDir, "akari-draft-server.exe")
            );

            Directory.CreateDirectory(targetDir);

            onProgress(25, "正在解压程序文件与离线数据...");
            Assembly asm = Assembly.GetExecutingAssembly();
            long extractedBytes = 0;
            using (Stream stream = asm.GetManifestResourceStream(PayloadResourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("安装包内缺少程序资源：" + PayloadResourceName);
                }

                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = Math.Max(1, archive.Entries.Count);
                    int idx = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        idx++;
                        string normName = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (string.IsNullOrEmpty(normName)) continue;

                        string destPath = Path.GetFullPath(Path.Combine(targetDir, normName));
                        if (!destPath.StartsWith(targetDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) &&
                            !string.Equals(destPath, targetDir, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("检测到非法压缩路径：" + entry.FullName);
                        }

                        if (normName.EndsWith(Path.DirectorySeparatorChar.ToString()))
                        {
                            Directory.CreateDirectory(destPath);
                            continue;
                        }

                        string parent = Path.GetDirectoryName(destPath);
                        if (!string.IsNullOrEmpty(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }

                        // Preserve user's cache/ and logs/ directories if upgrading
                        if (normName.StartsWith("cache" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                            normName.StartsWith("logs" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }

                        entry.ExtractToFile(destPath, true);
                        extractedBytes += entry.Length;

                        int pct = 25 + (int)Math.Round(55.0 * idx / total);
                        onProgress(pct, "正在安装：" + normName);
                    }
                }
            }

            // Remove legacy v0.5.0~v0.8.3 monolithic binaries and stale hot-update staging dirs
            try
            {
                if (File.Exists(legacyExePath)) File.Delete(legacyExePath);
                if (File.Exists(serverExePath)) File.Delete(serverExePath);
                string[] staleDirs = new string[] { "app-pending", "app-staging", "app-backup" };
                for (int i = 0; i < staleDirs.Length; i++)
                {
                    string d = Path.Combine(targetDir, staleDirs[i]);
                    if (Directory.Exists(d)) Directory.Delete(d, true);
                }
            }
            catch
            {
            }

            if (opts.CreateDesktopShortcut)
            {
                onProgress(85, "正在创建桌面快捷方式...");
                string desktopLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    AppName + ".lnk"
                );
                CreateShortcut(desktopLnk, exePath, targetDir, iconPath, AppDescription);
            }

            if (opts.CreateStartMenuShortcut)
            {
                onProgress(90, "正在创建开始菜单快捷方式...");
                string startMenuLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    AppName + ".lnk"
                );
                CreateShortcut(startMenuLnk, exePath, targetDir, iconPath, AppDescription);
            }

            if (opts.WriteRegistry)
            {
                onProgress(95, "正在注册卸载信息...");
                int sizeKb = Math.Max(1, (int)(extractedBytes / 1024));
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallKeyPath))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", AppName);
                        key.SetValue("DisplayVersion", AppVersion);
                        key.SetValue("DisplayIcon", iconPath + ",0");
                        key.SetValue("Publisher", Publisher);
                        key.SetValue("InstallLocation", targetDir);
                        key.SetValue("UninstallString", "\"" + uninstallPath + "\"");
                        key.SetValue("QuietUninstallString", "\"" + uninstallPath + "\" --silent");
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                        key.SetValue("EstimatedSize", sizeKb, RegistryValueKind.DWord);
                    }
                }
            }

            onProgress(100, "安装完成！");

            if (opts.LaunchAfterInstall && File.Exists(exePath))
            {
                ProcessStartInfo psi = new ProcessStartInfo(exePath);
                if (opts.Silent)
                {
                    psi.Arguments = "--no-open";
                }
                psi.WorkingDirectory = targetDir;
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
        }

        private static void RequestGracefulShutdown(int port)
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
                    // Drain response
                }
                Thread.Sleep(400);
            }
            catch
            {
            }
        }

        private static bool HasAnyRunningProcess(string[] procNames)
        {
            foreach (string name in procNames)
            {
                try
                {
                    Process[] procs = Process.GetProcessesByName(name);
                    if (procs.Length > 0) return true;
                }
                catch
                {
                }
            }
            return false;
        }

        private static void EnsureProcessesStopped(bool silent, params string[] targetExes)
        {
            string[] procNames = new string[] { "RiftDraft", "rift-draft-node", "rift-draft-server", "rift-draft", "AkariDraft", "akari-draft-server", "akari-draft" };
            while (true)
            {
                RequestGracefulShutdown(3842);
                bool blocked = StopExistingProcess(targetExes);
                if (!blocked) return;

                // 等待优雅退出完成
                for (int i = 0; i < 10; i++)
                {
                    Thread.Sleep(200);
                    if (!HasAnyRunningProcess(procNames)) return;
                }

                if (silent) return;

                DialogResult choice = MessageBox.Show(
                    "检测到正在运行的 RiftDraft（可能是管理员权限进程），无法自动关闭。\n\n请先右键右下角托盘图标 → 点击「退出 RiftDraft」，然后点“重试”。",
                    AppName + " 安装提示",
                    MessageBoxButtons.RetryCancel,
                    MessageBoxIcon.Warning
                );
                if (choice != DialogResult.Retry)
                {
                    throw new InvalidOperationException("已取消安装：请先退出正在运行的 RiftDraft 后再试。");
                }
            }
        }

        private static bool StopExistingProcess(params string[] targetExes)
        {
            string[] procNames = new string[] { "RiftDraft", "rift-draft-node", "rift-draft-server", "rift-draft", "AkariDraft", "akari-draft-server", "akari-draft" };
            bool anyBlocked = false;
            foreach (string name in procNames)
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
                            // 读取管理员进程 MainModule 或 Kill 被拒绝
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

        private static void CreateShortcut(string lnkPath, string targetPath, string workDir, string iconPath, string desc)
        {
            string parent = Path.GetDirectoryName(lnkPath);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                throw new InvalidOperationException("系统缺少 WScript.Shell COM 组件，无法创建快捷方式。");
            }
            object shell = Activator.CreateInstance(shellType);
            object shortcut = shellType.InvokeMember(
                "CreateShortcut",
                BindingFlags.InvokeMethod,
                null,
                shell,
                new object[] { lnkPath }
            );
            Type scType = shortcut.GetType();
            scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
            scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workDir });
            scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { desc });
            // WindowStyle 1 = Normal (TrayHost is a GUI app with zero console window)
            scType.InvokeMember("WindowStyle", BindingFlags.SetProperty, null, shortcut, new object[] { 1 });
            if (File.Exists(iconPath))
            {
                scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconPath + ",0" });
            }
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);

            Marshal.ReleaseComObject(shortcut);
            Marshal.ReleaseComObject(shell);
        }

        public static Icon LoadEmbeddedIcon()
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
            return SystemIcons.Application;
        }
    }

    public class InstallerForm : Form
    {
        private TextBox pathBox;
        private Button browseBtn;
        private CheckBox desktopChk;
        private CheckBox startMenuChk;
        private CheckBox launchChk;
        private ProgressBar progressBar;
        private Label statusLabel;
        private Button installBtn;
        private Button cancelBtn;
        private bool finished = false;
        private bool installing = false;

        public InstallerForm(InstallOptions initialOpts)
        {
            this.Text = InstallerCore.AppName + " v" + InstallerCore.AppVersion + " 安装向导";
            this.ClientSize = new Size(500, 355);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.MaximizeBox = false;
            this.MinimizeBox = true;
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(19, 27, 38);
            this.ForeColor = Color.FromArgb(230, 237, 246);
            this.Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular);
            Icon appIcon = InstallerCore.LoadEmbeddedIcon();
            this.Icon = appIcon;

            // Header banner
            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 96;
            header.BackColor = Color.FromArgb(12, 17, 24);
            this.Controls.Add(header);

            Panel accentLine = new Panel();
            accentLine.Dock = DockStyle.Bottom;
            accentLine.Height = 2;
            accentLine.BackColor = Color.FromArgb(230, 184, 76);
            header.Controls.Add(accentLine);

            PictureBox iconBox = new PictureBox();
            iconBox.Bounds = new Rectangle(24, 18, 60, 60);
            iconBox.SizeMode = PictureBoxSizeMode.Zoom;
            iconBox.Image = new Icon(appIcon, 64, 64).ToBitmap();
            header.Controls.Add(iconBox);

            Label titleLbl = new Label();
            titleLbl.Text = "RiftDraft  v" + InstallerCore.AppVersion;
            titleLbl.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
            titleLbl.ForeColor = Color.FromArgb(230, 237, 246);
            titleLbl.AutoSize = true;
            titleLbl.Location = new Point(100, 21);
            header.Controls.Add(titleLbl);

            Label subLbl = new Label();
            subLbl.Text = "国服英雄联盟轻量 BP 助手 · 免装 Node.js · 内置离线阵容数据";
            subLbl.Font = new Font("Microsoft YaHei UI", 8.75f, FontStyle.Regular);
            subLbl.ForeColor = Color.FromArgb(142, 161, 185);
            subLbl.AutoSize = true;
            subLbl.Location = new Point(102, 54);
            header.Controls.Add(subLbl);

            // Install directory row
            Label pathLbl = new Label();
            pathLbl.Text = "安装目录（推荐保留默认用户目录，免写权限冲突）：";
            pathLbl.ForeColor = Color.FromArgb(180, 198, 219);
            pathLbl.AutoSize = true;
            pathLbl.Location = new Point(24, 114);
            this.Controls.Add(pathLbl);

            pathBox = new TextBox();
            pathBox.Text = initialOpts.InstallDir;
            pathBox.Bounds = new Rectangle(24, 138, 366, 26);
            pathBox.BackColor = Color.FromArgb(26, 36, 51);
            pathBox.ForeColor = Color.FromArgb(230, 237, 246);
            pathBox.BorderStyle = BorderStyle.FixedSingle;
            this.Controls.Add(pathBox);

            browseBtn = new Button();
            browseBtn.Text = "浏览...";
            browseBtn.Bounds = new Rectangle(398, 137, 78, 26);
            browseBtn.FlatStyle = FlatStyle.Flat;
            browseBtn.FlatAppearance.BorderColor = Color.FromArgb(56, 75, 102);
            browseBtn.BackColor = Color.FromArgb(26, 36, 51);
            browseBtn.ForeColor = Color.FromArgb(230, 237, 246);
            browseBtn.Click += delegate { BrowseFolder(); };
            this.Controls.Add(browseBtn);

            // Checkboxes
            desktopChk = new CheckBox();
            desktopChk.Text = "创建桌面快捷方式（自动带定制图标）";
            desktopChk.Checked = initialOpts.CreateDesktopShortcut;
            desktopChk.AutoSize = true;
            desktopChk.Location = new Point(26, 178);
            this.Controls.Add(desktopChk);

            startMenuChk = new CheckBox();
            startMenuChk.Text = "创建开始菜单快捷方式";
            startMenuChk.Checked = initialOpts.CreateStartMenuShortcut;
            startMenuChk.AutoSize = true;
            startMenuChk.Location = new Point(26, 204);
            this.Controls.Add(startMenuChk);

            launchChk = new CheckBox();
            launchChk.Text = "安装完成后立即启动 RiftDraft";
            launchChk.Checked = initialOpts.LaunchAfterInstall;
            launchChk.AutoSize = true;
            launchChk.Location = new Point(26, 230);
            this.Controls.Add(launchChk);

            // Progress
            progressBar = new ProgressBar();
            progressBar.Bounds = new Rectangle(24, 264, 452, 16);
            progressBar.Minimum = 0;
            progressBar.Maximum = 100;
            progressBar.Value = 0;
            this.Controls.Add(progressBar);

            statusLabel = new Label();
            statusLabel.Text = "就绪，点击“立即安装”开始。";
            statusLabel.ForeColor = Color.FromArgb(142, 161, 185);
            statusLabel.Bounds = new Rectangle(24, 286, 452, 20);
            this.Controls.Add(statusLabel);

            // Buttons
            installBtn = new Button();
            installBtn.Text = "立即安装";
            installBtn.Bounds = new Rectangle(276, 312, 108, 30);
            installBtn.FlatStyle = FlatStyle.Flat;
            installBtn.FlatAppearance.BorderSize = 0;
            installBtn.BackColor = Color.FromArgb(230, 184, 76);
            installBtn.ForeColor = Color.FromArgb(15, 22, 32);
            installBtn.Font = new Font("Microsoft YaHei UI", 9.25f, FontStyle.Bold);
            installBtn.Click += delegate { OnInstallClick(initialOpts.WriteRegistry); };
            this.Controls.Add(installBtn);

            cancelBtn = new Button();
            cancelBtn.Text = "取消";
            cancelBtn.Bounds = new Rectangle(394, 312, 82, 30);
            cancelBtn.FlatStyle = FlatStyle.Flat;
            cancelBtn.FlatAppearance.BorderColor = Color.FromArgb(56, 75, 102);
            cancelBtn.BackColor = Color.FromArgb(26, 36, 51);
            cancelBtn.ForeColor = Color.FromArgb(200, 212, 228);
            cancelBtn.Click += delegate { this.Close(); };
            this.Controls.Add(cancelBtn);

            this.AcceptButton = installBtn;
            this.CancelButton = cancelBtn;
        }

        private void BrowseFolder()
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 RiftDraft 安装目录";
                dlg.SelectedPath = Directory.Exists(pathBox.Text)
                    ? pathBox.Text
                    : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                {
                    string selected = dlg.SelectedPath;
                    if (!selected.EndsWith("RiftDraft", StringComparison.OrdinalIgnoreCase))
                    {
                        selected = Path.Combine(selected, "RiftDraft");
                    }
                    pathBox.Text = selected;
                }
            }
        }

        private void OnInstallClick(bool writeRegistry)
        {
            if (finished)
            {
                this.Close();
                return;
            }
            if (installing) return;

            string dir = pathBox.Text.Trim();
            if (string.IsNullOrEmpty(dir))
            {
                MessageBox.Show(this, "请先指定有效的安装目录。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            installing = true;
            pathBox.Enabled = false;
            browseBtn.Enabled = false;
            desktopChk.Enabled = false;
            startMenuChk.Enabled = false;
            launchChk.Enabled = false;
            installBtn.Enabled = false;
            cancelBtn.Enabled = false;

            InstallOptions opts = new InstallOptions();
            opts.InstallDir = dir;
            opts.CreateDesktopShortcut = desktopChk.Checked;
            opts.CreateStartMenuShortcut = startMenuChk.Checked;
            opts.LaunchAfterInstall = launchChk.Checked;
            opts.WriteRegistry = writeRegistry;

            Thread worker = new Thread(delegate()
            {
                try
                {
                    InstallerCore.RunInstall(opts, delegate(int pct, string msg)
                    {
                        if (!this.IsDisposed)
                        {
                            this.BeginInvoke(new MethodInvoker(delegate()
                            {
                                progressBar.Value = Math.Max(0, Math.Min(100, pct));
                                statusLabel.Text = msg;
                            }));
                        }
                    });

                    if (!this.IsDisposed)
                    {
                        this.BeginInvoke(new MethodInvoker(delegate()
                        {
                            installing = false;
                            finished = true;
                            statusLabel.ForeColor = Color.FromArgb(56, 189, 248);
                            statusLabel.Text = "安装成功！可在桌面双击 RiftDraft 图标启动。";
                            installBtn.Text = "完成";
                            installBtn.Enabled = true;
                            cancelBtn.Visible = false;
                            installBtn.Bounds = new Rectangle(368, 312, 108, 30);
                        }));
                    }
                }
                catch (Exception ex)
                {
                    if (!this.IsDisposed)
                    {
                        this.BeginInvoke(new MethodInvoker(delegate()
                        {
                            installing = false;
                            pathBox.Enabled = true;
                            browseBtn.Enabled = true;
                            desktopChk.Enabled = true;
                            startMenuChk.Enabled = true;
                            launchChk.Enabled = true;
                            installBtn.Enabled = true;
                            cancelBtn.Enabled = true;
                            statusLabel.ForeColor = Color.FromArgb(248, 113, 113);
                            statusLabel.Text = "安装失败：" + ex.Message;
                            MessageBox.Show(this, "安装过程中出错：\n" + ex.Message, "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        }));
                    }
                }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.STA);
            worker.Start();
        }
    }

    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            InstallOptions opts = new InstallOptions();
            opts.InstallDir = InstallerCore.GetDefaultInstallDir();

            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                if (string.Equals(arg, "--silent", StringComparison.OrdinalIgnoreCase))
                {
                    opts.Silent = true;
                }
                else if (string.Equals(arg, "--no-shortcut", StringComparison.OrdinalIgnoreCase))
                {
                    opts.CreateDesktopShortcut = false;
                    opts.CreateStartMenuShortcut = false;
                }
                else if (string.Equals(arg, "--no-launch", StringComparison.OrdinalIgnoreCase))
                {
                    opts.LaunchAfterInstall = false;
                }
                else if (string.Equals(arg, "--no-registry", StringComparison.OrdinalIgnoreCase))
                {
                    opts.WriteRegistry = false;
                }
                else if (string.Equals(arg, "--install-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    opts.InstallDir = args[++i];
                }
            }

            if (opts.Silent)
            {
                try
                {
                    InstallerCore.RunInstall(opts, delegate(int pct, string msg) { });
                    return 0;
                }
                catch (Exception ex)
                {
                    try
                    {
                        string errLog = Path.Combine(Path.GetTempPath(), "rift-draft-setup-error.log");
                        File.WriteAllText(errLog, ex.ToString());
                    }
                    catch
                    {
                    }
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new InstallerForm(opts));
            return 0;
        }
    }
}
