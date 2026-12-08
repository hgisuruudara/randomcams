# Sends a file straight to a Windows printer as RAW data, so the printer gets the
# receipt as ESC/POS and the Windows driver adds no page size, margins or scaling.
#   powershell -File rawprint.ps1 -Printer "SK58" -File receipt.bin
#   powershell -File rawprint.ps1 -List
param([string]$Printer, [string]$File, [switch]$List)
$ErrorActionPreference = 'Stop'

if ($List) {
  try { Get-Printer | ForEach-Object { $_.Name } }
  catch { Get-CimInstance Win32_Printer | ForEach-Object { $_.Name } }
  exit 0
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TillRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr h, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] buf, int n, out int written);

  public static void Send(string printer, byte[] data) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero))
      throw new Exception("Windows has no printer called '" + printer + "' (error " + Marshal.GetLastWin32Error() + ").");
    try {
      DOCINFO di = new DOCINFO();
      di.pDocName = "Receipt";
      di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0) {
        int err = Marshal.GetLastWin32Error();
        // 1804: the driver (a v4 driver) takes no RAW data. XPS_PASS also hands the bytes
        // to the printer unchanged.
        if (err == 1804) {
          di.pDataType = "XPS_PASS";
          err = StartDocPrinter(h, 1, di) == 0 ? Marshal.GetLastWin32Error() : 0;
        }
        if (err != 0) throw new Exception("The printer did not accept the receipt (error " + err + ").");
      }
      try {
        StartPagePrinter(h);
        int written;
        if (!WritePrinter(h, data, data.Length, out written) || written != data.Length)
          throw new Exception("Sending to the printer failed (error " + Marshal.GetLastWin32Error() + ").");
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@

try {
  [TillRawPrint]::Send($Printer, [System.IO.File]::ReadAllBytes($File))
} catch {
  $m = $_.Exception.Message
  if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
  [Console]::Error.WriteLine($m)
  exit 1
}
