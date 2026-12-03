using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace DshInstaller
{
    internal static class ProfileInstaller
    {
        private const string StartMarker = "# >>> dsh-v1.5 managed UI block";
        private const string EndMarker = "# <<< dsh-v1.5 managed UI block";

        private static readonly string[] BackupFiles = new string[]
        {
            "package.json",
            "cordis.patch.yml",
            "cordis.yml",
            "pnpm-workspace.yaml"
        };

        public static void ValidatePayloadProfile(Layout layout, InstallManifest manifest, InstallLog log)
        {
            string payloadProfile = Path.Combine(layout.PayloadDirectory, "profile");
            if (!Directory.Exists(payloadProfile))
            {
                throw new WrapperException(5, "安装包缺少 payload/profile");
            }

            string payloadDigest = ComputeProfileDigest(payloadProfile);
            log.Info("payload profile digest：" + payloadDigest);
            if (!string.Equals(payloadDigest, manifest.profileDigest, StringComparison.Ordinal))
            {
                throw new WrapperException(
                    5,
                    "payload/profile 与 install-manifest.json 的 profileDigest 不一致（实际 " +
                    payloadDigest + "）");
            }

            log.Info("payload profile digest 校验通过：" + payloadDigest);

            string payloadPatchPath = Path.Combine(payloadProfile, "cordis.patch.yml");
            string payloadPackagePath = Path.Combine(payloadProfile, "package.json");
            if (!File.Exists(payloadPatchPath))
            {
                throw new WrapperException(5, "安装包缺少 payload/profile/cordis.patch.yml");
            }

            if (!File.Exists(payloadPackagePath))
            {
                throw new WrapperException(5, "安装包缺少 payload/profile/package.json");
            }

            EnsureManagedBlock(File.ReadAllText(payloadPatchPath, Encoding.UTF8));
        }

        public static void Install(Layout layout, InstallManifest manifest, InstallLog log)
        {
            ValidatePayloadProfile(layout, manifest, log);
            string payloadProfile = Path.Combine(layout.PayloadDirectory, "profile");
            string payloadPatchPath = Path.Combine(payloadProfile, "cordis.patch.yml");
            string payloadPackagePath = Path.Combine(payloadProfile, "package.json");
            string payloadPatch = File.ReadAllText(payloadPatchPath, Encoding.UTF8);

            bool existed = Directory.Exists(layout.ProfileDirectory);
            string backupDirectory = null;
            if (existed)
            {
                try
                {
                    backupDirectory = BackupExistingProfile(layout.ProfileDirectory, layout.BackupRoot, log);
                }
                catch (Exception exception)
                {
                    throw new WrapperException(5, "备份现有 profile 失败：" + exception.Message);
                }
            }

            try
            {
                Directory.CreateDirectory(layout.ProfileDirectory);
                File.Copy(payloadPackagePath, Path.Combine(layout.ProfileDirectory, "package.json"), true);

                string destinationPatchPath = Path.Combine(layout.ProfileDirectory, "cordis.patch.yml");
                if (File.Exists(destinationPatchPath))
                {
                    WriteText(
                        destinationPatchPath,
                        MergePatch(File.ReadAllText(destinationPatchPath, Encoding.UTF8), payloadPatch));
                }
                else
                {
                    File.Copy(payloadPatchPath, destinationPatchPath, true);
                }

                CopyIfAbsent(
                    Path.Combine(payloadProfile, "cordis.yml"),
                    Path.Combine(layout.ProfileDirectory, "cordis.yml"));
                CopyIfAbsent(
                    Path.Combine(payloadProfile, "pnpm-workspace.yaml"),
                    Path.Combine(layout.ProfileDirectory, "pnpm-workspace.yaml"));

                string payloadNodeModules = Path.Combine(payloadProfile, "node_modules");
                if (Directory.Exists(payloadNodeModules))
                {
                    RemoveDirectory(Path.Combine(layout.ProfileDirectory, "node_modules", "@local", "dsh-laser-report"));
                    CopyDirectoryOverwrite(payloadNodeModules, Path.Combine(layout.ProfileDirectory, "node_modules"));
                }

                foreach (string file in Directory.GetFiles(payloadProfile))
                {
                    string name = Path.GetFileName(file);
                    if (name == "package.json" || name == "cordis.patch.yml" ||
                        name == "cordis.yml" || name == "pnpm-workspace.yaml")
                    {
                        continue;
                    }

                    File.Copy(file, Path.Combine(layout.ProfileDirectory, name), true);
                }

                foreach (string directory in Directory.GetDirectories(payloadProfile))
                {
                    string name = Path.GetFileName(directory);
                    if (name == "node_modules")
                    {
                        continue;
                    }

                    CopyDirectoryOverwrite(directory, Path.Combine(layout.ProfileDirectory, name));
                }

                VerifyInstalled(layout, payloadProfile, payloadPatch, !existed, manifest, log);
                log.Info(
                    "profile 安装完成：" + layout.ProfileDirectory +
                    "（备份：" + (backupDirectory == null ? "无" : backupDirectory) + "）");
            }
            catch (Exception exception)
            {
                log.Error("profile 安装失败：" + exception.Message);
                try
                {
                    RestoreProfile(layout.ProfileDirectory, backupDirectory, existed, log);
                }
                catch (Exception restoreException)
                {
                    log.Error("恢复 profile 备份失败：" + restoreException.Message);
                }

                if (exception is WrapperException)
                {
                    throw;
                }

                throw new WrapperException(5, "profile 安装失败：" + exception.Message);
            }
        }

        private static void EnsureManagedBlock(string payloadPatch)
        {
            if (payloadPatch.IndexOf(StartMarker, StringComparison.Ordinal) < 0 ||
                payloadPatch.IndexOf(EndMarker, StringComparison.Ordinal) < 0)
            {
                throw new WrapperException(5, "payload/profile/cordis.patch.yml 缺少 dsh-v1.5 托管块标记");
            }
        }

        public static string MergePatch(string existing, string payloadBlock)
        {
            string block = payloadBlock.TrimEnd('\r', '\n');
            int start = FindLineStart(existing, StartMarker, 0);
            int end = start < 0 ? -1 : FindLineStart(existing, EndMarker, start + StartMarker.Length);
            if (start < 0 && end < 0)
            {
                if (existing.Length == 0)
                {
                    return block + Environment.NewLine;
                }

                string prefix = existing;
                if (!prefix.EndsWith("\n", StringComparison.Ordinal))
                {
                    prefix += Environment.NewLine;
                }

                return prefix + Environment.NewLine + block + Environment.NewLine;
            }

            if (start < 0 || end < 0)
            {
                throw new WrapperException(5, "现有 cordis.patch.yml 的 dsh-v1.5 托管块标记不完整");
            }

            int endExclusive = LineEndExclusive(existing, end);
            return existing.Substring(0, start) + block + Environment.NewLine + existing.Substring(endExclusive);
        }

        private static int FindLineStart(string text, string marker, int from)
        {
            int index = text.IndexOf(marker, from, StringComparison.Ordinal);
            while (index >= 0)
            {
                if (index == 0 || text[index - 1] == '\n')
                {
                    return index;
                }

                index = text.IndexOf(marker, index + 1, StringComparison.Ordinal);
            }

            return -1;
        }

        private static int LineEndExclusive(string text, int lineStart)
        {
            int newline = text.IndexOf('\n', lineStart);
            return newline < 0 ? text.Length : newline + 1;
        }

        private static void VerifyInstalled(
            Layout layout,
            string payloadProfile,
            string payloadPatch,
            bool freshInstall,
            InstallManifest manifest,
            InstallLog log)
        {
            string block = payloadPatch.Trim();
            foreach (string file in Directory.GetFiles(payloadProfile, "*", SearchOption.AllDirectories))
            {
                string relative = RelativePath(payloadProfile, file);
                string destination = Path.Combine(layout.ProfileDirectory, relative.Replace('/', '\\'));
                if (relative == "cordis.patch.yml")
                {
                    string text = File.ReadAllText(destination, Encoding.UTF8);
                    if (text.IndexOf(block, StringComparison.Ordinal) < 0)
                    {
                        throw new WrapperException(5, "cordis.patch.yml 未包含完整的 dsh-v1.5 托管 UI 块");
                    }

                    continue;
                }

                if (!File.Exists(destination))
                {
                    throw new WrapperException(5, "profile 文件缺失：" + relative);
                }

                if (!freshInstall && (relative == "cordis.yml" || relative == "pnpm-workspace.yaml"))
                {
                    continue;
                }

                string expected = Verification.Sha256File(file);
                string actual = Verification.Sha256File(destination);
                if (!string.Equals(expected, actual, StringComparison.OrdinalIgnoreCase))
                {
                    throw new WrapperException(5, "profile 文件校验失败：" + relative);
                }
            }

            if (freshInstall)
            {
                string installedDigest = ComputeProfileDigest(layout.ProfileDirectory);
                if (!string.Equals(installedDigest, manifest.profileDigest, StringComparison.Ordinal))
                {
                    throw new WrapperException(5, "安装后的 profileDigest 与安装清单不符");
                }

                log.Info("安装后 profileDigest 校验通过：" + installedDigest);
            }
        }

        private static string BackupExistingProfile(string profileDirectory, string backupRoot, InstallLog log)
        {
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            string backupDirectory = Path.Combine(backupRoot, "profile-" + stamp);
            int suffix = 0;
            while (Directory.Exists(backupDirectory))
            {
                suffix++;
                backupDirectory = Path.Combine(backupRoot, "profile-" + stamp + "-" + suffix.ToString(CultureInfo.InvariantCulture));
            }

            Directory.CreateDirectory(backupDirectory);
            foreach (string name in BackupFiles)
            {
                string source = Path.Combine(profileDirectory, name);
                if (File.Exists(source))
                {
                    File.Copy(source, Path.Combine(backupDirectory, name), true);
                }
            }

            string laser = Path.Combine(profileDirectory, "node_modules", "@local", "dsh-laser-report");
            if (Directory.Exists(laser))
            {
                CopyDirectoryOverwrite(
                    laser,
                    Path.Combine(backupDirectory, "node_modules", "@local", "dsh-laser-report"));
            }

            log.Info("已备份现有 profile：" + backupDirectory);
            return backupDirectory;
        }

        private static void RestoreProfile(
            string profileDirectory,
            string backupDirectory,
            bool existed,
            InstallLog log)
        {
            if (!existed)
            {
                RemoveDirectory(profileDirectory);
                log.Warn("已删除本次新建的 profile（未发现原有 profile）");
                return;
            }

            if (backupDirectory == null || !Directory.Exists(backupDirectory))
            {
                return;
            }

            foreach (string name in BackupFiles)
            {
                string backup = Path.Combine(backupDirectory, name);
                string destination = Path.Combine(profileDirectory, name);
                if (File.Exists(backup))
                {
                    File.Copy(backup, destination, true);
                }
                else if (File.Exists(destination))
                {
                    File.Delete(destination);
                }
            }

            string backupLaser = Path.Combine(backupDirectory, "node_modules", "@local", "dsh-laser-report");
            string destinationLaser = Path.Combine(profileDirectory, "node_modules", "@local", "dsh-laser-report");
            RemoveDirectory(destinationLaser);
            if (Directory.Exists(backupLaser))
            {
                CopyDirectoryOverwrite(backupLaser, destinationLaser);
            }

            log.Info("已从备份恢复 profile：" + backupDirectory);
        }

        private static void CopyIfAbsent(string source, string destination)
        {
            if (!File.Exists(destination) && File.Exists(source))
            {
                File.Copy(source, destination, false);
            }
        }

        private static void WriteText(string path, string text)
        {
            string directory = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(directory))
            {
                Directory.CreateDirectory(directory);
            }

            File.WriteAllText(path, text, new UTF8Encoding(false));
        }

        private static void CopyDirectoryOverwrite(string source, string destination)
        {
            Directory.CreateDirectory(destination);
            foreach (string file in Directory.GetFiles(source))
            {
                File.Copy(file, Path.Combine(destination, Path.GetFileName(file)), true);
            }

            foreach (string directory in Directory.GetDirectories(source))
            {
                CopyDirectoryOverwrite(directory, Path.Combine(destination, Path.GetFileName(directory)));
            }
        }

        private static void RemoveDirectory(string path)
        {
            if (!Directory.Exists(path))
            {
                return;
            }

            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    Directory.Delete(path, true);
                    return;
                }
                catch (IOException)
                {
                    Thread.Sleep(100);
                }
                catch (UnauthorizedAccessException)
                {
                    Thread.Sleep(100);
                }
            }

            Directory.Delete(path, true);
        }

        public static string ComputeProfileDigest(string root)
        {
            List<string> files = new List<string>(Directory.GetFiles(root, "*", SearchOption.AllDirectories));
            List<string> relatives = new List<string>(files.Count);
            foreach (string file in files)
            {
                relatives.Add(RelativePath(root, file));
            }

            relatives.Sort(StringComparer.Ordinal);

            using (MemoryStream buffer = new MemoryStream())
            {
                foreach (string relative in relatives)
                {
                    string full = Path.Combine(root, relative.Replace('/', '\\'));
                    FileAttributes attributes = File.GetAttributes(full);
                    if ((attributes & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new WrapperException(5, "profile 中出现符号链接：" + relative);
                    }

                    byte[] pathBytes = Encoding.UTF8.GetBytes(relative);
                    buffer.Write(pathBytes, 0, pathBytes.Length);
                    buffer.WriteByte(0);
                    byte[] hashBytes = Encoding.UTF8.GetBytes(Verification.Sha256File(full));
                    buffer.Write(hashBytes, 0, hashBytes.Length);
                    buffer.WriteByte(0x0a);
                }

                byte[] digest;
                using (SHA256 sha = SHA256.Create())
                {
                    digest = sha.ComputeHash(buffer.ToArray());
                }

                StringBuilder builder = new StringBuilder(digest.Length * 2);
                for (int index = 0; index < digest.Length; index++)
                {
                    builder.Append(digest[index].ToString("x2", CultureInfo.InvariantCulture));
                }

                return "sha256:" + builder.ToString();
            }
        }

        private static string RelativePath(string root, string file)
        {
            string normalizedRoot = root.TrimEnd('\\', '/');
            return file.Substring(normalizedRoot.Length + 1).Replace('\\', '/');
        }
    }
}
