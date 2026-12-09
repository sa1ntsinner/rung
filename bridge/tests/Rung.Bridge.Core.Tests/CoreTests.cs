// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Model;
using Rung.Bridge.Core.Protocol;
using Xunit;

public class SmokeTests
{
    [Fact] public void ProtocolVersionIsOne() => Assert.Equal(1, RpcConstants.ProtocolVersion);
}

public class AddressFormatTests
{
    static readonly JsonElement V = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "address-vectors.json"))).RootElement;

    public static IEnumerable<object[]> ValidSegments() =>
        V.GetProperty("segments").GetProperty("valid").EnumerateArray().Select(p => new object[] { p[0].GetString(), p[1].GetString() });
    public static IEnumerable<object[]> InvalidEscaped() =>
        V.GetProperty("segments").GetProperty("invalidEscaped").EnumerateArray().Select(p => new object[] { p.GetString() });
    // System.Text.Json cannot materialize lone surrogates; LoneSurrogateRejected covers that vector.
    public static IEnumerable<object[]> InvalidRaw() =>
        V.GetProperty("segments").GetProperty("invalidRaw").EnumerateArray()
            .Where(p => p.GetRawText().IndexOf("\\ud8", StringComparison.OrdinalIgnoreCase) < 0)
            .Select(p => new object[] { p.GetString() });
    public static IEnumerable<object[]> Addresses() =>
        V.GetProperty("addresses").EnumerateArray().Select(a => new object[] { a.GetRawText() });
    public static IEnumerable<object[]> InvalidAddresses() =>
        V.GetProperty("invalidAddressStrings").EnumerateArray().Select(p => new object[] { p.GetString() });

    [Theory, MemberData(nameof(ValidSegments))]
    public void SegmentRoundTrip(string raw, string escaped)
    {
        Assert.Equal(escaped, AddressFormat.EscapeSegment(raw));
        Assert.Equal(raw, AddressFormat.UnescapeSegment(escaped));
    }

    [Theory, MemberData(nameof(InvalidEscaped))]
    public void RejectsNoncanonical(string s) => Assert.Throws<AddressException>(() => AddressFormat.UnescapeSegment(s));

    [Theory, MemberData(nameof(InvalidRaw))]
    public void RejectsBadRaw(string s) => Assert.Throws<AddressException>(() => AddressFormat.EscapeSegment(s));

    [Fact] public void LoneSurrogateRejected() =>
        Assert.Throws<AddressException>(() => AddressFormat.EscapeSegment(new string(new[] { '\uD800', 'x' })));

    [Theory, MemberData(nameof(Addresses))]
    public void AddressRoundTrip(string json)
    {
        var v = JsonDocument.Parse(json).RootElement;
        var a = v.GetProperty("address");
        var parts = new AddressParts
        {
            Device = a.GetProperty("device").GetString(),
            Unit = a.TryGetProperty("unit", out var u) ? u.GetString() : null,
            Kind = a.GetProperty("kind").GetString(),
            Groups = a.GetProperty("groups").EnumerateArray().Select(g => g.GetString()).ToArray(),
            Name = a.GetProperty("name").GetString(),
            Namespace = a.TryGetProperty("namespace", out var n) ? n.GetString() : null,
        };
        var s = v.GetProperty("string").GetString();
        Assert.Equal(s, AddressFormat.Format(parts));
        var back = AddressFormat.Parse(s);
        Assert.Equal(parts.Device, back.Device);
        Assert.Equal(parts.Unit, back.Unit);
        Assert.Equal(parts.Kind, back.Kind);
        Assert.Equal(parts.Groups, back.Groups);
        Assert.Equal(parts.Name, back.Name);
        Assert.Equal(parts.Namespace, back.Namespace);
    }

    [Theory, MemberData(nameof(InvalidAddresses))]
    public void RejectsInvalidAddress(string s) => Assert.Throws<AddressException>(() => AddressFormat.Parse(s));
}

public class DispatcherTests
{
    static JsonElement Call(string line, FakeTiaSession s = null) =>
        JsonDocument.Parse(new RpcDispatcher(() => s ?? new FakeTiaSession(), new BridgeInfo("V20", "0.1.0-test")).Handle(line)).RootElement;

    [Fact] public void Hello()
    {
        var r = Call("{\"id\":1,\"method\":\"bridge.hello\",\"params\":{}}");
        Assert.Equal(1, r.GetProperty("id").GetInt32());
        Assert.Equal(1, r.GetProperty("result").GetProperty("protocol").GetInt32());
        Assert.Equal("V20", r.GetProperty("result").GetProperty("tiaVersion").GetString());
    }

    [Fact] public void ArchiveTakesTheFolderAndTheCountAsOptional()
    {
        var s = new FakeTiaSession();
        var r = Call("{\"id\":1,\"method\":\"project.archive\",\"params\":{\"keep\":10}}", s);
        Assert.True(r.TryGetProperty("result", out var result), r.ToString());
        Assert.EndsWith(".zap20", result.GetProperty("path").GetString());
        Assert.Equal((null, 10), s.LastArchive);
        Call("{\"id\":2,\"method\":\"project.archive\",\"params\":{\"dir\":\"D:\\\\b\"}}", s);
        Assert.Equal(("D:\\b", 10), s.LastArchive);
    }

    [Fact] public void HelloDoesNotTouchSession()
    {
        var d = new RpcDispatcher(() => throw new InvalidOperationException("no portal yet"), new BridgeInfo("V20", "t"));
        var r = JsonDocument.Parse(d.Handle("{\"id\":1,\"method\":\"bridge.hello\"}")).RootElement;
        Assert.True(r.TryGetProperty("result", out _));
    }

    [Fact] public void ListObjects()
    {
        var r = Call("{\"id\":2,\"method\":\"objects.list\",\"params\":{\"device\":\"PLC_1\"}}");
        var first = r.GetProperty("result")[0];
        Assert.Equal("plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor", first.GetProperty("address").GetString());
        Assert.Equal("SCL", first.GetProperty("language").GetString());
        Assert.False(first.TryGetProperty("namespace", out _)); // null fields omitted
    }

    [Fact] public void StringIdsAreEchoed() =>
        Assert.Equal("abc", Call("{\"id\":\"abc\",\"method\":\"bridge.hello\"}").GetProperty("id").GetString());

    [Fact] public void UnknownMethod() =>
        Assert.Equal("BAD_REQUEST", Call("{\"id\":3,\"method\":\"nope\",\"params\":{}}").GetProperty("error").GetProperty("code").GetString());

    [Fact] public void MissingParamIsBadRequest() =>
        Assert.Equal("BAD_REQUEST", Call("{\"id\":3,\"method\":\"objects.list\",\"params\":{}}").GetProperty("error").GetProperty("code").GetString());

    [Fact] public void WrongParamTypeIsBadRequest() =>
        Assert.Equal("BAD_REQUEST", Call("{\"id\":3,\"method\":\"objects.list\",\"params\":{\"device\":5}}").GetProperty("error").GetProperty("code").GetString());

    [Fact] public void MalformedJsonReturnsErrorWithNullId()
    {
        var r = Call("{not json");
        Assert.Equal(JsonValueKind.Null, r.GetProperty("id").ValueKind);
        Assert.Equal("BAD_REQUEST", r.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void OversizedFrameRejected()
    {
        var d = new RpcDispatcher(() => new FakeTiaSession(), new BridgeInfo("V20", "t"), maxLineLength: 100);
        var r = JsonDocument.Parse(d.Handle("{\"id\":1,\"method\":\"bridge.hello\",\"params\":{\"pad\":\"" + new string('x', 200) + "\"}}")).RootElement;
        Assert.Equal("BAD_REQUEST", r.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void SessionRpcExceptionMapsCode()
    {
        var r = Call("{\"id\":4,\"method\":\"project.info\",\"params\":{}}", new FakeTiaSession { ThrowOnInfo = new RpcException(ErrorCodes.TiaNotRunning, "no portal") });
        Assert.Equal("TIA_NOT_RUNNING", r.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void UnexpectedExceptionMapsInternal()
    {
        var r = Call("{\"id\":5,\"method\":\"project.info\",\"params\":{}}", new FakeTiaSession { ThrowOnInfo = new InvalidOperationException("boom") });
        Assert.Equal("INTERNAL", r.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("boom", r.GetProperty("error").GetProperty("message").GetString());
    }

    [Fact] public void SessionFactoryFailureIsReported()
    {
        var d = new RpcDispatcher(() => throw new RpcException(ErrorCodes.AccessDenied, "not in group"), new BridgeInfo("V20", "t"));
        var r = JsonDocument.Parse(d.Handle("{\"id\":6,\"method\":\"project.info\"}")).RootElement;
        Assert.Equal("ACCESS_DENIED", r.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void ExportReturnsBundle()
    {
        var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-" + Guid.NewGuid().ToString("N"))).FullName;
        var r = Call("{\"id\":7,\"method\":\"objects.export\",\"params\":{\"address\":\"plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor\",\"form\":\"auto\",\"dir\":" + JsonSerializer.Serialize(dir) + "}}");
        var res = r.GetProperty("result");
        Assert.Equal("scl", res.GetProperty("form").GetString());
        var f = res.GetProperty("files")[0];
        Assert.Equal("primary", f.GetProperty("role").GetString());
        Assert.True(File.Exists(f.GetProperty("path").GetString()));
        Assert.Equal(64, res.GetProperty("bundleHash").GetString().Length);
    }

    [Fact] public void ImportIsRoutedAndValidated()
    {
        Assert.Equal("BAD_REQUEST", Call("{\"id\":8,\"method\":\"objects.import\",\"params\":{\"address\":\"plc:PLC_1/blocks/X\",\"form\":\"scl\",\"path\":\"C:/x.scl\"}}").GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("UNSUPPORTED_CAPABILITY", Call("{\"id\":9,\"method\":\"objects.import\",\"params\":{\"address\":\"plc:PLC_1/blocks/X\",\"form\":\"scl\",\"path\":\"C:/x.scl\",\"expectedTiaRevision\":\"fp:1\",\"operationId\":\"op\"}}").GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void NonAsciiSurvivesTheWire()
    {
        var s = new FakeTiaSession();
        s.Objects[0].Address = "plc:PLC_1/blocks/Überwachung";
        Assert.Equal("plc:PLC_1/blocks/Überwachung", Call("{\"id\":1,\"method\":\"objects.list\",\"params\":{\"device\":\"PLC_1\"}}", s).GetProperty("result")[0].GetProperty("address").GetString());
    }
}

public class StdioHostTests
{
    [Fact] public void AnswersEachLineInOrderAndSkipsBlankLines()
    {
        var input = new StringReader("{\"id\":1,\"method\":\"bridge.hello\"}\n\n{\"id\":2,\"method\":\"nope\"}\n");
        var output = new StringWriter { NewLine = "\n" };
        using (var owner = new OwnerThread())
            new StdioHost(input, output).Run(new RpcDispatcher(() => new FakeTiaSession(), new BridgeInfo("V20", "t")), owner);
        var lines = output.ToString().TrimEnd('\n').Split('\n');
        Assert.Equal(2, lines.Length);
        Assert.Equal(1, JsonDocument.Parse(lines[0]).RootElement.GetProperty("id").GetInt32());
        Assert.Equal("BAD_REQUEST", JsonDocument.Parse(lines[1]).RootElement.GetProperty("error").GetProperty("code").GetString());
    }
}

public class BundleHashTests
{
    [Fact] public void IndependentOfOrderAndPath()
    {
        var a = Bundle.Hash(new[] { new ExportFile { Path = "/t/1/x.s7dcl", Role = "primary", Sha256 = "aa" }, new ExportFile { Path = "/t/1/x.s7res", Role = "res:en-US", Sha256 = "bb" } });
        var b = Bundle.Hash(new[] { new ExportFile { Path = "/q/x.s7res", Role = "res:en-US", Sha256 = "bb" }, new ExportFile { Path = "/q/x.s7dcl", Role = "primary", Sha256 = "aa" } });
        Assert.Equal(a, b);
        var c = Bundle.Hash(new[] { new ExportFile { Role = "primary", Sha256 = "ab" } });
        Assert.NotEqual(a, c);
    }
}

public class OwnerThreadTests
{
    [Fact] public void RunsAllJobsOnOneThreadInOrder()
    {
        using (var owner = new OwnerThread())
        {
            var ids = new System.Collections.Concurrent.ConcurrentBag<int>();
            var order = new List<int>();
            var tasks = Enumerable.Range(0, 50).Select(i => owner.Run(() => { ids.Add(Environment.CurrentManagedThreadId); lock (order) order.Add(i); return i; })).ToArray();
            System.Threading.Tasks.Task.WaitAll(tasks);
            Assert.Single(ids.Distinct());
            Assert.NotEqual(Environment.CurrentManagedThreadId, ids.First());
            Assert.Equal(Enumerable.Range(0, 50), order);
        }
    }

    [Fact] public void PropagatesExceptions()
    {
        using (var owner = new OwnerThread())
        {
            var ex = Assert.Throws<AggregateException>(() => owner.Run<int>(() => throw new RpcException(ErrorCodes.NotFound, "x")).Wait());
            Assert.IsType<RpcException>(ex.InnerException);
        }
    }

    [Fact] public void RejectsWorkAfterDispose()
    {
        var owner = new OwnerThread();
        owner.Dispose();
        Exception caught = null;
        try { owner.Run(() => 1); } catch (Exception e) { caught = e; }
        Assert.IsType<ObjectDisposedException>(caught);
    }
}

public class PortalSelectorTests
{
    static PortalCandidate[] P(params (int pid, string path)[] p) => p.Select(x => new PortalCandidate(x.pid, x.path)).ToArray();

    [Fact] public void NoneIsNotRunning() =>
        Assert.Equal("TIA_NOT_RUNNING", Assert.Throws<RpcException>(() => PortalSelector.Choose(P(), null)).Code);
    [Fact] public void SingleMatchByPath() =>
        Assert.Equal(7, PortalSelector.Choose(P((7, @"C:\p\A.ap20"), (8, @"C:\p\B.ap20")), @"c:\P\a.ap20").Pid);
    [Fact] public void MatchIgnoresSlashStyleAndTrailingSeparator() =>
        Assert.Equal(7, PortalSelector.Choose(P((7, @"C:\p\A.ap20")), "C:/p/A.ap20").Pid);
    [Fact] public void WantedPathNotOpenIsNoProject() =>
        Assert.Equal("NO_PROJECT", Assert.Throws<RpcException>(() => PortalSelector.Choose(P((7, @"C:\p\A.ap20")), @"C:\p\Other.ap20")).Code);
    [Fact] public void TwoMatchesAreAmbiguous() =>
        Assert.Equal("AMBIGUOUS_PORTAL", Assert.Throws<RpcException>(() => PortalSelector.Choose(P((7, @"C:\p\A.ap20"), (8, @"C:\p\A.ap20")), @"C:\p\A.ap20")).Code);
    [Fact] public void NoPathAndOneProjectPicksIt() =>
        Assert.Equal(8, PortalSelector.Choose(P((7, null), (8, @"C:\p\B.ap20")), null).Pid);
    [Fact] public void NoPathAndTwoProjectsIsAmbiguous() =>
        Assert.Equal("AMBIGUOUS_PORTAL", Assert.Throws<RpcException>(() => PortalSelector.Choose(P((7, @"C:\p\A.ap20"), (8, @"C:\p\B.ap20")), null)).Code);
    [Fact] public void RelativeWantedPathIsExpanded()
    {
        var abs = System.IO.Path.GetFullPath("fx.ap20");
        Assert.Equal(7, PortalSelector.Choose(P((7, abs)), "fx.ap20").Pid);
    }
    [Fact] public void NoProjectAnywhere() =>
        Assert.Equal("NO_PROJECT", Assert.Throws<RpcException>(() => PortalSelector.Choose(P((7, null)), null)).Code);
}

public class FormPolicyTests
{
    [Theory]
    [InlineData("block", "SCL", "FB", false, false, "scl")]
    [InlineData("block", "SCL", "OB", false, false, "scl")]
    [InlineData("block", "LAD", "FC", false, false, "s7dcl")]
    [InlineData("block", "FBD", "FC", false, false, "xml")]
    [InlineData("block", "GRAPH", "FB", false, false, "xml")]
    [InlineData("block", "STL", "FC", false, false, "awl")]
    [InlineData("block", "SCL", "FB", true, false, "protected.yaml")]
    [InlineData("block", "DB", "GlobalDB", false, false, "db")]
    [InlineData("block", "DB", "InstanceDB", false, false, "db")]
    [InlineData("block", "DB", "GlobalDB", false, true, "xml")]
    [InlineData("block", "F_SCL", "FB", false, true, "scl")]
    [InlineData("type", null, null, false, false, "udt")]
    [InlineData("type", null, null, false, true, "xml")]
    [InlineData("type", null, null, true, false, "protected.yaml")]
    [InlineData("tagtable", null, null, false, false, "tags.st")]
    [InlineData("watchtable", null, null, false, false, "xml")]
    public void Chooses(string kind, string lang, string bt, bool khp, bool fs, string expected) =>
        Assert.Equal(expected, FormPolicy.Choose(new ObjectEntry { Kind = kind, Language = lang, BlockType = bt, KnowHowProtected = khp, IsFailsafe = fs }, new FormCapabilities { SdLad = true }));

    [Fact] public void LadFallsBackToXmlWithoutSd() =>
        Assert.Equal("xml", FormPolicy.Choose(new ObjectEntry { Kind = "block", Language = "LAD", BlockType = "FC" }, new FormCapabilities { SdLad = false }));

    [Fact] public void StlKillSwitch() =>
        Assert.Equal("xml", FormPolicy.Choose(new ObjectEntry { Kind = "block", Language = "STL", BlockType = "FC" }, new FormCapabilities { SourceStl = false }));

    [Theory]
    [InlineData(false, false, false, "SCL", false)]
    [InlineData(true, false, false, "SCL", true)]
    [InlineData(false, true, false, "SCL", true)]
    [InlineData(false, false, true, "SCL", true)]
    [InlineData(false, false, false, "GRAPH", true)]
    public void ReadOnlyRules(bool khp, bool fs, bool sys, string lang, bool expected) =>
        Assert.Equal(expected, FormPolicy.IsReadOnly(new ObjectEntry { Kind = "block", Language = lang, KnowHowProtected = khp, IsFailsafe = fs, IsSystem = sys }));

    [Fact] public void LibraryTypeInstancesAreReadOnlyWithTheirType()
    {
        var e = new ObjectEntry { Kind = "block", Language = "SCL", LibraryType = "LGF_FloatingAverage 3.0.2" };
        Assert.True(FormPolicy.IsReadOnly(e));
        Assert.Equal("an instance of the library type LGF_FloatingAverage 3.0.2; change the type in TIA Portal's library (Edit type)", FormPolicy.ReadOnlyReason(e));
        Assert.Null(FormPolicy.ReadOnlyReason(new ObjectEntry { Kind = "block", Language = "SCL" }));
    }
}

public class CompileRouteTests
{
    static JsonElement Call(string line) => JsonDocument.Parse(new RpcDispatcher(() => new FakeTiaSession(), new BridgeInfo("V20", "t")).Handle(line)).RootElement;
    [Fact] public void CompileFlattensMessages()
    {
        var r = Call("{\"id\":1,\"method\":\"plc.compile\",\"params\":{\"device\":\"PLC_1\",\"addresses\":[\"plc:PLC_1/blocks/Fx_Broken\"]}}").GetProperty("result")[0];
        Assert.Equal("error", r.GetProperty("severity").GetString());
        Assert.Equal("plc:PLC_1/blocks/Fx_Broken", r.GetProperty("address").GetString());
    }
    [Fact] public void AddressesMustBeStrings() =>
        Assert.Equal("BAD_REQUEST", Call("{\"id\":1,\"method\":\"plc.compile\",\"params\":{\"device\":\"PLC_1\",\"addresses\":[1]}}").GetProperty("error").GetProperty("code").GetString());
    [Fact] public void AddressesOptional() =>
        Assert.True(Call("{\"id\":1,\"method\":\"plc.compile\",\"params\":{\"device\":\"PLC_1\"}}").TryGetProperty("result", out _));
}

public class PlcActionRouteTests
{
    [Theory]
    [InlineData(true, "10.0.0.7", true)]
    [InlineData(true, null, false)]
    [InlineData(false, null, true)]
    [InlineData(false, "10.0.0.7", true)]
    public void ExplicitAddressRequiresReconnection(bool online, string address, bool expected)
    {
        Assert.Equal(expected, Rung.Bridge.Core.ConnectionTarget.NeedsConnection(online, new Rung.Bridge.Core.ConnectionTarget { Address = address }));
    }
    [Theory]
    [InlineData("plc.online")]
    [InlineData("plc.compare")]
    public void OnlineAddressPassesThrough(string method)
    {
        var r = Call("{\"id\":1,\"method\":\"" + method + "\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\",\"target\":{\"mode\":\"PN/IE\",\"pcInterface\":\"Ethernet\",\"address\":\"10.0.0.7\"}}}");
        Assert.True(r.TryGetProperty("result", out _));
        Assert.Equal("10.0.0.7", JsonSerializer.SerializeToElement(_s.LastOnlineTarget, RpcDispatcher.Json).GetProperty("address").GetString());
    }
    readonly FakeTiaSession _s = new FakeTiaSession();
    JsonElement Call(string line) => JsonDocument.Parse(new RpcDispatcher(() => _s, new BridgeInfo("V20", "t")).Handle(line)).RootElement;

    [Theory]
    [InlineData("plc.online")]
    [InlineData("plc.compare")]
    public void CertificateTrustPassesThroughForOneRequest(string method)
    {
        var trusted = Call("{\"id\":1,\"method\":\"" + method + "\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\",\"credentials\":{\"trustCertificate\":true}}}");
        Assert.True(trusted.TryGetProperty("result", out _));
        Assert.True(JsonSerializer.SerializeToElement(_s.LastCredentials, RpcDispatcher.Json).GetProperty("trustCertificate").GetBoolean());
        Call("{\"id\":2,\"method\":\"" + method + "\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\",\"credentials\":{}}}");
        Assert.False(JsonSerializer.SerializeToElement(_s.LastCredentials, RpcDispatcher.Json).GetProperty("trustCertificate").GetBoolean());
        Call("{\"id\":3,\"method\":\"" + method + "\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\"}}");
        Assert.Null(_s.LastCredentials);
    }

    [Fact] public void OnlineStateAndActions()
    {
        Assert.Equal("Offline", Call("{\"id\":1,\"method\":\"plc.online\",\"params\":{\"device\":\"PLC_1\",\"action\":\"state\"}}").GetProperty("result").GetProperty("state").GetString());
        Assert.Equal("Online", Call("{\"id\":2,\"method\":\"plc.online\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\",\"target\":{\"mode\":\"PN/IE\",\"pcInterface\":\"PLCSIM\"}}}").GetProperty("result").GetProperty("state").GetString());
        Assert.Equal("BAD_REQUEST", Call("{\"id\":3,\"method\":\"plc.online\",\"params\":{\"device\":\"PLC_1\",\"action\":\"reboot\"}}").GetProperty("error").GetProperty("code").GetString());
        // the password a person typed travels with the request (a long-lived bridge has no environment for it)
        Call("{\"id\":4,\"method\":\"plc.online\",\"params\":{\"device\":\"PLC_1\",\"action\":\"online\",\"credentials\":{\"user\":\"eng\",\"password\":\"s3cret\"}}}");
        Assert.Equal("eng", _s.LastCredentials.User);
        Assert.Equal("s3cret", _s.LastCredentials.Password);
        Call("{\"id\":5,\"method\":\"plc.compare\",\"params\":{\"device\":\"PLC_1\",\"credentials\":{\"password\":\"p\"}}}");
        Assert.Equal("p", _s.LastCredentials.Password);
    }

    [Fact] public void RenameReturnsTheNewAddress()
    {
        _s.Objects.Add(new ObjectEntry { Address = "plc:PLC_1/blocks/10_Drives/Fx_Counter", Kind = "block", Fingerprint = "fp:1" });
        var r = Call("{\"id\":1,\"method\":\"objects.rename\",\"params\":{\"address\":\"plc:PLC_1/blocks/10_Drives/Fx_Counter\",\"newName\":\"Fx_Pulse\",\"expectedTiaRevision\":\"fp:1\",\"operationId\":\"6f1f9c1e-2b4a-4c83-9a3e-1d2b3c4d5e6f\"}}");
        Assert.Equal("plc:PLC_1/blocks/10_Drives/Fx_Pulse", r.GetProperty("result").GetProperty("address").GetString());
        Assert.Equal("BAD_REQUEST", Call("{\"id\":2,\"method\":\"objects.rename\",\"params\":{\"address\":\"plc:PLC_1/blocks/Fx_Pulse\"}}").GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void CompareReportsDifferingObjectsWithTheirAddress()
    {
        var r = Call("{\"id\":1,\"method\":\"plc.compare\",\"params\":{\"device\":\"PLC_1\"}}").GetProperty("result");
        Assert.Equal(3, r.GetProperty("identical").GetInt32());
        var item = r.GetProperty("items")[0];
        Assert.Equal("Different", item.GetProperty("state").GetString());
        Assert.Equal("plc:PLC_1/blocks/Fx_Motor", item.GetProperty("address").GetString());
        Assert.Equal("BAD_REQUEST", Call("{\"id\":2,\"method\":\"plc.compare\",\"params\":{}}").GetProperty("error").GetProperty("code").GetString());
    }

    [Theory]
    [InlineData("Error when calling method 'GoOnline' of type 'Siemens.Engineering.Online.OnlineProvider'.\r\n\r\nChanging to online mode failed.", "Changing to online mode failed.")]
    [InlineData("Error when calling method 'Export' of type 'X'.\n\nThe table is inconsistent and cannot be exported.", "The table is inconsistent and cannot be exported.")]
    [InlineData("Error when calling method 'Download' of type 'X'.", "Error when calling method 'Download' of type 'X'.")]
    [InlineData("No PLC named PLC_9", "No PLC named PLC_9")]
    public void TiaMessagesLoseTheirMethodPrefix(string raw, string clean) => Assert.Equal(clean, TiaText.Clean(raw));

    [Fact] public void CompareStatesMapToWhereTheObjectIs()
    {
        Assert.Equal("Different", CompareItem.Kind("ObjectsDifferent"));
        Assert.Equal("OnlyInProject", CompareItem.Kind("RightMissing"));
        Assert.Equal("OnlyOnPlc", CompareItem.Kind("LeftMissing"));
        Assert.Null(CompareItem.Kind("FolderContentsDifferent"));
        Assert.Null(CompareItem.Kind("ObjectsIdentical"));
        Assert.Equal("FB100_MainBattery", CompareItem.ObjectName("FB100_MainBattery [FB100]"));
        Assert.Equal("Motor [1] x", CompareItem.ObjectName("Motor [1] x"));
        Assert.Equal("Main", CompareItem.ObjectName("Main"));
    }

    [Fact] public void DownloadRequestIsParsedAndDefaultsAreSafe()
    {
        var r = Call("{\"id\":1,\"method\":\"plc.download\",\"params\":{\"request\":{\"device\":\"PLC_1\",\"target\":{\"mode\":\"PN/IE\",\"pcInterface\":\"PLCSIM\",\"pcInterfaceNumber\":1}}}}").GetProperty("result");
        Assert.Equal("Cancelled", r.GetProperty("state").GetString());
        Assert.Equal("stop-cpu", r.GetProperty("needsAllow")[0].GetString());
        Assert.True(_s.LastDownload.Software);
        Assert.True(_s.LastDownload.OnlyChanges);
        Assert.False(_s.LastDownload.Hardware);
        Assert.Equal("PLCSIM", _s.LastDownload.Target.PcInterface);

        var ok = Call("{\"id\":2,\"method\":\"plc.download\",\"params\":{\"request\":{\"device\":\"PLC_1\",\"allow\":[\"stop-cpu\"],\"target\":{\"mode\":\"PN/IE\",\"pcInterface\":\"PLCSIM\"}}}}").GetProperty("result");
        Assert.Equal("Success", ok.GetProperty("state").GetString());
    }

    [Fact] public void FilesCrossTheConnectionForAClientOnAnotherMachine()
    {
        var ex = Call("{\"id\":1,\"method\":\"objects.export\",\"params\":{\"address\":\"plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor\",\"form\":\"auto\",\"inline\":true}}").GetProperty("result");
        var f = ex.GetProperty("files")[0];
        Assert.Equal("obj.scl", f.GetProperty("path").GetString());
        Assert.StartsWith("FUNCTION_BLOCK \"Fx_Motor\"", f.GetProperty("content").GetString());

        _s.Imports = true;
        var im = Call("{\"id\":2,\"method\":\"objects.import\",\"params\":{\"address\":\"plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor\",\"form\":\"s7dcl\",\"primary\":\"obj.s7dcl\",\"files\":[{\"name\":\"obj.s7dcl\",\"content\":\"NETWORK\"},{\"name\":\"obj.s7res\",\"content\":\"<res/>\"}],\"expectedTiaRevision\":\"fp:1\",\"operationId\":\"op\"}}");
        Assert.Equal("obj.s7dcl", Path.GetFileName(_s.LastImportPath));
        Assert.Equal(new Dictionary<string, string> { ["obj.s7dcl"] = "NETWORK", ["obj.s7res"] = "<res/>" }, _s.LastImport);
        Assert.NotNull(im.GetProperty("result").GetProperty("files")[0].GetProperty("content").GetString());
        Assert.False(Directory.Exists(Path.GetDirectoryName(_s.LastImportPath))); // the staging folder is gone

        foreach (var bad in new[] { "../obj.scl", "..\\\\obj.scl", "C:\\\\x.scl", "sub/obj.scl" })
            Assert.Equal("BAD_REQUEST", Call("{\"id\":3,\"method\":\"objects.import\",\"params\":{\"address\":\"plc:PLC_1/blocks/X\",\"form\":\"scl\",\"primary\":\"obj.scl\",\"files\":[{\"name\":\"" + bad + "\",\"content\":\"x\"}],\"expectedTiaRevision\":\"fp:1\",\"operationId\":\"op\"}}").GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void UploadTakesTheAddressAndDefaultsToPnIe()
    {
        var r = Call("{\"id\":1,\"method\":\"plc.upload\",\"params\":{\"request\":{\"address\":\"192.168.0.9\"}}}").GetProperty("result");
        Assert.Equal("PLC_2", r.GetProperty("plcs")[0].GetString());
        Assert.Equal("192.168.0.9", _s.LastUpload.Address);
        Assert.Equal("PN/IE", _s.LastUpload.Mode);
        Assert.Null(_s.LastUpload.PcInterface);
        Assert.Equal("BAD_REQUEST", Call("{\"id\":2,\"method\":\"plc.upload\",\"params\":{\"request\":{}}}").GetProperty("error").GetProperty("code").GetString());
    }

    [Fact] public void DownloadNeedsADevice() =>
        Assert.Equal("BAD_REQUEST", Call("{\"id\":1,\"method\":\"plc.download\",\"params\":{\"request\":{}}}").GetProperty("error").GetProperty("code").GetString());

    [Fact] public void ConnectionsAndShow()
    {
        var c = Call("{\"id\":1,\"method\":\"plc.connections\",\"params\":{\"device\":\"PLC_1\",\"scan\":true}}").GetProperty("result");
        Assert.Equal("PN/IE", c.GetProperty("modes")[0].GetProperty("name").GetString());
        // TIA Portal's search sends to the network: only the interface the person named is searched, never all of them
        Assert.Null(_s.LastScan);
        Call("{\"id\":4,\"method\":\"plc.connections\",\"params\":{\"device\":\"PLC_1\",\"scan\":{\"name\":\"PLCSIM\",\"number\":1}}}");
        Assert.True(_s.LastScan.Names("plcsim", 1));
        Assert.False(_s.LastScan.Names("Wintun Userspace Tunnel", 1));
        Assert.Equal("UNSUPPORTED_CAPABILITY", Call("{\"id\":2,\"method\":\"objects.show\",\"params\":{\"address\":\"plc:PLC_1/blocks/X\"}}").GetProperty("error").GetProperty("code").GetString());
        Assert.False(_s.LastShowSave);
        Call("{\"id\":3,\"method\":\"objects.show\",\"params\":{\"address\":\"plc:PLC_1/blocks/X\",\"save\":true}}");
        Assert.True(_s.LastShowSave);
    }

    [Fact] public void HardwareCompileRoute() =>
        Assert.Equal("hardware ok", Call("{\"id\":1,\"method\":\"plc.compile\",\"params\":{\"device\":\"PLC_1\",\"hardware\":true}}").GetProperty("result")[0].GetProperty("description").GetString());
}

public class DeleteRouteTests
{
    [Fact] public void DeleteChecksRevision()
    {
        var s = new FakeTiaSession();
        var d = new RpcDispatcher(() => s, new BridgeInfo("V20", "t"));
        var stale = JsonDocument.Parse(d.Handle("{\"id\":1,\"method\":\"objects.delete\",\"params\":{\"address\":\"plc:PLC_1/types/Fx_Types\",\"expectedTiaRevision\":\"dt:0\",\"operationId\":\"x\"}}")).RootElement;
        Assert.Equal("STALE_REVISION", stale.GetProperty("error").GetProperty("code").GetString());
        var ok = JsonDocument.Parse(d.Handle("{\"id\":2,\"method\":\"objects.delete\",\"params\":{\"address\":\"plc:PLC_1/types/Fx_Types\",\"expectedTiaRevision\":\"dt:1:2\",\"operationId\":\"x\"}}")).RootElement;
        Assert.True(ok.GetProperty("result").GetProperty("deleted").GetBoolean());
        Assert.Single(s.Objects);
    }
}

public class XRefRouteTests
{
    [Fact] public void XRefReturnsEntries()
    {
        var d = new RpcDispatcher(() => new FakeTiaSession(), new BridgeInfo("V20", "t"));
        var r = JsonDocument.Parse(d.Handle("{\"id\":1,\"method\":\"xref.get\",\"params\":{\"address\":\"plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor\"}}")).RootElement.GetProperty("result")[0];
        Assert.Equal("Start_Button", r.GetProperty("targetName").GetString());
        Assert.Equal("%I0.0", r.GetProperty("targetAddress").GetString());
        Assert.False(r.TryGetProperty("target", out _));
    }
}
