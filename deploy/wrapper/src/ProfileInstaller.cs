using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace DshInstaller
{
    internal static class ProfileInstaller
    {
        private const string StartMarker = "# >>> dsh-v1.5 managed UI block";
        private const string EndMarker = "# <<< dsh-v1.5 managed UI block";
        private const string LaserRelativePath = "@local/dsh-laser-report";
        private const int MaxBackups = 5;

        private static readonly string[] ConfigFiles = new string[]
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

            VerifyVendorArchives(manifest, payloadProfile);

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

            string payloadPatch = ReadText(payloadPatchPath);
            ValidateManagedMarkers(payloadPatch, "payload/profile/cordis.patch.yml", true);
            YamlValidator.Validate(payloadPatch, "payload/profile/cordis.patch.yml");
        }

        private static void VerifyVendorArchives(InstallManifest manifest, string payloadProfile)
        {
            if (manifest.plugins == null)
            {
                return;
            }

            string root = Path.GetFullPath(payloadProfile).TrimEnd('\\', '/');
            string prefix = root + Path.DirectorySeparatorChar;
            foreach (PluginInfo plugin in manifest.plugins)
            {
                if (plugin == null || plugin.source == null || !plugin.enabled)
                {
                    continue;
                }

                if (!string.Equals(plugin.source.type, "file", StringComparison.Ordinal))
                {
                    continue;
                }

                string reference = plugin.source.@ref;
                string fullPath = Path.GetFullPath(
                    Path.Combine(payloadProfile, reference.Replace('/', Path.DirectorySeparatorChar)));
                if (!fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    throw new WrapperException(5, "install-manifest.json 的 vendor 包路径越界：" + reference);
                }

                if (!File.Exists(fullPath))
                {
                    throw new WrapperException(
                        5,
                        "安装包缺少 vendor 包：" + reference + "（插件 " + plugin.name + "）");
                }
            }
        }

        public static void Install(Layout layout, InstallManifest manifest, InstallLog log)
        {
            ValidatePayloadProfile(layout, manifest, log);

            string payloadProfile = Path.Combine(layout.PayloadDirectory, "profile");
            string payloadPackagePath = Path.Combine(payloadProfile, "package.json");
            string payloadPatchPath = Path.Combine(payloadProfile, "cordis.patch.yml");
            string payloadNodeModules = Path.Combine(payloadProfile, "node_modules");
            string profileDirectory = layout.ProfileDirectory;
            string destinationPatchPath = Path.Combine(profileDirectory, "cordis.patch.yml");
            bool existed = Directory.Exists(profileDirectory);

            bool payloadPatchHasBom;
            string payloadPatch = ReadText(payloadPatchPath, out payloadPatchHasBom);

            string mergedPatch = payloadPatch;
            bool mergedPatchHasBom = payloadPatchHasBom;
            if (existed && File.Exists(destinationPatchPath))
            {
                bool existingPatchHasBom;
                string existingPatch = ReadText(destinationPatchPath, out existingPatchHasBom);
                ValidateManagedMarkers(existingPatch, "profile/cordis.patch.yml", false);
                mergedPatch = MergePatch(existingPatch, payloadPatch);
                mergedPatchHasBom = existingPatchHasBom;
            }

            // 规格 §5.6：写任何东西之前先用 YAML 语法校验；非法时原文件一个字节都不动。
            YamlValidator.Validate(mergedPatch, "profile/cordis.patch.yml");
            log.Info("cordis.patch.yml 校验通过");

            string backupDirectory = null;
            if (existed)
            {
                try
                {
                    backupDirectory = BackupExistingProfile(profileDirectory, layout.BackupRoot, log);
                    PruneBackups(layout.BackupRoot, log);
                }
                catch (Exception ex)
                {
                    throw new WrapperException(5, "备份现有 profile 失败：" + ex.Message);
                }
            }

            List<string> createdFiles = new List<string>();
            List<string> createdDirectories = new List<string>();

            try
            {
                EnsureDirectoryTracked(profileDirectory, createdDirectories);

                AtomicCopy(
                    payloadPackagePath,
                    Path.Combine(profileDirectory, "package.json"),
                    createdFiles,
                    createdDirectories);

                if (File.Exists(destinationPatchPath))
                {
                    AtomicWriteText(destinationPatchPath, mergedPatch, mergedPatchHasBom, createdFiles, createdDirectories);
                }
                else
                {
                    AtomicCopy(payloadPatchPath, destinationPatchPath, createdFiles, createdDirectories);
                }

                CopyIfAbsent(
                    Path.Combine(payloadProfile, "cordis.yml"),
                    Path.Combine(profileDirectory, "cordis.yml"),
                    createdFiles,
                    createdDirectories);
                CopyIfAbsent(
                    Path.Combine(payloadProfile, "pnpm-workspace.yaml"),
                    Path.Combine(profileDirectory, "pnpm-workspace.yaml"),
                    createdFiles,
                    createdDirectories);

                ApplyNodeModules(payloadNodeModules, profileDirectory, createdFiles, createdDirectories);

                foreach (string file in Directory.GetFiles(payloadProfile))
                {
                    string name = Path.GetFileName(file);
                    if (IsCopiedConfig(name))
                    {
                        continue;
                    }

                    AtomicCopy(file, Path.Combine(profileDirectory, name), createdFiles, createdDirectories);
                }

                foreach (string directory in Directory.GetDirectories(payloadProfile))
                {
                    if (string.Equals(Path.GetFileName(directory), "node_modules", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    CopyTree(
                        directory,
                        Path.Combine(profileDirectory, Path.GetFileName(directory)),
                        null,
                        createdFiles,
                        createdDirectories);
                }

                VerifyInstalled(layout, manifest, payloadProfile, payloadPatch, !existed, log);

                log.Info(
                    "profile 安装完成：" + profileDirectory +
                    (backupDirectory == null ? string.Empty : "（备份：" + backupDirectory + "）"));
            }
            catch (Exception ex)
            {
                WrapperException wrapper = ex as WrapperException;
                string reason = wrapper != null ? wrapper.Message : ex.Message;
                log.Error("profile 安装失败：" + reason);
                UndoCreated(createdFiles, createdDirectories, log);
                try
                {
                    RestoreProfile(profileDirectory, backupDirectory, existed, log);
                }
                catch (Exception restoreError)
                {
                    log.Error("恢复 profile 备份失败：" + restoreError.Message);
                }

                if (wrapper != null)
                {
                    throw;
                }

                throw new WrapperException(5, "profile 安装失败：" + ex.Message);
            }
        }

        public static string MergePatch(string existing, string payloadBlock)
        {
            string block = payloadBlock.TrimEnd('\r', '\n');
            string newLine = NewLineFor(existing);
            int start = FindLineStart(existing, StartMarker, 0);
            int end = start < 0 ? -1 : FindLineStart(existing, EndMarker, start + StartMarker.Length);

            if (start < 0 && end < 0)
            {
                if (existing.Length == 0)
                {
                    return block + newLine;
                }

                string prefix = existing;
                if (!prefix.EndsWith("\n", StringComparison.Ordinal))
                {
                    prefix += newLine;
                }

                return prefix + newLine + block + newLine;
            }

            if (start < 0 || end < 0)
            {
                throw new WrapperException(5, "现有 cordis.patch.yml 的 dsh-v1.5 托管块标记不完整");
            }

            int endExclusive = LineEndExclusive(existing, end);
            return existing.Substring(0, start) + block + newLine + existing.Substring(endExclusive);
        }

        public static string ComputeProfileDigest(string root)
        {
            if (!Directory.Exists(root))
            {
                throw new WrapperException(5, "profile 目录不存在：" + root);
            }

            List<string> files = new List<string>();
            WalkFiles(root, files);
            files.Sort(StringComparer.Ordinal);

            using (SHA256 sha = SHA256.Create())
            {
                foreach (string file in files)
                {
                    string relative = RelativePath(root, file);
                    byte[] pathBytes = Encoding.UTF8.GetBytes(relative);
                    byte[] hashBytes = Encoding.UTF8.GetBytes(Verification.Sha256File(file));
                    sha.TransformBlock(pathBytes, 0, pathBytes.Length, null, 0);
                    sha.TransformBlock(new byte[] { 0 }, 0, 1, null, 0);
                    sha.TransformBlock(hashBytes, 0, hashBytes.Length, null, 0);
                    sha.TransformBlock(new byte[] { 10 }, 0, 1, null, 0);
                }

                sha.TransformFinalBlock(new byte[0], 0, 0);
                StringBuilder builder = new StringBuilder(sha.Hash.Length * 2);
                foreach (byte value in sha.Hash)
                {
                    builder.Append(value.ToString("x2", CultureInfo.InvariantCulture));
                }

                return "sha256:" + builder.ToString();
            }
        }

        private static void ApplyNodeModules(
            string payloadNodeModules,
            string profileDirectory,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            if (!Directory.Exists(payloadNodeModules))
            {
                return;
            }

            string destinationNodeModules = Path.Combine(profileDirectory, "node_modules");
            EnsureDirectoryTracked(destinationNodeModules, createdDirectories);

            string payloadLaser = Path.Combine(payloadNodeModules, LaserRelativePath);
            string destinationLaser = Path.Combine(destinationNodeModules, LaserRelativePath);
            if (Directory.Exists(payloadLaser))
            {
                ReplaceDirectory(payloadLaser, destinationLaser, createdDirectories);
            }

            CopyTree(payloadNodeModules, destinationNodeModules, LaserRelativePath, createdFiles, createdDirectories);
        }

        private static void ReplaceDirectory(string source, string destination, List<string> createdDirectories)
        {
            string parent = Path.GetDirectoryName(destination);
            EnsureDirectoryTracked(parent, createdDirectories);

            string staging = Path.Combine(parent, ".dsh-laser-new-" + Guid.NewGuid().ToString("N"));
            try
            {
                CopyDirectoryOverwrite(source, staging);
                if (Directory.Exists(destination))
                {
                    RemoveDirectory(destination);
                }

                Directory.Move(staging, destination);
            }
            finally
            {
                if (Directory.Exists(staging))
                {
                    RemoveDirectory(staging);
                }
            }
        }

        private static void VerifyInstalled(
            Layout layout,
            InstallManifest manifest,
            string payloadProfile,
            string payloadPatch,
            bool freshInstall,
            InstallLog log)
        {
            string profileDirectory = layout.ProfileDirectory;
            string expectedBlock = payloadPatch.Trim();

            foreach (string source in Directory.GetFiles(payloadProfile, "*", SearchOption.AllDirectories))
            {
                string relative = RelativePath(payloadProfile, source);
                string destination = Path.Combine(profileDirectory, relative.Replace('/', Path.DirectorySeparatorChar));

                if (string.Equals(relative, "cordis.patch.yml", StringComparison.Ordinal))
                {
                    string installedPatch = ReadText(destination);
                    if (installedPatch.IndexOf(expectedBlock, StringComparison.Ordinal) < 0)
                    {
                        throw new WrapperException(5, "安装后的 cordis.patch.yml 缺少 dsh-v1.5 托管块");
                    }

                    continue;
                }

                if (!File.Exists(destination))
                {
                    throw new WrapperException(5, "安装后的 profile 缺少文件：" + relative);
                }

                if (!freshInstall &&
                    (string.Equals(relative, "cordis.yml", StringComparison.Ordinal) ||
                     string.Equals(relative, "pnpm-workspace.yaml", StringComparison.Ordinal)))
                {
                    continue;
                }

                if (!string.Equals(Verification.Sha256File(source), Verification.Sha256File(destination), StringComparison.Ordinal))
                {
                    throw new WrapperException(5, "安装后的文件校验失败：" + relative);
                }
            }

            if (freshInstall)
            {
                string digest = ComputeProfileDigest(profileDirectory);
                if (!string.Equals(digest, manifest.profileDigest, StringComparison.Ordinal))
                {
                    throw new WrapperException(5, "安装后的 profileDigest 与安装清单不符（实际 " + digest + "）");
                }
            }

            VerifyPlugins(profileDirectory, manifest, log);
            log.Info("已校验安装后的 profile");
        }

        private static void VerifyPlugins(string profileDirectory, InstallManifest manifest, InstallLog log)
        {
            if (manifest.plugins == null)
            {
                return;
            }

            foreach (PluginInfo plugin in manifest.plugins)
            {
                if (plugin == null || plugin.source == null || !plugin.enabled)
                {
                    continue;
                }

                if (!string.Equals(plugin.source.type, "file", StringComparison.Ordinal))
                {
                    continue;
                }

                string relative = Path.Combine(
                    "node_modules",
                    plugin.name.Replace('/', Path.DirectorySeparatorChar),
                    "package.json");
                string packageJsonPath = Path.Combine(profileDirectory, relative);
                if (!File.Exists(packageJsonPath))
                {
                    throw new WrapperException(5, "插件未安装：" + plugin.name);
                }

                string installedVersion;
                try
                {
                    installedVersion = ReadPackageVersion(packageJsonPath);
                }
                catch (Exception ex)
                {
                    throw new WrapperException(5, "无法读取插件版本：" + plugin.name + "（" + ex.Message + "）");
                }

                if (!string.Equals(installedVersion, plugin.version, StringComparison.Ordinal))
                {
                    throw new WrapperException(
                        5,
                        "插件版本与安装清单不符：" + plugin.name + " 期望 " + plugin.version +
                        "，实际 " + (installedVersion ?? "未知"));
                }

                log.Info("插件版本校验通过：" + plugin.name + " " + installedVersion);
            }
        }

        private static string ReadPackageVersion(string path)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            Dictionary<string, object> package = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
            if (package == null)
            {
                return null;
            }

            object value;
            if (!package.TryGetValue("version", out value) || value == null)
            {
                return null;
            }

            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        private static string BackupExistingProfile(string profileDirectory, string backupRoot, InstallLog log)
        {
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            string backupDirectory = Path.Combine(backupRoot, "profile-" + stamp);
            int suffix = 1;
            while (Directory.Exists(backupDirectory))
            {
                backupDirectory = Path.Combine(backupRoot, "profile-" + stamp + "-" + suffix.ToString(CultureInfo.InvariantCulture));
                suffix++;
            }

            Directory.CreateDirectory(backupDirectory);
            foreach (string name in ConfigFiles)
            {
                string source = Path.Combine(profileDirectory, name);
                if (File.Exists(source))
                {
                    File.Copy(source, Path.Combine(backupDirectory, name), true);
                }
            }

            string laserSource = Path.Combine(profileDirectory, "node_modules", LaserRelativePath);
            if (Directory.Exists(laserSource))
            {
                CopyDirectoryOverwrite(
                    laserSource,
                    Path.Combine(backupDirectory, "node_modules", LaserRelativePath));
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
                if (Directory.Exists(profileDirectory))
                {
                    RemoveDirectory(profileDirectory);
                    log.Warn("已撤销新建的 profile：" + profileDirectory);
                }

                return;
            }

            if (string.IsNullOrEmpty(backupDirectory) || !Directory.Exists(backupDirectory))
            {
                log.Warn("没有可用的 profile 备份，跳过恢复");
                return;
            }

            foreach (string name in ConfigFiles)
            {
                string source = Path.Combine(backupDirectory, name);
                string destination = Path.Combine(profileDirectory, name);
                if (File.Exists(source))
                {
                    File.Copy(source, destination, true);
                }
                else if (File.Exists(destination))
                {
                    File.Delete(destination);
                }
            }

            string destinationLaser = Path.Combine(profileDirectory, "node_modules", LaserRelativePath);
            string backupLaser = Path.Combine(backupDirectory, "node_modules", LaserRelativePath);
            if (Directory.Exists(destinationLaser))
            {
                RemoveDirectory(destinationLaser);
            }

            if (Directory.Exists(backupLaser))
            {
                CopyDirectoryOverwrite(backupLaser, destinationLaser);
            }

            log.Info("已从备份恢复 profile：" + backupDirectory);
        }

        private static void PruneBackups(string backupRoot, InstallLog log)
        {
            if (!Directory.Exists(backupRoot))
            {
                return;
            }

            string[] directories = Directory.GetDirectories(backupRoot, "profile-*");
            if (directories.Length <= MaxBackups)
            {
                return;
            }

            Array.Sort(directories, CompareBackups);
            int removeCount = directories.Length - MaxBackups;
            for (int index = 0; index < removeCount; index++)
            {
                try
                {
                    RemoveDirectory(directories[index]);
                    log.Info("已清理过期备份：" + directories[index]);
                }
                catch (Exception ex)
                {
                    log.Warn("清理过期备份失败（不致命）：" + directories[index] + "：" + ex.Message);
                }
            }
        }

        private static int CompareBackups(string left, string right)
        {
            int leftSuffix;
            int rightSuffix;
            string leftStamp = BackupStamp(left, out leftSuffix);
            string rightStamp = BackupStamp(right, out rightSuffix);
            int stampCompare = string.CompareOrdinal(leftStamp, rightStamp);
            if (stampCompare != 0)
            {
                return stampCompare;
            }

            return leftSuffix.CompareTo(rightSuffix);
        }

        private static string BackupStamp(string path, out int suffix)
        {
            const string prefix = "profile-";
            string name = Path.GetFileName(path);
            suffix = 0;
            if (name.Length < prefix.Length + 15 || !name.StartsWith(prefix, StringComparison.Ordinal))
            {
                return name;
            }

            string stamp = name.Substring(prefix.Length, 15);
            string rest = name.Substring(prefix.Length + 15);
            if (rest.Length > 1 && rest[0] == '-')
            {
                int.TryParse(rest.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out suffix);
            }

            return stamp;
        }

        private static void UndoCreated(
            List<string> createdFiles,
            List<string> createdDirectories,
            InstallLog log)
        {
            for (int index = createdFiles.Count - 1; index >= 0; index--)
            {
                try
                {
                    if (File.Exists(createdFiles[index]))
                    {
                        File.Delete(createdFiles[index]);
                    }
                }
                catch (Exception ex)
                {
                    log.Warn("回滚删除新文件失败：" + createdFiles[index] + "：" + ex.Message);
                }
            }

            createdDirectories.Sort(delegate(string left, string right)
            {
                int depth = PathDepth(right).CompareTo(PathDepth(left));
                if (depth != 0)
                {
                    return depth;
                }

                return right.Length.CompareTo(left.Length);
            });

            foreach (string directory in createdDirectories)
            {
                try
                {
                    if (Directory.Exists(directory) && Directory.GetFileSystemEntries(directory).Length == 0)
                    {
                        Directory.Delete(directory);
                    }
                }
                catch (Exception ex)
                {
                    log.Warn("回滚删除新目录失败：" + directory + "：" + ex.Message);
                }
            }
        }

        private static void ValidateManagedMarkers(string text, string label, bool requireBlock)
        {
            int startCount = CountMarkerLines(text, StartMarker);
            int endCount = CountMarkerLines(text, EndMarker);
            if (startCount == 1 && endCount == 1)
            {
                return;
            }

            if (!requireBlock && startCount == 0 && endCount == 0)
            {
                return;
            }

            if (startCount == 0 && endCount == 0)
            {
                throw new WrapperException(5, label + " 缺少 dsh-v1.5 托管块标记");
            }

            if (startCount > 1 || endCount > 1)
            {
                throw new WrapperException(5, label + " 的 dsh-v1.5 托管块标记重复");
            }

            throw new WrapperException(5, label + " 的 dsh-v1.5 托管块标记不完整");
        }

        private static int CountMarkerLines(string text, string marker)
        {
            int count = 0;
            int index = 0;
            while (true)
            {
                int found = FindLineStart(text, marker, index);
                if (found < 0)
                {
                    return count;
                }

                count++;
                index = found + marker.Length;
            }
        }

        private static int FindLineStart(string text, string marker, int from)
        {
            int index = from;
            while (index < text.Length)
            {
                int found = text.IndexOf(marker, index, StringComparison.Ordinal);
                if (found < 0)
                {
                    return -1;
                }

                if (found == 0 || text[found - 1] == '\n')
                {
                    return found;
                }

                index = found + marker.Length;
            }

            return -1;
        }

        private static int LineEndExclusive(string text, int lineStart)
        {
            int index = lineStart;
            while (index < text.Length && text[index] != '\n')
            {
                index++;
            }

            return index < text.Length ? index + 1 : index;
        }

        private static string NewLineFor(string text)
        {
            if (text.IndexOf("\r\n", StringComparison.Ordinal) >= 0)
            {
                return "\r\n";
            }

            if (text.IndexOf('\n') >= 0)
            {
                return "\n";
            }

            return Environment.NewLine;
        }

        private static void CopyIfAbsent(
            string source,
            string destination,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            if (File.Exists(destination))
            {
                return;
            }

            AtomicCopy(source, destination, createdFiles, createdDirectories);
        }

        private static void AtomicCopy(
            string source,
            string destination,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            EnsureDirectoryTracked(Path.GetDirectoryName(destination), createdDirectories);
            bool existed = File.Exists(destination);
            string temporary = destination + ".dsh-new-" + Guid.NewGuid().ToString("N");
            try
            {
                File.Copy(source, temporary, false);
                if (existed)
                {
                    File.Replace(temporary, destination, null);
                }
                else
                {
                    File.Move(temporary, destination);
                    createdFiles.Add(destination);
                }
            }
            finally
            {
                if (File.Exists(temporary))
                {
                    File.Delete(temporary);
                }
            }
        }

        private static void AtomicWriteText(
            string path,
            string text,
            bool hasBom,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            EnsureDirectoryTracked(Path.GetDirectoryName(path), createdDirectories);
            string temporary = path + ".dsh-new-" + Guid.NewGuid().ToString("N");
            try
            {
                File.WriteAllText(temporary, text, new UTF8Encoding(hasBom));
                File.Replace(temporary, path, null);
            }
            finally
            {
                if (File.Exists(temporary))
                {
                    File.Delete(temporary);
                }
            }
        }

        private static void EnsureDirectoryTracked(string directory, List<string> createdDirectories)
        {
            if (string.IsNullOrEmpty(directory) || Directory.Exists(directory))
            {
                return;
            }

            string parent = Path.GetDirectoryName(directory);
            if (!string.IsNullOrEmpty(parent) && !string.Equals(parent, directory, StringComparison.Ordinal))
            {
                EnsureDirectoryTracked(parent, createdDirectories);
            }

            if (!Directory.Exists(directory))
            {
                Directory.CreateDirectory(directory);
                createdDirectories.Add(directory);
            }
        }

        private static void CopyTree(
            string source,
            string destination,
            string excludeRelative,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            CopyTreeCore(source, source, destination, excludeRelative, createdFiles, createdDirectories);
        }

        private static void CopyTreeCore(
            string root,
            string sourceDirectory,
            string destinationDirectory,
            string excludeRelative,
            List<string> createdFiles,
            List<string> createdDirectories)
        {
            EnsureDirectoryTracked(destinationDirectory, createdDirectories);

            foreach (string file in Directory.GetFiles(sourceDirectory))
            {
                string relative = RelativePath(root, file);
                if (IsExcluded(relative, excludeRelative))
                {
                    continue;
                }

                AtomicCopy(
                    file,
                    Path.Combine(destinationDirectory, Path.GetFileName(file)),
                    createdFiles,
                    createdDirectories);
            }

            foreach (string directory in Directory.GetDirectories(sourceDirectory))
            {
                string relative = RelativePath(root, directory);
                if (IsExcluded(relative, excludeRelative))
                {
                    continue;
                }

                CopyTreeCore(
                    root,
                    directory,
                    Path.Combine(destinationDirectory, Path.GetFileName(directory)),
                    excludeRelative,
                    createdFiles,
                    createdDirectories);
            }
        }

        private static bool IsExcluded(string relative, string excludeRelative)
        {
            if (excludeRelative == null)
            {
                return false;
            }

            return string.Equals(relative, excludeRelative, StringComparison.Ordinal) ||
                   relative.StartsWith(excludeRelative + "/", StringComparison.Ordinal);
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
            Exception lastError = null;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    if (!Directory.Exists(path))
                    {
                        return;
                    }

                    Directory.Delete(path, true);
                    return;
                }
                catch (IOException ex)
                {
                    lastError = ex;
                }
                catch (UnauthorizedAccessException ex)
                {
                    lastError = ex;
                }

                if (attempt < 4)
                {
                    Thread.Sleep(100);
                }
            }

            if (lastError != null)
            {
                throw lastError;
            }
        }

        private static bool IsCopiedConfig(string name)
        {
            foreach (string candidate in ConfigFiles)
            {
                if (string.Equals(candidate, name, StringComparison.Ordinal))
                {
                    return true;
                }
            }

            return false;
        }

        private static void WalkFiles(string directory, List<string> files)
        {
            foreach (string file in Directory.GetFiles(directory))
            {
                FileAttributes attributes = File.GetAttributes(file);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    throw new WrapperException(5, "profile 中出现符号链接：" + file);
                }

                files.Add(file);
            }

            foreach (string child in Directory.GetDirectories(directory))
            {
                FileAttributes attributes = File.GetAttributes(child);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    throw new WrapperException(5, "profile 中出现符号链接：" + child);
                }

                WalkFiles(child, files);
            }
        }

        private static string RelativePath(string root, string path)
        {
            string fullRoot = Path.GetFullPath(root).TrimEnd('\\', '/');
            string fullPath = Path.GetFullPath(path);
            if (!fullPath.StartsWith(fullRoot + "\\", StringComparison.OrdinalIgnoreCase) &&
                !fullPath.StartsWith(fullRoot + "/", StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(5, "路径不在预期目录内：" + path);
            }

            return fullPath.Substring(fullRoot.Length + 1).Replace('\\', '/');
        }

        private static int PathDepth(string path)
        {
            int depth = 0;
            foreach (char value in path)
            {
                if (value == '\\' || value == '/')
                {
                    depth++;
                }
            }

            return depth;
        }

        private static string ReadText(string path)
        {
            bool hasBom;
            return ReadText(path, out hasBom);
        }

        private static string ReadText(string path, out bool hasBom)
        {
            byte[] bytes = File.ReadAllBytes(path);
            hasBom = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF;
            int offset = hasBom ? 3 : 0;
            UTF8Encoding encoding = new UTF8Encoding(false, true);
            return encoding.GetString(bytes, offset, bytes.Length - offset);
        }
    }
}
