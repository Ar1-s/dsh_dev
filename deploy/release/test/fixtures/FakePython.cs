using System;
using System.Text;

internal static class FakePython
{
    private static int Main(string[] args)
    {
        bool bad = Environment.GetEnvironmentVariable("DSH_FAKE_PYTHON_BAD") == "1";
        if (bad)
        {
            Console.Error.WriteLine("ModuleNotFoundError: No module named 'openpyxl'");
            return 1;
        }
        Console.OutputEncoding = Encoding.UTF8;
        Console.WriteLine("PY OK 3.1.5 12.3.0");
        return 0;
    }
}
