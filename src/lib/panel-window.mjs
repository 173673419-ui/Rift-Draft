import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

function buildFocusWindowEncodedCommand() {
  const psScript = [
    "$src = @'",
    'using System;',
    'using System.Text;',
    'using System.Runtime.InteropServices;',
    'public static class RiftFocus {',
    '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int w, int h, uint flags);',
    '  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  public static bool FocusByTitle() {',
    '    IntPtr target = IntPtr.Zero;',
    '    bool completed = EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {',
    '      if (!IsWindowVisible(hWnd)) return true;',
    '      int len = GetWindowTextLength(hWnd);',
    '      if (len <= 0) return true;',
    '      StringBuilder sb = new StringBuilder(len + 1);',
    '      GetWindowText(hWnd, sb, sb.Capacity);',
    '      string title = sb.ToString();',
    '      if (title.StartsWith("RiftDraft · 国服 BP 助手", StringComparison.OrdinalIgnoreCase)) {',
    '        target = hWnd;',
    '        return false;',
    '      }',
    '      return true;',
    '    }, IntPtr.Zero);',
    '    if (target == IntPtr.Zero && !completed) throw new InvalidOperationException("EnumWindows failed");',
    '    if (target == IntPtr.Zero) return false;',
    '    if (IsIconic(target)) ShowWindow(target, 9);',
    '    // Windows may block focus changes from background apps. Raise once without pinning.',
    '    const int GWL_EXSTYLE = -20, WS_EX_TOPMOST = 8;',
    '    const uint keepBoundsAndFocus = 0x0001 | 0x0002 | 0x0010;',
    '    if (!SetForegroundWindow(target) && (GetWindowLong(target, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0) {',
    '      SetWindowPos(target, new IntPtr(-1), 0, 0, 0, 0, keepBoundsAndFocus);',
    '      SetWindowPos(target, new IntPtr(-2), 0, 0, 0, 0, keepBoundsAndFocus);',
    '    }',
    '    return true;',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $src -Language CSharp -ErrorAction Stop',
    '$ErrorActionPreference = "Stop"',
    'if ([RiftFocus]::FocusByTitle()) { exit 0 } else { exit 2 }',
  ].join('\n');
  return Buffer.from(psScript, 'utf16le').toString('base64');
}

export async function focusPanel() {
  if (process.platform !== 'win32') return false;
  try {
    await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-EncodedCommand', buildFocusWindowEncodedCommand(),
    ], { windowsHide: true, timeout: 5000 });
    return true;
  } catch (err) {
    // Only exit 2 confirms a completed search with no matching window.
    if (err.code === 2) return false;
    throw err;
  }
}

export async function wakePanel({ isOpen, open, focus = focusPanel }) {
  // Recheck after the asynchronous search in case the tray just opened a panel.
  if (!(await focus()) && !isOpen()) open();
}
