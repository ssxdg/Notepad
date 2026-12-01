using System.Text.RegularExpressions;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Text;

namespace SafeVault.Bridge.Automation;

public sealed record DesktopFillRequest(
    string ExpectedExecutablePath,
    string? WindowTitlePattern,
    string Username,
    string Password,
    FieldSelector? UsernameSelector = null,
    FieldSelector? PasswordSelector = null);

public sealed record DesktopPasteRequest(
    string ExpectedExecutablePath,
    string? WindowTitlePattern,
    bool PressTabAfter = false,
    long ExpectedWindowHandle = 0);

public sealed class CredentialFiller(ForegroundWindowInspector inspector)
{
    public AutomationResult CaptureClipboardTarget()
    {
        var (identity, code) = inspector.Inspect();
        if (identity is null) return new(false, code);
        var thread = GetWindowThreadProcessId(new IntPtr(identity.WindowHandle), out _);
        var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
        if (!GetGUIThreadInfo(thread, ref info)) return new(false, "focus-unavailable");
        int? start = null, end = null;
        var className = new StringBuilder(256);
        _ = GetClassName(info.Focus, className, className.Capacity);
        // 标准 Edit/RichEdit 控件可以明确保存选区，浏览器和代码编辑器由原控件保留内部光标。
        if (className.ToString().Contains("edit", StringComparison.OrdinalIgnoreCase))
        {
            var selection = SendMessageTimeout(info.Focus, 0x00B0, IntPtr.Zero, IntPtr.Zero, 2, 200, out var value);
            if (selection != IntPtr.Zero)
            {
                var packed = value.ToUInt64();
                var first = (int)(packed & 0xFFFF);
                var last = (int)((packed >> 16) & 0xFFFF);
                if (first != 0xFFFF && last != 0xFFFF) { start = first; end = last; }
            }
        }
        return new(true, "captured", PasteTarget: new(identity, (info.Focus == IntPtr.Zero ? new IntPtr(identity.WindowHandle) : info.Focus).ToInt64(), start, end));
    }

    public AutomationResult RestoreClipboardTarget(ClipboardPasteTarget target)
    {
        var window = new IntPtr(target.Identity.WindowHandle);
        var focus = new IntPtr(target.FocusedWindowHandle);
        var (identity, code) = inspector.InspectWindow(window);
        if (identity is null) return new(false, code);
        if (identity.ProcessId != target.Identity.ProcessId || !PathsEqual(identity.ExecutablePath, target.Identity.ExecutablePath))
            return new(false, "target-changed");
        if (focus == IntPtr.Zero) focus = window;

        // 激活原窗口后恢复其子输入控件，不能依赖隐藏选择器后的系统焦点顺序。
        var currentThread = GetCurrentThreadId();
        _ = PeekMessage(out _, IntPtr.Zero, 0, 0, 0);
        var targetThread = GetWindowThreadProcessId(window, out _);
        var foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out _);
        var attachedTarget = targetThread != currentThread && AttachThreadInput(currentThread, targetThread, true);
        var attachedForeground = foregroundThread != 0 && foregroundThread != targetThread && foregroundThread != currentThread
            && AttachThreadInput(currentThread, foregroundThread, true);
        var focusThread = GetWindowThreadProcessId(focus, out _);
        var attachedFocus = focusThread != 0 && focusThread != currentThread && focusThread != targetThread && focusThread != foregroundThread
            && AttachThreadInput(currentThread, focusThread, true);
        try
        {
            if (IsIconic(window)) _ = ShowWindowAsync(window, 9);
            else if (!IsWindowVisible(window)) _ = ShowWindowAsync(window, 5);
            // Chrome 的前台激活和渲染子窗口切换可能异步完成，不能在同一瞬间判定失败。
            for (var attempt = 0; attempt < 4 && GetForegroundWindow() != window; attempt++)
            {
                _ = BringWindowToTop(window);
                _ = SetForegroundWindow(window);
                if (GetForegroundWindow() != window) Thread.Sleep(40);
            }
            if (GetForegroundWindow() != window) return new(false, "focus-restore-denied");
            var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
            _ = GetGUIThreadInfo(targetThread, ref info);
            // 浏览器重新创建渲染句柄时优先沿用激活后有效的输入控件，保持 DOM 内选中的输入框。
            if ((focus == window || !IsChild(window, focus)) && info.Focus != IntPtr.Zero && IsChild(window, info.Focus)) focus = info.Focus;
            if (focus != window && !IsChild(window, focus)) return new(false, "input-closed");
            _ = SetFocus(focus);
            info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
            var inputThread = GetWindowThreadProcessId(focus, out _);
            if (!GetGUIThreadInfo(inputThread, ref info) || info.Focus == IntPtr.Zero
                || (info.Focus != window && !IsChild(window, info.Focus))) return new(false, "input-focus-changed");
            if (focus.ToInt64() == target.FocusedWindowHandle && target.SelectionStart.HasValue && target.SelectionEnd.HasValue)
                _ = SendMessageTimeout(focus, 0x00B1, new IntPtr(target.SelectionStart.Value), new IntPtr(target.SelectionEnd.Value), 2, 200, out _);
        }
        finally
        {
            if (attachedFocus) _ = AttachThreadInput(currentThread, focusThread, false);
            if (attachedForeground) _ = AttachThreadInput(currentThread, foregroundThread, false);
            if (attachedTarget) _ = AttachThreadInput(currentThread, targetThread, false);
        }
        return new(true, "focus-restored");
    }

    public AutomationResult PasteClipboard(ClipboardPasteTarget target)
    {
        var restored = RestoreClipboardTarget(target);
        if (!restored.Success) return restored;
        // 等待唤出快捷键和回车释放，避免 Ctrl+V 被仍按下的 Alt/Shift 改成其他命令。
        var deadline = Environment.TickCount64 + 800;
        while (new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0x0D }.Any(key => (GetAsyncKeyState(key) & 0x8000) != 0))
        {
            if (Environment.TickCount64 >= deadline) return new(false, "shortcut-still-pressed");
            Thread.Sleep(15);
        }
        return Paste(new(target.Identity.ExecutablePath, null, false, target.Identity.WindowHandle));
    }

    public AutomationResult InspectFields()
    {
        var (identity, code) = inspector.Inspect();
        if (identity is null) return new(false, code);
        var (_, fields, fieldCode) = ReadFields(identity.WindowHandle);
        return fieldCode == "ok"
            ? new(true, "ok", AppIdentity: identity, Fields: fields)
            : new(false, fieldCode, AppIdentity: identity);
    }

    public AutomationResult Fill(DesktopFillRequest request)
    {
        var (identity, identityCode) = inspector.Inspect();
        if (identity is null) return new(false, identityCode);
        if (!PathsEqual(identity.ExecutablePath, request.ExpectedExecutablePath)) return new(false, "foreground-changed");
        if (!MatchesTitle(request.WindowTitlePattern, identity.WindowTitle)) return new(false, "window-title-mismatch");

        var (elements, fields, fieldCode) = ReadFields(identity.WindowHandle);
        if (fieldCode != "ok") return new(false, fieldCode);
        var (selection, locateCode) = LoginFieldLocator.Locate(fields, request.UsernameSelector, request.PasswordSelector);
        if (selection is null) return new(false, locateCode);

        try
        {
            if (!SetValue(elements[selection.UsernameIndex], request.Username)) return new(false, "field-read-only");
            if (!SetValue(elements[selection.PasswordIndex], request.Password)) return new(false, "field-read-only", 1);
            return new(true, "filled", 2);
        }
        catch (ElementNotAvailableException)
        {
            return new(false, "foreground-changed");
        }
        catch (InvalidOperationException)
        {
            return new(false, "field-write-failed");
        }
    }

    public AutomationResult Paste(DesktopPasteRequest request)
    {
        var (identity, identityCode) = inspector.Inspect();
        if (identity is null) return new(false, identityCode);
        if (request.ExpectedWindowHandle != 0 && identity.WindowHandle != request.ExpectedWindowHandle) return new(false, "foreground-changed");
        if (!PathsEqual(identity.ExecutablePath, request.ExpectedExecutablePath)) return new(false, "foreground-changed");
        if (!MatchesTitle(request.WindowTitlePattern, identity.WindowTitle)) return new(false, "window-title-mismatch");
        try
        {
            if (!SendChord(0x11, 0x56)) return new(false, "keystroke-failed");
            if (request.PressTabAfter && !SendKey(0x09)) return new(false, "keystroke-failed", 1);
            return new(true, "pasted", 1);
        }
        catch
        {
            return new(false, "keystroke-failed");
        }
    }

    private static bool SendChord(ushort modifier, ushort key)
    {
        var inputs = new[]
        {
            KeyInput(modifier, false), KeyInput(key, false), KeyInput(key, true), KeyInput(modifier, true),
        };
        return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Input>()) == inputs.Length;
    }

    private static bool SendKey(ushort key)
    {
        var inputs = new[] { KeyInput(key, false), KeyInput(key, true) };
        return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Input>()) == inputs.Length;
    }

    private static Input KeyInput(ushort virtualKey, bool keyUp) => new()
    {
        Type = 1,
        Data = new InputUnion
        {
            Keyboard = new KeyboardInput { VirtualKey = virtualKey, Flags = keyUp ? 0x0002u : 0u },
        },
    };

    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Type; public InputUnion Data; }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyboardInput Keyboard;
        [FieldOffset(0)] public HardwareInput Hardware;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X; public int Y; public uint MouseData; public uint Flags; public uint Time; public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        public ushort VirtualKey; public ushort ScanCode; public uint Flags; public uint Time; public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HardwareInput { public uint Message; public ushort ParameterLow; public ushort ParameterHigh; }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint inputCount, Input[] inputs, int inputSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo
    {
        public int Size; public uint Flags;
        public IntPtr Active; public IntPtr Focus; public IntPtr Capture; public IntPtr MenuOwner; public IntPtr MoveSize; public IntPtr Caret;
        public int CaretLeft; public int CaretTop; public int CaretRight; public int CaretBottom;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct NativeMessage
    {
        public IntPtr Window; public uint Message; public UIntPtr WParam; public IntPtr LParam;
        public uint Time; public int X; public int Y; public uint Private;
    }
    [DllImport("user32.dll")] private static extern bool PeekMessage(out NativeMessage message, IntPtr window, uint min, uint max, uint remove);
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr SetFocus(IntPtr window);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private static (List<AutomationElement> Elements, List<AutomationFieldCandidate> Fields, string Code) ReadFields(long windowHandle)
    {
        try
        {
            var root = AutomationElement.FromHandle(new IntPtr(windowHandle));
            var collection = root.FindAll(TreeScope.Descendants, new PropertyCondition(
                AutomationElement.ControlTypeProperty, ControlType.Edit));
            var elements = new List<AutomationElement>();
            var fields = new List<AutomationFieldCandidate>();
            for (var index = 0; index < collection.Count; index++)
            {
                var element = collection[index];
                var supportsValue = element.TryGetCurrentPattern(ValuePattern.Pattern, out _);
                elements.Add(element);
                fields.Add(new AutomationFieldCandidate(
                    element.Current.AutomationId ?? string.Empty,
                    element.Current.Name ?? string.Empty,
                    element.Current.IsPassword,
                    element.Current.IsEnabled,
                    supportsValue,
                    element.Current.HasKeyboardFocus,
                    index));
            }
            return (elements, fields, fields.Count == 0 ? "fields-not-found" : "ok");
        }
        catch (UnauthorizedAccessException)
        {
            return ([], [], "automation-access-denied");
        }
        catch (ElementNotAvailableException)
        {
            return ([], [], "foreground-changed");
        }
    }

    private static bool SetValue(AutomationElement element, string value)
    {
        if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)) return false;
        var valuePattern = (ValuePattern)pattern;
        if (valuePattern.Current.IsReadOnly) return false;
        valuePattern.SetValue(value);
        return true;
    }

    private static bool PathsEqual(string left, string right)
    {
        try
        {
            return string.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    private static bool MatchesTitle(string? pattern, string title)
    {
        if (string.IsNullOrEmpty(pattern)) return true;
        if (pattern.Length > 128) return false;
        try
        {
            return Regex.IsMatch(title, pattern, RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (RegexMatchTimeoutException)
        {
            return false;
        }
    }
}
