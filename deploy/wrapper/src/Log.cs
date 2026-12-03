using System;
using System.Globalization;
using System.IO;
using System.Text;

namespace DshInstaller
{
    internal sealed class InstallLog : IDisposable
    {
        private const int KeepFiles = 10;

        private readonly string directory;
        private readonly string path;
        private readonly StreamWriter writer;

        private InstallLog(string directory, string path, StreamWriter writer)
        {
            this.directory = directory;
            this.path = path;
            this.writer = writer;
        }

        public string Path
        {
            get { return path; }
        }

        public static InstallLog Open(string directory)
        {
            Directory.CreateDirectory(directory);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            string path = System.IO.Path.Combine(directory, "install-" + stamp + ".log");
            int suffix = 0;
            while (File.Exists(path))
            {
                suffix++;
                path = System.IO.Path.Combine(directory, "install-" + stamp + "-" + suffix.ToString(CultureInfo.InvariantCulture) + ".log");
            }

            FileStream stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
            StreamWriter writer = new StreamWriter(stream, new UTF8Encoding(false));
            writer.AutoFlush = true;
            return new InstallLog(directory, path, writer);
        }

        public void Info(string message)
        {
            Write("INFO", message);
        }

        public void Warn(string message)
        {
            Write("WARN", message);
        }

        public void Error(string message)
        {
            Write("ERROR", message);
        }

        private void Write(string level, string message)
        {
            writer.WriteLine(
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture) +
                " [" + level + "] " + message);
        }

        public void Dispose()
        {
            writer.Dispose();
            PruneOldFiles(directory, KeepFiles);
        }

        private static void PruneOldFiles(string directory, int keep)
        {
            string[] files;
            try
            {
                files = Directory.GetFiles(directory, "install-*.log");
            }
            catch (IOException)
            {
                return;
            }
            catch (UnauthorizedAccessException)
            {
                return;
            }

            Array.Sort(files, StringComparer.Ordinal);
            for (int index = 0; index < files.Length - keep; index++)
            {
                try
                {
                    File.Delete(files[index]);
                }
                catch (IOException)
                {
                }
                catch (UnauthorizedAccessException)
                {
                }
            }
        }
    }
}
