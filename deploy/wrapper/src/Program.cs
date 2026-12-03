using System;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace DshInstaller
{
    internal sealed class Options
    {
        public bool Silent;
        public bool TestMode;
        public string TestRoot;

        public static bool TryParse(string[] args, out Options options, out string error)
        {
            options = new Options();
            error = null;
            foreach (string argument in args)
            {
                if (string.Equals(argument, "/S", StringComparison.OrdinalIgnoreCase))
                {
                    options.Silent = true;
                    continue;
                }

#if DSH_WRAPPER_TEST
                if (string.Equals(argument, "/test-mode", StringComparison.OrdinalIgnoreCase))
                {
                    options.TestMode = true;
                    continue;
                }

                if (argument.StartsWith("/test-root=", StringComparison.OrdinalIgnoreCase))
                {
                    options.TestRoot = argument.Substring("/test-root=".Length);
                    continue;
                }
#endif

                error = "未知参数：" + argument;
                return false;
            }

#if DSH_WRAPPER_TEST
            if (options.TestMode)
            {
                if (string.IsNullOrEmpty(options.TestRoot))
                {
                    error = "测试模式缺少 /test-root=<绝对路径>";
                    return false;
                }

                if (!Path.IsPathRooted(options.TestRoot))
                {
                    error = "测试模式的 /test-root 必须是绝对路径";
                    return false;
                }

                if (!Directory.Exists(options.TestRoot))
                {
                    error = "测试模式的 /test-root 目录不存在：" + options.TestRoot;
                    return false;
                }

                options.Silent = true;
            }
            else if (!string.IsNullOrEmpty(options.TestRoot))
            {
                error = "使用 /test-root 必须同时指定 /test-mode";
                return false;
            }
#endif
            return true;
        }

        public static bool HasSilent(string[] args)
        {
            foreach (string argument in args)
            {
                if (string.Equals(argument, "/S", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }

            return false;
        }
    }

    internal sealed class InstallerForm : Form
    {
        private readonly Installer installer;
        private readonly Label statusLabel;
        private readonly ProgressBar progressBar;
        private int exitCode = 1;

        public InstallerForm(Installer installer)
        {
            this.installer = installer;
            Text = "安装 DSH v1.5";
            ClientSize = new Size(560, 170);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            ControlBox = false;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;

            statusLabel = new Label();
            statusLabel.AutoSize = false;
            statusLabel.Dock = DockStyle.Fill;
            statusLabel.TextAlign = ContentAlignment.MiddleCenter;
            statusLabel.Text = "准备安装…";

            progressBar = new ProgressBar();
            progressBar.Dock = DockStyle.Bottom;
            progressBar.Style = ProgressBarStyle.Marquee;
            progressBar.MarqueeAnimationSpeed = 30;
            progressBar.Height = 22;

            Controls.Add(statusLabel);
            Controls.Add(progressBar);
            Shown += OnShown;
        }

        public int ExitCode
        {
            get { return exitCode; }
        }

        public void SetStatus(string message)
        {
            if (IsDisposed)
            {
                return;
            }

            if (InvokeRequired)
            {
                try
                {
                    BeginInvoke(new Action<string>(SetStatus), new object[] { message });
                }
                catch (InvalidOperationException)
                {
                }

                return;
            }

            statusLabel.Text = message;
        }

        private void OnShown(object sender, EventArgs e)
        {
            Thread thread = new Thread(RunInstaller);
            thread.IsBackground = true;
            thread.Start();
        }

        private void RunInstaller()
        {
            int code = installer.Run();
            try
            {
                BeginInvoke(new Action<int>(Finish), new object[] { code });
            }
            catch (InvalidOperationException)
            {
            }
        }

        private void Finish(int code)
        {
            exitCode = code;
            if (code == 0)
            {
                MessageBox.Show(
                    this,
                    "DSH v1.5 安装完成。",
                    "安装 DSH v1.5",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
            }
            else
            {
                string detail = installer.FailureMessage;
                if (string.IsNullOrEmpty(detail))
                {
                    detail = "安装失败。";
                }

                if (!string.IsNullOrEmpty(installer.LogPath))
                {
                    detail += Environment.NewLine + Environment.NewLine + "日志：" + installer.LogPath;
                }

                MessageBox.Show(
                    this,
                    detail,
                    "安装 DSH v1.5 失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }

            Close();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool silentRequested = Options.HasSilent(args);
            Options options;
            string error;
            if (!Options.TryParse(args, out options, out error))
            {
                if (silentRequested)
                {
                    return 2;
                }

                MessageBox.Show(
                    error + Environment.NewLine + Environment.NewLine + Usage(),
                    "安装 DSH v1.5",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return 2;
            }

            if (options.Silent)
            {
                return new Installer(options).Run();
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Installer installer = new Installer(options);
            InstallerForm form = new InstallerForm(installer);
            installer.Progress = form.SetStatus;
            Application.Run(form);
            return form.ExitCode;
        }

        private static string Usage()
        {
#if DSH_WRAPPER_TEST
            return "用法：Install-DSH-v1.5.exe [/S] [/test-mode /test-root=<绝对路径>]";
#else
            return "用法：Install-DSH-v1.5.exe [/S]";
#endif
        }
    }
}
