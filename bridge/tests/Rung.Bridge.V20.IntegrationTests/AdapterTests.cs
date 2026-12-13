// SPDX-License-Identifier: BUSL-1.1
// Run: open %USERPROFILE%\rung-fixtures\RungFixture\RungFixture.ap20 in TIA Portal, set RUNG_PROJECT to it, then
//   dotnet test bridge/tests/Rung.Bridge.V20.IntegrationTests --filter Category=Tia
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Protocol;
using Rung.Bridge.V20;
using Xunit;

// every class attaches its own session to the one TIA: in parallel, one imports while another lists
[assembly: CollectionBehavior(DisableTestParallelization = true)]

namespace System.Runtime.CompilerServices
{
    [AttributeUsage(AttributeTargets.Method, Inherited = false)]
    internal sealed class ModuleInitializerAttribute : Attribute { }
}

static class OpennessResolve
{
    [System.Runtime.CompilerServices.ModuleInitializer]
    internal static void Init()
    {
        var dir = Environment.GetEnvironmentVariable("RUNG_OPENNESS_DIR") ?? @"C:\Program Files\Siemens\Automation\Portal V20\PublicAPI\V20";
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            var n = new AssemblyName(e.Name).Name;
            var p = Path.Combine(dir, n + ".dll");
            return n.StartsWith("Siemens.Engineering", StringComparison.Ordinal) && File.Exists(p) ? Assembly.LoadFrom(p) : null;
        };
    }
}

public sealed class FixtureSession : IDisposable
{
    public readonly OpennessSession Session;
    public readonly string ProjectPath;
    public readonly string[] ManifestAddresses;
    public readonly List<string> Events = new List<string>();

    public FixtureSession()
    {
        ProjectPath = Environment.GetEnvironmentVariable("RUNG_PROJECT")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "rung-fixtures", "RungFixture", "RungFixture.ap20");
        var manifest = JsonDocument.Parse(File.ReadAllText(Path.Combine(Path.GetDirectoryName(ProjectPath), "fixture-manifest.json"))).RootElement;
        ManifestAddresses = manifest.GetProperty("addresses").EnumerateArray().Select(a => a.GetString()).ToArray();
        // downloads allowed like rung download's bridge: the fixture has no PLC to reach (see DownloadNeedsABridgeStartedForIt)
        Session = OpennessSession.Attach(new BridgeArgs { ProjectPath = ProjectPath, AllowFixtureImport = true, AllowDownload = true }, (n, p) => { lock (Events) Events.Add(n); });
    }

    public void Dispose() => Session.Dispose();
}

[Trait("Category", "Tia")]
public class AdapterTests : IClassFixture<FixtureSession>
{
    readonly FixtureSession _fx;
    public AdapterTests(FixtureSession fx) { _fx = fx; }

    static string Tmp() => Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName;

    [Fact] public void ProjectInfoMatchesBinding()
    {
        var info = _fx.Session.GetProjectInfo();
        Assert.Equal(Path.GetFullPath(_fx.ProjectPath), info.Path, StringComparer.OrdinalIgnoreCase);
        Assert.Contains("PLC_1", info.Devices);
        Assert.Equal("V20", info.TiaVersion);
    }

    [Fact] public void ListsEveryManifestObjectIncludingFolders()
    {
        var all = _fx.Session.ListObjects("PLC_1").Select(o => o.Address).ToList();
        foreach (var a in _fx.ManifestAddresses) Assert.Contains(a, all);
        Assert.All(_fx.Session.ListObjects("PLC_1"), o => Assert.False(string.IsNullOrEmpty(o.Fingerprint)));
    }

    [Fact] public void MotorIsAnSclFbWithStrongFingerprint()
    {
        var m = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == "plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor");
        Assert.Equal("SCL", m.Language);
        Assert.Equal("FB", m.BlockType);
        Assert.StartsWith("fp:", m.Fingerprint);
    }

    [Fact] public void BrokenBlockIsInconsistentWithDateFingerprint()
    {
        var b = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == "plc:PLC_1/blocks/Fx_Broken");
        Assert.Equal(false, b.IsConsistent);
        Assert.StartsWith("dt:", b.Fingerprint);
    }

    [Fact] public void FingerprintIsStableAcrossInventories()
    {
        string Fp() => _fx.Session.ListObjects("PLC_1").Single(o => o.Address.EndsWith("/Fx_Motor")).Fingerprint;
        Assert.Equal(Fp(), Fp());
    }

    [Fact] public void ExportsSclAsNormalizedUtf8AndDeterministic()
    {
        var a = _fx.Session.Export("plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor", "auto", Tmp());
        var b = _fx.Session.Export("plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor", "auto", Tmp());
        Assert.Equal("scl", a.Form);
        var text = File.ReadAllText(a.Files.Single(f => f.Role == "primary").Path, Encoding.UTF8);
        Assert.Contains("FUNCTION_BLOCK \"Fx_Motor\"", text);
        Assert.Contains("Überwachung", text);
        Assert.DoesNotContain("\r\n", text);
        Assert.NotEqual('\uFEFF', text[0]);
        Assert.Equal(a.BundleHash, b.BundleHash);
        Assert.EndsWith("obj.scl", a.Files[0].Path);
    }

    [Theory]
    [InlineData("plc:PLC_1/types/Fx_Types", "udt")]
    [InlineData("plc:PLC_1/blocks/Fx_Global", "db")]
    [InlineData("plc:PLC_1/blocks/Fx_Stl", "awl")]
    [InlineData("plc:PLC_1/tags/Fx_Inputs", "tags.st")]
    public void ExportsEachKindInItsForm(string address, string form)
    {
        var r = _fx.Session.Export(address, "auto", Tmp());
        Assert.Equal(form, r.Form);
        Assert.True(new FileInfo(r.Files.Single(f => f.Role == "primary").Path).Length > 0);
    }

    [Fact] public void EveryExportIsByteStableAcrossRepeats()
    {
        // force tables have no DocumentInfoOptions overload; a timestamp there made every sync re-export
        foreach (var e in _fx.Session.ListObjects("PLC_1").Where(o => o.Kind != "folder" && o.Kind != "unit" && o.IsConsistent != false))
        {
            var a = _fx.Session.Export(e.Address, "auto", Tmp());
            var b = _fx.Session.Export(e.Address, "auto", Tmp());
            Assert.True(a.BundleHash == b.BundleHash, e.Address + " (" + a.Form + ") export is not stable");
        }
    }

    [Fact] public void LadExportsAsSdOrFallsBackToXml()
    {
        if (!_fx.ManifestAddresses.Contains("plc:PLC_1/blocks/20_Valves/Fx_LadInterlock")) return; // fixture could not import LAD
        var r = _fx.Session.Export("plc:PLC_1/blocks/20_Valves/Fx_LadInterlock", "auto", Tmp());
        Assert.True(r.Form == "s7dcl" || (r.Form == "xml" && r.Warnings.Contains("SD_FALLBACK")), "form " + r.Form + " warnings " + string.Join(",", r.Warnings));
    }

    /// <summary>Number and automatic numbering of a block as TIA Portal holds them, read over a second attach.</summary>
    static (int Number, bool Auto) Native(string projectPath, string folder, string name)
    {
        var process = Siemens.Engineering.TiaPortal.GetProcesses().First(p => p.ProjectPath != null && string.Equals(p.ProjectPath.FullName, Path.GetFullPath(projectPath), StringComparison.OrdinalIgnoreCase));
        using (var portal = process.Attach())
        {
            Siemens.Engineering.SW.PlcSoftware Find(Siemens.Engineering.HW.DeviceItemComposition items)
            {
                foreach (var item in items)
                {
                    if (((Siemens.Engineering.IEngineeringServiceProvider)item).GetService<Siemens.Engineering.HW.Features.SoftwareContainer>()?.Software is Siemens.Engineering.SW.PlcSoftware plc) return plc;
                    var nested = Find(item.DeviceItems);
                    if (nested != null) return nested;
                }
                return null;
            }
            var software = portal.Projects.First().Devices.Select(d => Find(d.DeviceItems)).First(p => p != null);
            var block = (folder == null ? (Siemens.Engineering.SW.Blocks.PlcBlockGroup)software.BlockGroup : software.BlockGroup.Groups.Find(folder)).Blocks.Find(name);
            return (block.Number, block.AutoNumber);
        }
    }

    [Fact] public void AnSdImportKeepsTheBlockNumber()
    {
        // TIA Portal V20 leaves the number out of SD for a block on automatic numbering, and its SD import then
        // gave the block the lowest free number (seen live: FC10 became FC6, with or without an edit)
        const string address = "plc:PLC_1/blocks/20_Valves/Fx_LadInterlock";
        Assert.Contains(address, _fx.ManifestAddresses); // a fixture without it would test nothing
        var before = Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock");
        Assert.Equal((10, true), before);
        var xml = _fx.Session.Export(address, "xml", Tmp());
        var cur = _fx.Session.Export(address, "auto", Tmp());
        if (cur.Form != "s7dcl") return; // SD fallback: nothing to check
        var sd = cur.Files.Single(f => f.Role == "primary").Path;
        var text = File.ReadAllText(sd);
        Assert.DoesNotContain("S7_BlockNumber", text);
        try
        {
            File.WriteAllText(sd, text.Replace("#Guard", "#Enable"));
            var edited = _fx.Session.Import(address, "s7dcl", sd, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(before, Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
            Assert.Equal(10, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Number);
            // a number the file declares is the person's own: TIA Portal takes it, as a manual number
            File.WriteAllText(sd, text.Replace("S7_Language := \"LAD\";\r\n}", "S7_Language := \"LAD\";\r\n    S7_BlockNumber := \"11\"\r\n}").Replace("S7_Language := \"LAD\";\n}", "S7_Language := \"LAD\";\n    S7_BlockNumber := \"11\"\n}"));
            Assert.Contains("S7_BlockNumber := \"11\"", File.ReadAllText(sd));
            _fx.Session.Import(address, "s7dcl", sd, edited.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal((11, false), Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
        }
        finally
        {
            var now = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address);
            _fx.Session.Import(address, "xml", xml.Files.Single(f => f.Role == "primary").Path, now.Fingerprint, Guid.NewGuid().ToString());
        }
        Assert.Equal(before, Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
    }

    [Fact] public void AnXmlImportWithoutANumberKeepsTheBlockNumber()
    {
        // SimaticML without <Number> gave an existing block the lowest free number (seen live on V20: Fx_LadInterlock
        // FC10 became FC6, and FC7 while FC6 was taken), like SD did before; an update keeps the number it has
        const string address = "plc:PLC_1/blocks/20_Valves/Fx_LadInterlock";
        Assert.Contains(address, _fx.ManifestAddresses); // a fixture without it would test nothing
        var before = Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock");
        Assert.Equal((10, true), before);
        var xml = _fx.Session.Export(address, "xml", Tmp());
        var original = xml.Files.Single(f => f.Role == "primary").Path;
        var db = "Fx_NumberDb_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        var dbAddress = "plc:PLC_1/blocks/" + db;
        try
        {
            var file = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(file, File.ReadAllText(original).Replace("<Number>10</Number>", ""));
            Assert.DoesNotContain("<Number>", File.ReadAllText(file));
            _fx.Session.Import(address, "xml", file, xml.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(before, Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
            Assert.Equal(10, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Number);
            // a data block high above a gap
            var source = Path.Combine(Tmp(), "obj.db");
            File.WriteAllText(source, "DATA_BLOCK \"" + db + "\"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR\n      x : Int;\n   END_VAR\nBEGIN\nEND_DATA_BLOCK\n");
            _fx.Session.Import(dbAddress, "db", source, "absent", Guid.NewGuid().ToString());
            var created = _fx.Session.Export(dbAddress, "xml", Tmp());
            var numbered = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(numbered, System.Text.RegularExpressions.Regex.Replace(File.ReadAllText(created.Files[0].Path), "<Number>\\d+</Number>", "<Number>50</Number>"));
            var fifty = _fx.Session.Import(dbAddress, "xml", numbered, created.Fingerprint, Guid.NewGuid().ToString());
            var at50 = Native(_fx.ProjectPath, null, db);
            Assert.Equal(50, at50.Number);
            var bare = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(bare, File.ReadAllText(numbered).Replace("<Number>50</Number>", ""));
            _fx.Session.Import(dbAddress, "xml", bare, fifty.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(at50, Native(_fx.ProjectPath, null, db));
        }
        finally
        {
            var now = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address);
            _fx.Session.Import(address, "xml", original, now.Fingerprint, Guid.NewGuid().ToString());
            var left = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Address == dbAddress);
            if (left != null) _fx.Session.Delete(dbAddress, left.Fingerprint, Guid.NewGuid().ToString());
        }
        Assert.Equal(before, Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
    }

    [Fact] public void ANewBlockMayNotTakeTheNumberOfAnother()
    {
        // TIA Portal V20 takes a declared number another block already has (seen live: a new FC10 next to FC10, and
        // the next compile moved the automatically numbered original to FC11); a source naming its block FC 10
        // replaces the block that has that number, whatever its name
        const string address = "plc:PLC_1/blocks/20_Valves/Fx_LadInterlock";
        if (!_fx.ManifestAddresses.Contains(address)) return;
        var before = Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock");
        var id = Guid.NewGuid().ToString("N").Substring(0, 6);
        var copies = new List<string>();
        try
        {
            var cur = _fx.Session.Export(address, "auto", Tmp());
            if (cur.Form == "s7dcl")
            {
                var name = "Fx_SdCopy_" + id;
                var dir = Tmp();
                foreach (var f in cur.Files) File.WriteAllText(Path.Combine(dir, Path.GetFileName(f.Path)), File.ReadAllText(f.Path).Replace("\"Fx_LadInterlock\"", "\"" + name + "\""));
                var sd = Path.Combine(dir, Path.GetFileName(cur.Files.Single(f => f.Role == "primary").Path));
                File.WriteAllText(sd, File.ReadAllText(sd).Replace("S7_Language := \"LAD\";\r\n}", "S7_Language := \"LAD\";\r\n    S7_BlockNumber := \"" + before.Number + "\"\r\n}").Replace("S7_Language := \"LAD\";\n}", "S7_Language := \"LAD\";\n    S7_BlockNumber := \"" + before.Number + "\"\n}"));
                copies.Add("plc:PLC_1/blocks/20_Valves/" + name);
                var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(copies.Last(), "s7dcl", sd, "absent", Guid.NewGuid().ToString()));
                Assert.Equal("IMPORT_FAILED", ex.Code);
                Assert.Contains(name + " declares FC" + before.Number, ex.Message);
                Assert.Contains("is Fx_LadInterlock in TIA Portal", ex.Message);
            }
            var xml = _fx.Session.Export(address, "xml", Tmp());
            var xmlName = "Fx_XmlCopy_" + id;
            var xmlFile = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(xmlFile, File.ReadAllText(xml.Files.Single(f => f.Role == "primary").Path).Replace("<Name>Fx_LadInterlock</Name>", "<Name>" + xmlName + "</Name>"));
            copies.Add("plc:PLC_1/blocks/20_Valves/" + xmlName);
            Assert.Contains("<Number>" + before.Number + "</Number>", File.ReadAllText(xmlFile));
            var xex = Assert.Throws<RpcException>(() => _fx.Session.Import(copies.Last(), "xml", xmlFile, "absent", Guid.NewGuid().ToString()));
            Assert.Contains(xmlName + " declares FC" + before.Number + " (<Number>", xex.Message);
            // a source naming the block by its number would replace Fx_LadInterlock
            var scl = Path.Combine(Tmp(), "obj.scl");
            File.WriteAllText(scl, "FUNCTION FC " + before.Number + " : Void\nBEGIN\nEND_FUNCTION\n");
            copies.Add("plc:PLC_1/blocks/FC" + before.Number);
            var sex = Assert.Throws<RpcException>(() => _fx.Session.Import(copies.Last(), "scl", scl, "absent", Guid.NewGuid().ToString()));
            Assert.Contains("TIA Portal would replace Fx_LadInterlock", sex.Message);
            var listed = _fx.Session.ListObjects("PLC_1");
            Assert.Contains(listed, o => o.Address == address && o.Number == before.Number);
            foreach (var c in copies) Assert.DoesNotContain(listed, o => o.Address == c);
            Assert.Equal(before, Native(_fx.ProjectPath, "20_Valves", "Fx_LadInterlock"));
        }
        finally
        {
            foreach (var left in _fx.Session.ListObjects("PLC_1").Where(o => copies.Contains(o.Address)).ToList())
                _fx.Session.Delete(left.Address, left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    [Fact] public void AnSdImportKeepsTheNumberOfALadOb()
    {
        // a LAD OB on automatic numbering has no number in SD either; a plain SD import gave such an OB 200 the
        // number OB1, which Main has (seen live on V20)
        var main = _fx.Session.ListObjects("PLC_1").SingleOrDefault(o => o.Address == "plc:PLC_1/blocks/Main");
        if (main == null || main.Language != "LAD") return;
        var name = "Fx_Cycle_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        var address = "plc:PLC_1/blocks/" + name;
        foreach (var old in _fx.Session.ListObjects("PLC_1").Where(o => o.Address.StartsWith("plc:PLC_1/blocks/Fx_Cycle_", StringComparison.Ordinal)).ToList())
            _fx.Session.Delete(old.Address, old.Fingerprint, Guid.NewGuid().ToString());
        try
        {
            var xml = File.ReadAllText(_fx.Session.Export(main.Address, "xml", Tmp()).Files.Single(f => f.Role == "primary").Path);
            var file = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(file, new System.Text.RegularExpressions.Regex("<Number>\\d+</Number>").Replace(xml.Replace("<Name>Main</Name>", "<Name>" + name + "</Name>"), "<Number>200</Number>", 1));
            _fx.Session.Import(address, "xml", file, "absent", Guid.NewGuid().ToString());
            Assert.Equal((200, true), Native(_fx.ProjectPath, null, name));
            // V20's SD of an OB leaves out Initial_Call and Remanence, whose comments TIA Portal puts back on every
            // compile: rung keeps such an OB as SimaticML. A hand-written .s7dcl still reaches the SD import.
            var cur = _fx.Session.Export(address, "auto", Tmp());
            Assert.Equal("xml", cur.Form);
            Assert.Contains("SD_FALLBACK", cur.Warnings);
            var dir = Tmp();
            var sd = Path.Combine(dir, "obj.s7dcl");
            File.WriteAllText(sd, "{\n    S7_Optimized := \"TRUE\";\n    S7_Language := \"LAD\";\n}\nORGANIZATION_BLOCK \"" + name + "\"\n\n    {\n      S7_Language := \"LAD\"\n    }\n    NETWORK\n        RUNG wire#powerrail\n        END_RUNG\n\n    END_NETWORK\n\nEND_ORGANIZATION_BLOCK\n");
            File.WriteAllText(Path.Combine(dir, "obj.s7res"), "<root />\n");
            _fx.Session.Import(address, "s7dcl", sd, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal((200, true), Native(_fx.ProjectPath, null, name));
            Assert.Equal((1, true), Native(_fx.ProjectPath, null, "Main"));
        }
        finally
        {
            var left = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Address == address);
            if (left != null) _fx.Session.Delete(address, left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    [Fact] public void ProtectedBlockBecomesReadOnlyYaml()
    {
        if (!_fx.ManifestAddresses.Contains("plc:PLC_1/blocks/Fx_Secret")) return;
        var e = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == "plc:PLC_1/blocks/Fx_Secret");
        Assert.True(e.KnowHowProtected);
        var r = _fx.Session.Export(e.Address, "auto", Tmp());
        Assert.Equal("protected.yaml", r.Form);
        Assert.Contains("readOnly: true", File.ReadAllText(r.Files[0].Path));
    }

    [Fact] public void ImportRefusesProtectedObjects()
    {
        if (!_fx.ManifestAddresses.Contains("plc:PLC_1/blocks/Fx_Secret")) return;
        var e = _fx.Session.ListObjects("PLC_1").Single(o => o.Address == "plc:PLC_1/blocks/Fx_Secret");
        var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(e.Address, "scl", "C:\\nope.scl", e.Fingerprint, Guid.NewGuid().ToString()));
        Assert.Equal("READ_ONLY", ex.Code);
    }

    [Fact] public void ImportRefusesStaleRevision()
    {
        var ex = Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/blocks/20_Valves/Fx_Valve", "scl", "C:\\nope.scl", "fp:not-the-current-one", Guid.NewGuid().ToString()));
        Assert.Equal("STALE_REVISION", ex.Code);
    }

    [Fact] public void SclRoundTripIsGuardedAndReturnsFreshExport()
    {
        var address = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        var first = _fx.Session.Export(address, "auto", Tmp());
        var after = _fx.Session.Import(address, first.Form, first.Files[0].Path, first.Fingerprint, Guid.NewGuid().ToString());
        Assert.Equal("scl", after.Form);
        var again = _fx.Session.Export(address, "auto", Tmp());
        Assert.Equal(after.BundleHash, again.BundleHash);
        Assert.Equal(first.BundleHash, after.BundleHash); // import of an unchanged export is a no-op (no drift)
        Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == address); // still in its folder
    }

    [Fact] public void ImportRejectsASourceDeclaringAnotherBlock()
    {
        var address = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        var cur = _fx.Session.Export(address, "auto", Tmp());
        var evil = Path.Combine(Tmp(), "obj.scl");
        File.WriteAllText(evil, File.ReadAllText(cur.Files[0].Path).Replace("\"Fx_Valve\"", "\"Fx_Intruder\""));
        var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(address, "scl", evil, cur.Fingerprint, Guid.NewGuid().ToString()));
        Assert.Equal("IMPORT_FAILED", ex.Code);
        Assert.DoesNotContain(_fx.Session.ListObjects("PLC_1"), o => o.Address.EndsWith("/Fx_Intruder")); // rolled back
    }

    [Fact] public void NetworkSettingsAreAFileThatSetsTheInterfaces()
    {
        const string address = "plc:PLC_1/hardware/network";
        Assert.Equal("hardware", _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Kind);
        var cur = _fx.Session.Export(address, "auto", Tmp());
        Assert.Equal("yaml", cur.Form);
        var original = File.ReadAllText(cur.Files[0].Path).Replace("\r\n", "\n");
        Assert.Contains("\n\"PLC_1 / PROFINET interface_1\":\n  ip: ", original);
        var ip = System.Text.RegularExpressions.Regex.Match(original, @"\n  ip: (\S+)").Groups[1].Value;
        string Write(string text) { var p = Path.Combine(Tmp(), "obj.yaml"); File.WriteAllText(p, text); return p; }
        try
        {
            // an address and a PROFINET name set, then read back as TIA Portal has them
            var edited = original.Replace("  ip: " + ip + "\n", "  ip: 192.168.77.1\n");
            edited = edited.Substring(0, edited.IndexOf("deviceName: auto", StringComparison.Ordinal)) + "deviceName: Line PLC" + edited.Substring(edited.IndexOf('\n', edited.IndexOf("deviceName: auto", StringComparison.Ordinal)));
            var after = _fx.Session.Import(address, "yaml", Write(edited), cur.Fingerprint, Guid.NewGuid().ToString());
            var text = File.ReadAllText(after.Files[0].Path);
            Assert.Contains("ip: 192.168.77.1", text);
            Assert.Contains("deviceName: Line PLC\n", text.Replace("\r\n", "\n"));
            // a value TIA Portal refuses: the whole file is refused, with its line
            var bad = _fx.Session.Export(address, "auto", Tmp());
            var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(address, "yaml", Write(File.ReadAllText(bad.Files[0].Path).Replace("ip: 192.168.77.1", "ip: 0.0.0.0")), bad.Fingerprint, Guid.NewGuid().ToString()));
            Assert.Equal("IMPORT_FAILED", ex.Code);
            Assert.StartsWith("line 8: PLC_1 / PROFINET interface_1: ", ex.Message);
            Assert.Equal(bad.BundleHash, _fx.Session.Export(address, "auto", Tmp()).BundleHash);
            // a subnet mask for an address from DHCP: refused with its line, not dropped on the way back
            var text2 = File.ReadAllText(bad.Files[0].Path).Replace("\r\n", "\n");
            var at2 = text2.IndexOf("\"PLC_1 / PROFINET interface_2\"", StringComparison.Ordinal);
            var ip2 = System.Text.RegularExpressions.Regex.Match(text2.Substring(at2), @"\n  ip: (\S+)").Groups[1].Value;
            var dhcp = text2.Substring(0, at2) + text2.Substring(at2).Replace("  ip: " + ip2 + "\n", "  ip: dhcp\n").Replace("subnetMask: 255.255.255.0", "subnetMask: 255.255.0.0");
            var ex2 = Assert.Throws<RpcException>(() => _fx.Session.Import(address, "yaml", Write(dhcp), bad.Fingerprint, Guid.NewGuid().ToString()));
            Assert.Matches(@"^line \d+: PLC_1 / PROFINET interface_2: the address is dhcp, so there is no subnet mask to set; give ip an address first\. Nothing was changed\.$", ex2.Message);
            Assert.Equal(bad.BundleHash, _fx.Session.Export(address, "auto", Tmp()).BundleHash);
        }
        finally
        {
            var now = _fx.Session.Export(address, "auto", Tmp());
            _fx.Session.Import(address, "yaml", Write(original), now.Fingerprint, Guid.NewGuid().ToString());
        }
        Assert.Equal(cur.BundleHash, _fx.Session.Export(address, "auto", Tmp()).BundleHash);
    }
}

[Trait("Category", "NoPortal")]
public class NoPortalTests
{
    [Fact] public void AttachReturnsTypedError()
    {
        // with a TIA running (a fixture host) the project is what is missing
        var tia = System.Diagnostics.Process.GetProcessesByName("Siemens.Automation.Portal").Length > 0;
        var ex = Assert.Throws<RpcException>(() => OpennessSession.Attach(new BridgeArgs { ProjectPath = @"C:\nope\Nope.ap20" }, (n, p) => { }));
        Assert.Equal(tia ? "NO_PROJECT" : "TIA_NOT_RUNNING", ex.Code);
    }
}

[Trait("Category", "Tia")]
public class TwoWayAdapterTests : IClassFixture<FixtureSession>
{
    readonly FixtureSession _fx;
    public TwoWayAdapterTests(FixtureSession fx) { _fx = fx; }

    [Fact] public void WatchTableIsEditableAsXmlAndNoticesChangesInTia()
    {
        const string address = "plc:PLC_1/watch/Fx_Watch";
        if (!_fx.Session.ListObjects("PLC_1").Any(o => o.Address == address)) { Console.WriteLine("fixture without Fx_Watch (regenerate it): skipped"); return; }
        var cur = _fx.Session.Export(address, "auto", Tmp());
        Assert.Equal("xml", cur.Form);
        Assert.StartsWith("xh:", cur.Fingerprint);
        Assert.Equal(cur.Fingerprint, _fx.Session.Export(address, "auto", Tmp()).Fingerprint); // byte-stable
        // what a person does: the same table imported back is accepted, a stale revision is refused
        var same = Path.Combine(Tmp(), "obj.xml");
        File.Copy(cur.Files[0].Path, same);
        var r = _fx.Session.Import(address, "xml", same, cur.Fingerprint, Guid.NewGuid().ToString());
        Assert.Equal("xml", r.Form);
        Assert.Equal("STALE_REVISION", Assert.Throws<RpcException>(() => _fx.Session.Import(address, "xml", same, "xh:0000000000000000", Guid.NewGuid().ToString())).Code);
        // a force table stays read-only
        var force = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Kind == "forcetable");
        if (force != null)
        {
            var f = _fx.Session.Export(force.Address, "auto", Tmp());
            Assert.Equal("READ_ONLY", Assert.Throws<RpcException>(() => _fx.Session.Import(force.Address, "xml", f.Files[0].Path, f.Fingerprint, Guid.NewGuid().ToString())).Code);
        }
    }

    [Fact] public void ARefusedWatchTableImportLeavesTheTableAsItWas()
    {
        const string address = "plc:PLC_1/watch/Fx_Watch";
        if (!_fx.Session.ListObjects("PLC_1").Any(o => o.Address == address)) { Console.WriteLine("fixture without Fx_Watch (regenerate it): skipped"); return; }
        var cur = _fx.Session.Export(address, "auto", Tmp());
        var before = File.ReadAllText(cur.Files[0].Path);
        // an entry TIA Portal cannot take: TIA may keep a half-imported table, which rung puts back under the same
        // exclusive access as the import
        const string entry = "      <SW.WatchAndForceTables.PlcWatchTableEntry ID=\"90\" CompositionName=\"Entries\">\n        <AttributeList>\n          <Name>\"Nope\".nothing</Name>\n          <Address>%ZZ99.9</Address>\n        </AttributeList>\n      </SW.WatchAndForceTables.PlcWatchTableEntry>\n";
        var end = before.LastIndexOf("</ObjectList>", StringComparison.Ordinal);
        var close = before.LastIndexOf("  </SW.WatchAndForceTables.PlcWatchTable>", StringComparison.Ordinal);
        var bad = end > 0
            ? before.Substring(0, end) + entry + before.Substring(end)
            : before.Substring(0, close) + "    <ObjectList>\n" + entry + "    </ObjectList>\n" + before.Substring(close);
        var file = Path.Combine(Tmp(), "obj.xml");
        File.WriteAllText(file, bad);
        try
        {
            _fx.Session.Import(address, "xml", file, cur.Fingerprint, Guid.NewGuid().ToString());
            Console.WriteLine("TIA Portal took the entry; putting the table back");
            var now = _fx.Session.Export(address, "auto", Tmp());
            _fx.Session.Import(address, "xml", cur.Files[0].Path, now.Fingerprint, Guid.NewGuid().ToString());
        }
        catch (RpcException e)
        {
            Console.WriteLine("refused: " + e.Code + " " + e.Message);
        }
        Assert.Equal(before, File.ReadAllText(_fx.Session.Export(address, "auto", Tmp()).Files[0].Path));
    }

    [Fact] public void AFailedTableCreateLeavesNothingBehind()
    {
        // TIA Portal V20 created a new watch table with an entry it cannot hold, and then could not export it: the
        // import answered with an error and the broken table stayed in the project (seen live: listed after the error)
        const string address = "plc:PLC_1/watch/Fx_Watch";
        Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == address); // a fixture without it would test nothing
        var id = Guid.NewGuid().ToString("N").Substring(0, 6);
        var name = "Fx_NewWatch_" + id;
        var created = "plc:PLC_1/watch/Fx_Group_" + id + "/" + name;
        var good = File.ReadAllText(_fx.Session.Export(address, "auto", Tmp()).Files[0].Path).Replace("<Name>Fx_Watch</Name>", "<Name>" + name + "</Name>");
        const string entry = "      <SW.WatchAndForceTables.PlcWatchTableEntry ID=\"90\" CompositionName=\"Entries\">\n        <AttributeList>\n          <Name>\"Nope\".nothing</Name>\n          <Address>%ZZ99.9</Address>\n        </AttributeList>\n      </SW.WatchAndForceTables.PlcWatchTableEntry>\n";
        var end = good.LastIndexOf("</ObjectList>", StringComparison.Ordinal);
        var close = good.LastIndexOf("  </SW.WatchAndForceTables.PlcWatchTable>", StringComparison.Ordinal);
        var bad = end > 0 ? good.Substring(0, end) + entry + good.Substring(end) : good.Substring(0, close) + "    <ObjectList>\n" + entry + "    </ObjectList>\n" + good.Substring(close);
        var file = Path.Combine(Tmp(), "obj.xml");
        File.WriteAllText(file, bad);
        var op = Guid.NewGuid().ToString();
        try
        {
            var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(created, "xml", file, "absent", op));
            Assert.Equal("IMPORT_FAILED", ex.Code);
            Assert.Contains("rung removed the new table again", ex.Message);
            Assert.DoesNotContain(_fx.Session.ListObjects("PLC_1"), o => o.Address.StartsWith("plc:PLC_1/watch/Fx_Group_" + id, StringComparison.Ordinal));
            Assert.Empty(Receipts.Landed(new[] { op }));
            Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == address); // the original is still there
            // the same table without the broken entry is created at the same address
            File.WriteAllText(file, good);
            var retry = Guid.NewGuid().ToString();
            _fx.Session.Import(created, "xml", file, "absent", retry);
            Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == created);
            Assert.NotEmpty(Receipts.Landed(new[] { retry }));
            // a new tag table that names an unknown type: refused or taken, never left behind half-made
            var tags = File.ReadAllText(_fx.Session.Export("plc:PLC_1/tags/Fx_Inputs", "tags.xml", Tmp()).Files[0].Path).Replace("<Name>Fx_Inputs</Name>", "<Name>Fx_NewTags_" + id + "</Name>").Replace("Fx_Inputs_", "Fx_NewTag" + id + "_");
            var tagFile = Path.Combine(Tmp(), "obj.tags.xml");
            File.WriteAllText(tagFile, new System.Text.RegularExpressions.Regex("<DataTypeName>[^<]*</DataTypeName>").Replace(tags, "<DataTypeName>\"Nope\"</DataTypeName>", 1));
            var tagAddress = "plc:PLC_1/tags/Fx_NewTags_" + id;
            // V20 takes a tag of an unknown type (seen live) and can export the table: it lands whole, with its receipt
            var tagOp = Guid.NewGuid().ToString();
            _fx.Session.Import(tagAddress, "tags.xml", tagFile, "absent", tagOp);
            Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == tagAddress);
            Assert.Contains("Nope", File.ReadAllText(_fx.Session.Export(tagAddress, "tags.xml", Tmp()).Files[0].Path));
            Assert.NotEmpty(Receipts.Landed(new[] { tagOp }));
        }
        finally
        {
            // a watch table's revision is its exported bytes
            foreach (var left in _fx.Session.ListObjects("PLC_1").Where(o => o.Address.Contains("_" + id) && (o.Kind == "watchtable" || o.Kind == "tagtable")).ToList())
                _fx.Session.Delete(left.Address, left.Kind == "watchtable" ? _fx.Session.Export(left.Address, "auto", Tmp()).Fingerprint : left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    static string Tmp() => Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName;

    [Fact] public void TagTableIsATextListThatGoesBothWays()
    {
        const string address = "plc:PLC_1/tags/Fx_Outputs";
        var cur = _fx.Session.Export(address, "auto", Tmp());
        Assert.Equal("tags.st", cur.Form);
        var original = File.ReadAllText(cur.Files[0].Path).Replace("\r\n", "\n");
        Assert.Contains("\nVAR_GLOBAL\n", original);
        string Write(string text) { var p = Path.Combine(Tmp(), "obj.tags.st"); File.WriteAllText(p, text); return p; }
        try
        {
            // unchanged text: the same table comes back
            var same = _fx.Session.Import(address, "tags.st", Write(original), cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(cur.BundleHash, same.BundleHash);
            // a new tag with a comment and an HMI setting, and a constant
            var edited = original.Replace("END_VAR\n", "    \"Horn on\" {ExternalWritable := 'false'} AT %Q9.7 : Bool;  // warning horn\nEND_VAR\n\nVAR_GLOBAL CONSTANT\n    HornPulses : Int := 3;\nEND_VAR\n");
            var after = _fx.Session.Import(address, "tags.st", Write(edited), same.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(edited, File.ReadAllText(after.Files[0].Path).Replace("\r\n", "\n"));
            // a tag without an address: refused with its line, nothing changed
            var ex = Assert.Throws<RpcException>(() => _fx.Session.Import(address, "tags.st", Write(edited.Replace(" AT %Q9.7", "")), after.Fingerprint, Guid.NewGuid().ToString()));
            Assert.Equal("IMPORT_FAILED", ex.Code);
            Assert.Contains("Horn on has no address", ex.Message);
            Assert.Equal(after.BundleHash, _fx.Session.Export(address, "auto", Tmp()).BundleHash);
        }
        finally
        {
            var now = _fx.Session.Export(address, "auto", Tmp());
            _fx.Session.Import(address, "tags.st", Write(original), now.Fingerprint, Guid.NewGuid().ToString());
        }
        Assert.Equal(cur.BundleHash, _fx.Session.Export(address, "auto", Tmp()).BundleHash);
    }

    [Fact] public void CreatesANewBlockInANewFolderAndCompilesIt()
    {
        var name = "Fx_New_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        var address = "plc:PLC_1/blocks/30_New/" + name;
        var src = Path.Combine(Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName, "obj.scl");
        File.WriteAllText(src, "FUNCTION \"" + name + "\" : Void\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      A : Bool;\n   END_VAR\n\nBEGIN\n\t;\nEND_FUNCTION\n");
        // blocks earlier runs left behind go first, then this run's own: the fixture stays as generated
        foreach (var old in _fx.Session.ListObjects("PLC_1").Where(o => o.Address.StartsWith("plc:PLC_1/blocks/30_New/Fx_New_", StringComparison.Ordinal)).ToList())
            _fx.Session.Delete(old.Address, old.Fingerprint, Guid.NewGuid().ToString());
        try
        {
            var r = _fx.Session.Import(address, "scl", src, "absent", Guid.NewGuid().ToString());
            Assert.Equal("scl", r.Form);
            Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == address);
            Assert.DoesNotContain(_fx.Session.Compile("PLC_1", new[] { address }), m => m.Severity == "error");
        }
        finally
        {
            var created = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Address == address);
            if (created != null) _fx.Session.Delete(address, created.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    [Fact] public void ABlockOfASoftwareUnitIsCreatedListedEditedAndDeletedThere()
    {
        var name = "Fx_InUnit_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        var address = "plc:PLC_1/units/Fx_Unit/blocks/Unit_Folder/" + name;
        var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName;
        var src = Path.Combine(dir, "obj.scl");
        var text = "FUNCTION \"" + name + "\" : Void\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR_INPUT\n      A : Bool;\n   END_VAR\n\nBEGIN\n\t;\nEND_FUNCTION\n";
        File.WriteAllText(src, text);
        foreach (var old in _fx.Session.ListObjects("PLC_1").Where(o => o.Address.StartsWith("plc:PLC_1/units/Fx_Unit/blocks/Unit_Folder/Fx_InUnit_", StringComparison.Ordinal)).ToList())
            _fx.Session.Delete(old.Address, old.Fingerprint, Guid.NewGuid().ToString());
        try
        {
            var created = _fx.Session.Import(address, "scl", src, "absent", Guid.NewGuid().ToString());
            Assert.Equal(address, created.Address);
            Assert.Contains(_fx.Session.ListObjects("PLC_1"), o => o.Address == address && o.Unit == "Fx_Unit" && o.Fingerprint == created.Fingerprint);
            // the PLC's names are taken across its units: the same name next to the PLC's own blocks is refused
            var clash = Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/blocks/" + name, "scl", src, "absent", Guid.NewGuid().ToString()));
            Assert.Equal("NAME_TAKEN", clash.Code);
            Assert.Contains(address, clash.Message);
            // edited through the unit's own sources, found again in the unit after the import
            File.WriteAllText(src, text.Replace("\t;", "\t; // edited"));
            var edited = _fx.Session.Import(address, "scl", src, created.Fingerprint, Guid.NewGuid().ToString());
            Assert.Contains("// edited", File.ReadAllText(_fx.Session.Export(address, "auto", Tmp()).Files[0].Path));
            Assert.DoesNotContain(_fx.Session.Compile("PLC_1", new[] { address }), m => m.Severity == "error");
            _fx.Session.Delete(address, edited.Fingerprint, Guid.NewGuid().ToString());
            Assert.DoesNotContain(_fx.Session.ListObjects("PLC_1"), o => o.Address == address);
            Assert.Equal("NOT_FOUND", Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/units/No_Unit/blocks/" + name, "scl", src, "absent", Guid.NewGuid().ToString())).Code);
        }
        finally
        {
            var left = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Address == address);
            if (left != null) _fx.Session.Delete(address, left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    [Fact] public void ADataTypeAndATagTableOfASoftwareUnitLiveInTheUnitsOwnFolders()
    {
        var id = Guid.NewGuid().ToString("N").Substring(0, 6);
        var udt = "plc:PLC_1/units/Fx_Unit/types/Fx_UnitType_" + id;
        var table = "plc:PLC_1/units/Fx_Unit/tags/Fx_UnitTags_" + id;
        var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName;
        var udtFile = Path.Combine(dir, "obj.udt");
        var tagFile = Path.Combine(dir, "obj.tags.st");
        File.WriteAllText(udtFile, "TYPE \"Fx_UnitType_" + id + "\"\nVERSION : 0.1\n   STRUCT\n      a : Bool;\n   END_STRUCT;\n\nEND_TYPE\n");
        File.WriteAllText(tagFile, "VAR_GLOBAL\n    UnitTag_" + id + " AT %M90.0 : Bool;\nEND_VAR\n");
        foreach (var old in _fx.Session.ListObjects("PLC_1").Where(o => o.Address.Contains("/units/Fx_Unit/types/Fx_UnitType_") || o.Address.Contains("/units/Fx_Unit/tags/Fx_UnitTags_")).ToList())
            _fx.Session.Delete(old.Address, old.Fingerprint, Guid.NewGuid().ToString());
        try
        {
            var t = _fx.Session.Import(udt, "udt", udtFile, "absent", Guid.NewGuid().ToString());
            var g = _fx.Session.Import(table, "tags.st", tagFile, "absent", Guid.NewGuid().ToString());
            var listed = _fx.Session.ListObjects("PLC_1");
            Assert.Contains(listed, o => o.Address == udt && o.Unit == "Fx_Unit" && o.Kind == "type");
            Assert.Contains(listed, o => o.Address == table && o.Unit == "Fx_Unit" && o.Kind == "tagtable");
            // a data type's name is taken PLC-wide: the same name in the PLC's own types is refused
            Assert.Equal("NAME_TAKEN", Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/types/Fx_UnitType_" + id, "udt", udtFile, "absent", Guid.NewGuid().ToString())).Code);
            File.WriteAllText(tagFile, "VAR_GLOBAL\n    UnitTag_" + id + " AT %M90.1 : Bool;  // moved\nEND_VAR\n");
            g = _fx.Session.Import(table, "tags.st", tagFile, g.Fingerprint, Guid.NewGuid().ToString());
            Assert.Contains("%M90.1", File.ReadAllText(_fx.Session.Export(table, "auto", Tmp()).Files[0].Path));
            _fx.Session.Delete(table, g.Fingerprint, Guid.NewGuid().ToString());
            _fx.Session.Delete(udt, t.Fingerprint, Guid.NewGuid().ToString());
            Assert.DoesNotContain(_fx.Session.ListObjects("PLC_1"), o => o.Address == udt || o.Address == table);
        }
        finally
        {
            foreach (var left in _fx.Session.ListObjects("PLC_1").Where(o => o.Address == udt || o.Address == table).ToList())
                _fx.Session.Delete(left.Address, left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    [Fact] public void RepeatedInventoriesReuseFingerprintsButSeeChanges()
    {
        // an idle watch must not recompute every fingerprint on every pass
        _fx.Session.ListObjects("PLC_1");
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var first = _fx.Session.ListObjects("PLC_1").ToDictionary(o => o.Address, o => o.Fingerprint);
        var warm = sw.ElapsedMilliseconds;
        Console.WriteLine("warm inventory: " + warm + " ms for " + first.Count + " objects");
        // a change in TIA shows up in the next inventory
        var address = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        var export = _fx.Session.Export(address, "auto", Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N")));
        var edited = Path.Combine(Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName, "obj.scl");
        var original = File.ReadAllText(export.Files[0].Path);
        File.WriteAllText(edited, original.Replace("#Open := FALSE;", "#Open := FALSE; // cache probe " + Guid.NewGuid().ToString("N").Substring(0, 6)));
        var changed = _fx.Session.Import(address, "scl", edited, export.Fingerprint, Guid.NewGuid().ToString());
        var after = _fx.Session.ListObjects("PLC_1").ToDictionary(o => o.Address, o => o.Fingerprint);
        Assert.NotEqual(first[address], after[address]);
        // put the block back as it was
        File.WriteAllText(edited, original);
        _fx.Session.Import(address, "scl", edited, changed.Fingerprint, Guid.NewGuid().ToString());
    }

    [Fact] public void ListsConnectionModesAndReportsOffline()
    {
        var c = _fx.Session.Connections("PLC_1", scan: null);
        Assert.NotEmpty(c.Modes);
        Assert.Contains(c.Modes, m => m.PcInterfaces.Count > 0);
        Assert.Equal("Offline", _fx.Session.Online("PLC_1", "state", null).State);
    }

    [Fact] public void DownloadNeedsABridgeStartedForIt()
    {
        using (var plain = OpennessSession.Attach(new BridgeArgs { ProjectPath = _fx.ProjectPath }, (n, p) => { }))
        {
            var ex = Assert.Throws<RpcException>(() => plain.Download(new DownloadRequest { Device = "PLC_1" }));
            Assert.Equal("DOWNLOAD_DISABLED", ex.Code);
        }
    }

    [Fact] public void DownloadWithoutATargetExplainsWhatToConfigure()
    {
        var ex = Assert.Throws<RpcException>(() => _fx.Session.Download(new DownloadRequest { Device = "PLC_1" }));
        Assert.Equal("NO_TARGET", ex.Code);
        Assert.Contains("rung interfaces", ex.Message);
    }

    [Fact] public void CompilesTheHardware() =>
        Assert.NotEmpty(_fx.Session.CompileHardware("PLC_1"));

    [Fact] public void ArchivesTheProjectAndKeepsTheNewestArchives()
    {
        // a short folder: TIA Portal refuses archive paths over 143 characters
        var dir = Path.Combine(Path.GetPathRoot(Path.GetTempPath()), "rung-it-zap", Guid.NewGuid().ToString("N").Substring(0, 8));
        try
        {
            var first = _fx.Session.Archive(dir, 2);
            Assert.True(File.Exists(first.Path), first.Path);
            Assert.EndsWith(".zap20", first.Path);
            Assert.True(first.Bytes > 0);
            System.Threading.Thread.Sleep(1100); // the name carries the second
            _fx.Session.Archive(dir, 2);
            System.Threading.Thread.Sleep(1100);
            var third = _fx.Session.Archive(dir, 2);
            var left = Directory.GetFiles(dir, "*.zap20");
            Assert.Equal(2, left.Length);
            Assert.Contains(third.Path, left);
            Assert.DoesNotContain(first.Path, left);
            Assert.Contains(first.Path, third.Removed);
        }
        finally
        {
            try { Directory.Delete(dir, true); } catch (IOException) { }
        }
    }

    [Fact] public void ArchivesIntoAFolderOfThisProjectFileNotOfItsName()
    {
        var a = _fx.Session.Archive(null, 10);
        try { Assert.Matches(@"\\rung\\backups\\RungFixture-[0-9a-f]{8}\\RungFixture_\d{8}_\d{6}\.zap20$", a.Path); }
        finally { try { File.Delete(a.Path); } catch (IOException) { } }
    }

    [Fact] public void ACopyInAnotherFolderNeverOverwritesTheOriginal()
    {
        // GenerateBlocksFromSource replaces a same-named block wherever it lives
        var original = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        var before = _fx.Session.Export(original, "auto", Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N")));
        var copy = Path.Combine(Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName, "obj.scl");
        File.WriteAllText(copy, File.ReadAllText(before.Files[0].Path).Replace("#Open := FALSE;", "#Open := TRUE;"));
        var ex = Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/blocks/10_Drives/Fx_Valve", "scl", copy, "absent", Guid.NewGuid().ToString()));
        Assert.Equal("NAME_TAKEN", ex.Code);
        Assert.Contains(original, ex.Message);
        var after = _fx.Session.Export(original, "auto", Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N")));
        Assert.Equal(before.BundleHash, after.BundleHash);
        Assert.DoesNotContain(_fx.Session.ListObjects("PLC_1"), o => o.Address == "plc:PLC_1/blocks/10_Drives/Fx_Valve");
    }

    [Fact] public void CompileOfBrokenBlockReportsErrorsWithAddress()
    {
        var msgs = _fx.Session.Compile("PLC_1", new[] { "plc:PLC_1/blocks/Fx_Broken" });
        Assert.Contains(msgs, m => m.Severity == "error" && m.Address == "plc:PLC_1/blocks/Fx_Broken");
    }

    [Fact] public void CreatingAnExistingObjectIsRefused() =>
        Assert.Equal("STALE_REVISION", Assert.Throws<RpcException>(() => _fx.Session.Import("plc:PLC_1/blocks/20_Valves/Fx_Valve", "scl", @"C:\x.scl", "absent", Guid.NewGuid().ToString())).Code);
}

[Trait("Category", "Tia")]
public class XRefAdapterTests : IClassFixture<FixtureSession>
{
    readonly FixtureSession _fx;
    public XRefAdapterTests(FixtureSession fx) { _fx = fx; }

    [Fact] public void GlobalDbReportsItsUsers()
    {
        _fx.Session.ListObjects("PLC_1");
        var entries = _fx.Session.XRef("plc:PLC_1/blocks/Fx_Global");
        Assert.NotNull(entries); // content depends on fixture usage
    }
}

[Trait("Category", "Tia")]
public class DescribeAdapterTests : IClassFixture<FixtureSession>
{
    readonly FixtureSession _fx;
    public DescribeAdapterTests(FixtureSession fx) { _fx = fx; }

    [Fact] public void HardwareViewContainsTheCpu()
    {
        var tree = _fx.Session.Describe("hardware", 5000);
        Assert.Contains(tree.Children["Devices"], d => d.Name != null);
    }

    [Fact] public void LibrariesViewHasTheProjectLibraryAndTheSystemLibraries()
    {
        var tree = _fx.Session.Describe("libraries", 5000);
        var lib = Assert.Single(tree.Children["ProjectLibrary"]);
        Assert.Equal("Types", Assert.Single(lib.Children["Types"]).Name);
        Assert.Contains(tree.Children["GlobalLibraries"], g => g.Attributes.TryGetValue("LibraryType", out var t) && t == "System");
    }

    [Fact] public void UnitsViewListsTheSoftwareUnitsOfEachPlc()
    {
        var plc = Assert.Single(_fx.Session.Describe("units", 5000).Children["Plcs"]);
        Assert.Equal("PLC_1", plc.Name);
        Assert.Contains(plc.Children["Units"], u => u.Name == "Fx_Unit" && u.Attributes.ContainsKey("NamespacePreset"));
    }

    [Fact] public void UnknownScopeIsRejected() =>
        Assert.Equal("BAD_REQUEST", Assert.Throws<RpcException>(() => _fx.Session.Describe("nope", 10)).Code);
}
