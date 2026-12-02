using SafeVault.Bridge.Protocol;
using SafeVault.Bridge.Transport;
using SafeVault.Bridge.Automation;
using System.Text.Json;
using System.Security.Cryptography;
using System.Text;

var jsonOptions = new JsonSerializerOptions
{
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    PropertyNameCaseInsensitive = true,
};

if (args.Length == 1 && args[0] == "clipboard-server")
{
    // 仅通过父进程的标准输入输出复用剪贴板能力，不开放端口，也不在桥接内缓存历史内容。
    var filler = new CredentialFiller(new ForegroundWindowInspector());
    Console.WriteLine("{\"ready\":true}");
    Console.Out.Flush();
    string? line;
    while ((line = Console.ReadLine()) is not null)
    {
        if (line.Length > 1024 * 1024) break;
        long requestId = 0;
        AutomationResult result;
        try
        {
            using var request = JsonDocument.Parse(line);
            requestId = request.RootElement.GetProperty("requestId").GetInt64();
            var command = request.RootElement.GetProperty("command").GetString();
            if (command == "clipboard-capture-target") result = filler.CaptureClipboardTarget();
            else if (command is "clipboard-paste" or "clipboard-restore-target")
            {
                var target = request.RootElement.GetProperty("payload").Deserialize<ClipboardPasteTarget>(jsonOptions)
                    ?? throw new InvalidDataException("Clipboard target is empty.");
                // 每次粘贴仍执行原有窗口身份、权限及焦点校验，不能因进程复用而跳过。
                result = command == "clipboard-paste" ? filler.PasteClipboard(target) : filler.RestoreClipboardTarget(target);
            }
            else result = new(false, "invalid-command");
        }
        catch
        {
            result = new(false, "clipboard-command-failed");
        }
        Console.WriteLine(JsonSerializer.Serialize(new { requestId, result }, jsonOptions));
        Console.Out.Flush();
    }
    return;
}

if (args.Length == 1 && args[0] == "protect-token")
{
    var token = await Console.In.ReadToEndAsync();
    if (string.IsNullOrWhiteSpace(token) || token.Length > 4096)
        throw new InvalidDataException("Invalid bridge token.");
    var protectedBytes = ProtectedData.Protect(
        Encoding.UTF8.GetBytes(token), null, DataProtectionScope.CurrentUser);
    Console.Write(Convert.ToBase64String(protectedBytes));
    return;
}

if (args.Length == 1 && args[0] == "desktop-inspect")
{
    var result = new CredentialFiller(new ForegroundWindowInspector()).InspectFields();
    Console.Write(JsonSerializer.Serialize(result, jsonOptions));
    return;
}

if (args.Length == 1 && args[0] == "clipboard-capture-target")
{
    var result = new CredentialFiller(new ForegroundWindowInspector()).CaptureClipboardTarget();
    Console.Write(JsonSerializer.Serialize(result, jsonOptions));
    return;
}

if (args.Length == 1 && (args[0] == "clipboard-paste" || args[0] == "clipboard-restore-target"))
{
    AutomationResult result;
    try
    {
        var target = JsonSerializer.Deserialize<ClipboardPasteTarget>(await Console.In.ReadToEndAsync(), jsonOptions)
            ?? throw new InvalidDataException("Clipboard target is empty.");
        var filler = new CredentialFiller(new ForegroundWindowInspector());
        result = args[0] == "clipboard-paste" ? filler.PasteClipboard(target) : filler.RestoreClipboardTarget(target);
    }
    catch
    {
        result = new(false, "clipboard-paste-failed");
    }
    Console.Write(JsonSerializer.Serialize(result, jsonOptions));
    return;
}

if (args.Length == 1 && args[0] == "desktop-fill")
{
    AutomationResult result;
    try
    {
        var requestJson = await Console.In.ReadToEndAsync();
        var request = JsonSerializer.Deserialize<DesktopFillRequest>(requestJson, jsonOptions)
            ?? throw new InvalidDataException("Desktop fill request is empty.");
        result = new CredentialFiller(new ForegroundWindowInspector()).Fill(request);
    }
    catch
    {
        result = new AutomationResult(false, "invalid-request");
    }
    Console.Write(JsonSerializer.Serialize(result, jsonOptions));
    return;
}

if (args.Length == 1 && args[0] == "desktop-paste")
{
    AutomationResult result;
    try
    {
        var requestJson = await Console.In.ReadToEndAsync();
        var request = JsonSerializer.Deserialize<DesktopPasteRequest>(requestJson, jsonOptions)
            ?? throw new InvalidDataException("Desktop paste request is empty.");
        result = new CredentialFiller(new ForegroundWindowInspector()).Paste(request);
    }
    catch
    {
        result = new AutomationResult(false, "invalid-request");
    }
    Console.Write(JsonSerializer.Serialize(result, jsonOptions));
    return;
}

var input = Console.OpenStandardInput();
var output = Console.OpenStandardOutput();
var pipeClient = new VaultPipeClient();

while (true)
{
    BridgeRequest request;
    try
    {
        request = await NativeMessageCodec.ReadRequestAsync(input);
    }
    catch (EndOfStreamException)
    {
        break;
    }
    catch (Exception error)
    {
        Console.Error.WriteLine($"Invalid native message: {error.Message}");
        break;
    }

    BridgeResponse response;
    try
    {
        response = await pipeClient.SendAsync(request);
    }
    catch (OperationCanceledException)
    {
        response = new BridgeResponse(request.RequestId, false, "TIMEOUT");
    }
    catch (Exception error)
    {
        Console.Error.WriteLine($"Bridge request failed: {error.Message}");
        response = new BridgeResponse(request.RequestId, false, "APP_UNAVAILABLE");
    }
    await NativeMessageCodec.WriteAsync(output, response);
}
