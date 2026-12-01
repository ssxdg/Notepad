namespace SafeVault.Bridge.Automation;

public sealed record AutomationResult(
    bool Success,
    string Code,
    int FilledFields = 0,
    string? Message = null,
    AppIdentity? AppIdentity = null,
    IReadOnlyList<AutomationFieldCandidate>? Fields = null,
    ClipboardPasteTarget? PasteTarget = null);

// 原窗口和子输入控件的句柄只由主进程持有，不向剪贴板界面暴露。
public sealed record ClipboardPasteTarget(AppIdentity Identity, long FocusedWindowHandle, int? SelectionStart, int? SelectionEnd);

public sealed record AppIdentity(
    string ExecutablePath,
    int ProcessId,
    string WindowTitle,
    int IntegrityLevel,
    long WindowHandle);

public sealed record AutomationFieldCandidate(
    string AutomationId,
    string Name,
    bool IsPassword,
    bool IsEnabled,
    bool SupportsValue,
    bool HasKeyboardFocus,
    int Order);

public sealed record FieldSelector(string? AutomationId = null, string? Name = null);

public sealed record FieldSelection(int UsernameIndex, int PasswordIndex);
