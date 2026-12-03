using System;
using System.IO;
using System.Reflection;

namespace DshInstaller
{
    internal static class Shortcuts
    {
        public const string Description = "DSH v1.5 本地工作台";

        public static void Create(string shortcutPath, string targetPath, string workingDirectory, InstallLog log)
        {
            try
            {
                string directory = Path.GetDirectoryName(shortcutPath);
                if (!string.IsNullOrEmpty(directory))
                {
                    Directory.CreateDirectory(directory);
                }

                if (File.Exists(shortcutPath))
                {
                    File.Delete(shortcutPath);
                }

                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null)
                {
                    throw new InvalidOperationException("WScript.Shell 不可用");
                }

                object shell = Activator.CreateInstance(shellType);
                dynamic shortcut = shellType.InvokeMember(
                    "CreateShortcut",
                    BindingFlags.InvokeMethod,
                    null,
                    shell,
                    new object[] { shortcutPath });
                shortcut.TargetPath = targetPath;
                shortcut.WorkingDirectory = workingDirectory;
                shortcut.Description = Description;
                shortcut.IconLocation = targetPath + ",0";
                shortcut.Save();
                log.Info("已创建快捷方式：" + shortcutPath);
            }
            catch (Exception exception)
            {
                log.Warn("创建快捷方式失败（不致命）：" + shortcutPath + "：" + exception.Message);
            }
        }
    }
}
