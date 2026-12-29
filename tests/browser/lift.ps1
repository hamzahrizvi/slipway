# Windows only, started by pages.ts and ended with it. A browser starts many of its threads at the lowest priority, and its
# other threads wait for them. While other programs keep every processor busy those get no time at all, and the browser stands
# still: a page does not load, a press waits, a tab does not close, for up to minutes. No setting of the browser changes that.
# So twice a second every such thread of the processes below $args[0], this test run, gets the normal priority. They
# do little, so nothing else is slower for it.
(Get-Process -Id $PID).PriorityClass = 'High'
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices;
public static class Lift {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry { public uint size, usage, id; public IntPtr heap; public uint module, threads, parent; public int priority; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name; }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint what, uint process);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr list, ref Entry e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr list, ref Entry e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  /// False when the run is gone.
  public static bool Once(int run) {
    var parent = new Dictionary<int, int>();
    IntPtr list = CreateToolhelp32Snapshot(2, 0); // all processes
    var e = new Entry(); e.size = (uint)Marshal.SizeOf(typeof(Entry));
    for (bool more = Process32FirstW(list, ref e); more; more = Process32NextW(list, ref e)) parent[(int)e.id] = (int)e.parent;
    CloseHandle(list);
    foreach (Process p in Process.GetProcesses()) using (p) {
      int above = p.Id;
      for (int n = 0; n < 12 && above != run && parent.TryGetValue(above, out above); n++) { }
      if (above != run) continue;
      foreach (ProcessThread t in p.Threads) {
        if (t.BasePriority > 6) continue; // 8 is normal, 4 is what these have
        try { t.PriorityLevel = ThreadPriorityLevel.Normal; } catch (Exception) { } // it has ended
      }
    }
    return parent.ContainsKey(run);
  }
}
'@
'ready'
while ([Lift]::Once($args[0])) { Start-Sleep -Milliseconds 500 }
