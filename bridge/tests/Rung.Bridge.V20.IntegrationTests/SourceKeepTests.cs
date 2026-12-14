// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Xml.Linq;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Protocol;
using Xunit;

// TIA Portal V20 generates a block anew from a source and resets what the text cannot hold (seen live: a one-line
// SCL edit turned automatic ENO off, an unedited .scl or .db reset the memory reserve from 180 to 100, German
// texts, network texts and member translations went blank). rung puts back what certainly belongs where it was, and
// names the rest in a warning; the import is never refused for it.
[Trait("Category", "Tia")]
public class SourceKeepTests : IClassFixture<FixtureSession>
{
    readonly FixtureSession _fx;
    public SourceKeepTests(FixtureSession fx) { _fx = fx; }

    static string Tmp() => Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "rung-it", Guid.NewGuid().ToString("N"))).FullName;

    static Siemens.Engineering.LanguageSettings Languages(Siemens.Engineering.TiaPortal portal) => portal.Projects.First().LanguageSettings;

    /// <summary>Makes German an active language of the fixture over a second attach; true when it was not.</summary>
    bool AddGerman()
    {
        var process = Siemens.Engineering.TiaPortal.GetProcesses().First(p => p.ProjectPath != null && string.Equals(p.ProjectPath.FullName, Path.GetFullPath(_fx.ProjectPath), StringComparison.OrdinalIgnoreCase));
        using (var portal = process.Attach())
        {
            var settings = Languages(portal);
            var de = settings.Languages.Find(new CultureInfo("de-DE"));
            if (settings.ActiveLanguages.Contains(de)) return false;
            settings.ActiveLanguages.Add(de);
            return true;
        }
    }

    void DropGerman()
    {
        var process = Siemens.Engineering.TiaPortal.GetProcesses().First(p => p.ProjectPath != null && string.Equals(p.ProjectPath.FullName, Path.GetFullPath(_fx.ProjectPath), StringComparison.OrdinalIgnoreCase));
        using (var portal = process.Attach())
        {
            var settings = Languages(portal);
            settings.ActiveLanguages.Remove(settings.Languages.Find(new CultureInfo("de-DE")));
        }
    }

    /// <summary>The export with the given settings, German and English texts everywhere and bilingual member comments.</summary>
    static string Seed(string xml, string settings)
    {
        var doc = XDocument.Parse(xml, LoadOptions.PreserveWhitespace);
        var root = doc.Root.Elements().First(e => e.Name.LocalName.StartsWith("SW.", StringComparison.Ordinal));
        var list = root.Element("AttributeList");
        foreach (var pair in settings.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries).Select(p => p.Split('=')))
        {
            var element = list.Element(pair[0]);
            if (element == null)
            {
                element = new XElement(pair[0]);
                var previous = list.Elements().LastOrDefault(e => string.CompareOrdinal(e.Name.LocalName, pair[0]) < 0);
                if (previous != null) previous.AddAfterSelf(element); else list.AddFirst(element);
            }
            element.Value = pair[1];
        }
        foreach (var item in doc.Descendants("MultilingualTextItem"))
        {
            var culture = item.Element("AttributeList").Element("Culture").Value;
            var composition = (string)item.Parent.Parent.Attribute("CompositionName");
            item.Element("AttributeList").Element("Text").Value = (culture == "de-DE" ? "Wartung " : "Service ") + composition;
        }
        foreach (var member in doc.Descendants().Where(e => e.Name.LocalName == "Member" && e.Parent.Name.LocalName == "Section" && (string)e.Attribute("Datatype") != "Void"))
        {
            var ns = member.Name.Namespace;
            member.Elements(ns + "Comment").Remove();
            var comment = new XElement(ns + "Comment",
                new XElement(ns + "MultiLanguageText", new XAttribute("Lang", "de-DE"), "de " + (string)member.Attribute("Name")),
                new XElement(ns + "MultiLanguageText", new XAttribute("Lang", "en-US"), "en " + (string)member.Attribute("Name")));
            var attributes = member.Element(ns + "AttributeList");
            if (attributes != null) attributes.AddAfterSelf(comment); else member.AddFirst(comment);
        }
        return doc.Declaration + "\n" + doc.ToString(SaveOptions.DisableFormatting);
    }

    string Xml(string address) => File.ReadAllText(_fx.Session.Export(address, "xml", Tmp()).Files.Single(f => f.Role == "primary").Path);

    static string Code(string xml) =>
        string.Concat(XDocument.Parse(xml).Descendants().Where(e => e.Name.LocalName == "NetworkSource").Select(e => e.ToString()));

    /// <summary>Seeds the object, runs the check, and puts the fixture's own version and languages back.</summary>
    void Seeded(string address, string settings, Action<string, ExportResultView> check)
    {
        var added = AddGerman();
        // a DB of a type another test put back is uncompiled, and TIA Portal exports no uncompiled block
        _fx.Session.Compile(AddressFormat.Parse(address).Device, new[] { address });
        var original = _fx.Session.Export(address, "xml", Tmp());
        try
        {
            var file = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(file, Seed(File.ReadAllText(original.Files.Single(f => f.Role == "primary").Path), settings));
            var seeded = _fx.Session.Import(address, "xml", file, original.Fingerprint, Guid.NewGuid().ToString());
            var before = Xml(address);
            Assert.Contains("Wartung", before);
            foreach (var pair in settings.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) Assert.Contains("<" + pair.Replace("=", ">") + "</" + pair.Split('=')[0] + ">", before);
            check(before, new ExportResultView { Fingerprint = _fx.Session.ListObjects(AddressFormat.Parse(address).Device).Single(o => o.Address == address).Fingerprint });
        }
        finally
        {
            var now = _fx.Session.ListObjects(AddressFormat.Parse(address).Device).Single(o => o.Address == address);
            _fx.Session.Import(address, "xml", original.Files.Single(f => f.Role == "primary").Path, now.Fingerprint, Guid.NewGuid().ToString());
            if (added) DropGerman();
        }
    }

    public sealed class ExportResultView { public string Fingerprint; }

    [Theory]
    [InlineData("plc:PLC_1/blocks/20_Valves/Fx_Valve", "scl", "SetENOAutomatically=true;IsIECCheckEnabled=true;UDABlockProperties=keep")]
    [InlineData("plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor", "scl", "SetENOAutomatically=true;MemoryReserve=180;IsRetainMemResEnabled=true")]
    [InlineData("plc:PLC_1/blocks/Fx_Global", "db", "MemoryReserve=180;IsRetainMemResEnabled=true")]
    [InlineData("plc:PLC_1/types/Fx_Types", "udt", "")]
    [InlineData("plc:PLC_1/blocks/Fx_Stl", "awl", "")]
    public void ASourceImportKeepsWhatTheTextCannotHold(string address, string form, string settings)
    {
        Seeded(address, settings, (before, cur) =>
        {
            var source = _fx.Session.Export(address, form, Tmp());
            var path = source.Files.Single(f => f.Role == "primary").Path;
            var text = File.ReadAllText(path);
            // one edit of the code and one of a text the source holds (the English title): both are the person's
            // (the sync e2e suite toggles another line of Fx_Valve and may leave it so)
            Assert.Contains("TITLE = Service Title", text);
            text = text.Replace("TITLE = Service Title", "TITLE = Service Title, edited").Replace("#Open := FALSE;", "#Open := FALSE AND #Mode = 1;");
            File.WriteAllText(path, text);
            var result = _fx.Session.Import(address, form, path, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Null(result.SourceWarnings);
            var after = Xml(address);
            var left = SourceKeep.Merge(before, after, "en-US");
            Assert.Empty(left.Unplaced);
            Assert.True(left.Restored.Count == 0, "lost: " + string.Join(", ", left.Restored));
            Assert.Contains("<Text>Service Title, edited</Text>", after);
            if (address.EndsWith("Fx_Valve")) Assert.NotEqual(Code(before), Code(after));
            // a second, unchanged import changes nothing
            var again = _fx.Session.Export(address, form, Tmp());
            _fx.Session.Import(address, form, again.Files.Single(f => f.Role == "primary").Path, again.Fingerprint, Guid.NewGuid().ToString());
            Assert.Equal(after, Xml(address));
        });
    }

    [Fact] public void ASourceImportThatDoesNotCompileLandsAndSaysWhatWasLost()
    {
        // half-finished code is synced to see TIA Portal's errors: the import lands as in 0.3.7, the compile errors
        // come back from the compile, and a warning names what rung could not put back
        const string address = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        Seeded(address, "SetENOAutomatically=true", (before, cur) =>
        {
            var source = _fx.Session.Export(address, "scl", Tmp());
            var path = source.Files.Single(f => f.Role == "primary").Path;
            var text = File.ReadAllText(path);
            Assert.Contains("#Open := FALSE;", text);
            File.WriteAllText(path, text.Replace("#Open := FALSE;", "#Open := #Nowhere;"));
            var result = _fx.Session.Import(address, "scl", path, cur.Fingerprint, Guid.NewGuid().ToString());
            var warning = Assert.Single(result.SourceWarnings);
            Assert.Contains("In Fx_Valve,", warning);
            Assert.Contains("automatic ENO was on and is now off", warning);
            Assert.Contains("the title (de-DE)", warning);
            Assert.Contains("does not compile now", warning);
            Assert.Equal(false, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).IsConsistent);
            var errors = _fx.Session.Compile("PLC_1", new[] { address });
            Assert.Contains(errors, m => m.Severity == "error" && m.Description.Contains("Nowhere"));
        });
    }

    [Theory, InlineData(false), InlineData(true)]
    public void FixingBrokenSclInAnotherSessionRestoresTheLastGoodSettingsAndTexts(bool brokenTwice)
    {
        const string address = "plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor";
        Seeded(address, "SetENOAutomatically=true;MemoryReserve=180", (before, cur) =>
        {
            var path = _fx.Session.Export(address, "scl", Tmp()).Files.Single(f => f.Role == "primary").Path;
            var text = File.ReadAllText(path);
            Assert.Contains("#Running := #Latch;", text);
            File.WriteAllText(path, text.Replace("#Running := #Latch;", "#Running := #Nowhere;"));
            var broken = _fx.Session.Import(address, "scl", path, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Contains(broken.SourceWarnings, w => w.Contains("does not compile"));
            if (brokenTwice)
            {
                File.WriteAllText(path, text.Replace("#Running := #Latch;", "#Running := #Missing;"));
                var again = _fx.Session.Import(address, "scl", path, broken.Fingerprint, Guid.NewGuid().ToString());
                Assert.Contains(again.SourceWarnings, w => w.Contains("sync again"));
            }
            using (var next = new FixtureSession())
            {
                var rev = next.Session.ListObjects("PLC_1").Single(o => o.Address == address).Fingerprint;
                File.WriteAllText(path, text.Replace("#Running := #Latch;", "#Running := NOT #Latch;"));
                var fix = next.Session.Import(address, "scl", path, rev, Guid.NewGuid().ToString());
                var after = File.ReadAllText(next.Session.Export(address, "xml", Tmp()).Files.Single(f => f.Role == "primary").Path);
                Assert.Contains("NOT #Latch", File.ReadAllText(fix.Files[0].Path));
                Assert.Empty(SourceKeep.Merge(before, after, "en-US").Restored);
                Assert.Contains("<SetENOAutomatically>true</SetENOAutomatically>", after);
                Assert.Contains("<MemoryReserve>180</MemoryReserve>", after);
                Assert.Contains("Wartung Title", after);
                Assert.Null(fix.SourceWarnings);
            }
        });
    }

    [Fact] public void AnotherBrokenRevisionDoesNotInheritAnOlderExportsTexts()
    {
        const string address = "plc:PLC_1/blocks/20_Valves/Fx_Valve";
        Seeded(address, "SetENOAutomatically=true", (before, cur) =>
        {
            var path = _fx.Session.Export(address, "scl", Tmp()).Files.Single(f => f.Role == "primary").Path;
            var text = File.ReadAllText(path);
            File.WriteAllText(path, text.Replace("#Open := FALSE;", "#Open := #Nowhere;"));
            var broken = _fx.Session.Import(address, "scl", path, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Contains(broken.SourceWarnings, w => w.Contains("sync again"));
            // Another user without our receipts changes the inconsistent block.
            var dir = Environment.GetEnvironmentVariable("RUNG_RECEIPTS_DIR");
            string revision;
            try
            {
                Environment.SetEnvironmentVariable("RUNG_RECEIPTS_DIR", Tmp());
                File.WriteAllText(path, text.Replace("#Open := FALSE;", "#Open := #Elsewhere;"));
                revision = _fx.Session.Import(address, "scl", path, broken.Fingerprint, Guid.NewGuid().ToString()).Fingerprint;
            }
            finally { Environment.SetEnvironmentVariable("RUNG_RECEIPTS_DIR", dir); }
            File.WriteAllText(path, text);
            var fix = _fx.Session.Import(address, "scl", path, revision, Guid.NewGuid().ToString());
            Assert.Contains(fix.SourceWarnings, w => w.Contains("could not"));
            Assert.DoesNotContain("Wartung", Xml(address));
        });
    }

    [Fact] public void ALongWarningPointsToEveryItemTheImportLost()
    {
        const string address = "plc:PLC_1/blocks/10_Drives/Motors/Fx_Motor";
        Seeded(address, "SetENOAutomatically=true;MemoryReserve=180", (before, cur) =>
        {
            var path = _fx.Session.Export(address, "scl", Tmp()).Files.Single(f => f.Role == "primary").Path;
            File.WriteAllText(path, File.ReadAllText(path).Replace("#Running := #Latch;", "#Running := #Missing;"));
            var id = Guid.NewGuid().ToString();
            var broken = _fx.Session.Import(address, "scl", path, cur.Fingerprint, id);
            var warning = Assert.Single(broken.SourceWarnings);
            var items = SourceKeep.AtRisk(before, "en-US");
            Assert.True(items.Count > 10);
            Assert.Contains("and " + (items.Count - 10) + " more", warning);
            var list = Path.Combine(Receipts.Dir, id + ".txt");
            Assert.Contains(list, warning);
            Assert.Equal(items, File.ReadAllLines(list));
            Assert.Equal(warning, Assert.Single(Receipts.Losses(new[] { id })[id]));
        });
    }

    static string[] Networks(string xml)
    {
        var parts = xml.Split(new[] { "<SW.Blocks.CompileUnit" }, StringSplitOptions.None).Skip(1).ToArray();
        return parts.Select(p => p.Substring(0, p.IndexOf("</SW.Blocks.CompileUnit>", StringComparison.Ordinal))).ToArray();
    }

    [Fact] public void AnStlNetworkAddedInATwoLanguageProjectImportsAndKeepsTheOthersTranslations()
    {
        // a network added in front used to have every translation refused as "without a place"
        const string address = "plc:PLC_1/blocks/Fx_Stl";
        Seeded(address, "", (before, cur) =>
        {
            Assert.Single(Networks(before));
            var source = _fx.Session.Export(address, "awl", Tmp());
            var path = source.Files.Single(f => f.Role == "primary").Path;
            var text = File.ReadAllText(path);
            var at = text.IndexOf("NETWORK", StringComparison.Ordinal);
            Assert.True(at > 0, text);
            File.WriteAllText(path, text.Insert(at, "NETWORK\nTITLE = Added\n      A     #B;\n      =     #Q;\n\n"));
            var result = _fx.Session.Import(address, "awl", path, cur.Fingerprint, Guid.NewGuid().ToString());
            Assert.Null(result.SourceWarnings);
            var networks = Networks(Xml(address));
            Assert.Equal(2, networks.Length);
            Assert.Contains("<Text>Added</Text>", networks[0]);
            Assert.DoesNotContain("Wartung", networks[0]);
            Assert.Contains("<Text>Wartung Title</Text>", networks[1]);
            Assert.Contains("<Text>Wartung Comment</Text>", networks[1]);
        });
    }

    [Fact] public void AnStlNetworkCopiedWithTheOriginalChangedGetsAWarningNotAWrongText()
    {
        // review 126: the copy has the original's old code, the original keeps its title; the keys disagree
        const string address = "plc:PLC_1/blocks/Fx_Stl";
        Seeded(address, "", (before, cur) =>
        {
            var (warnings, _, after) = EditSource(address, "awl", before, text =>
            {
                var start = text.IndexOf("NETWORK", StringComparison.Ordinal);
                var end = text.IndexOf("END_FUNCTION", StringComparison.Ordinal);
                var network = text.Substring(start, end - start);
                Assert.Contains("TITLE = Service Title", network);
                var at = network.IndexOf("#B", StringComparison.Ordinal);
                Assert.True(at > 0, network);
                var changed = network.Substring(0, at) + "#A" + network.Substring(at + 2);
                return text.Substring(0, start) + changed + network.Replace("TITLE = Service Title", "TITLE = New") + text.Substring(end);
            });
            var networks = Networks(after);
            Assert.Equal(2, networks.Length);
            Assert.Contains("<Text>New</Text>", networks[1]);
            Assert.All(networks, n => Assert.DoesNotContain("<Text>Wartung", n));
            var warning = Assert.Single(warnings, w => w.Contains("network 1 title (de-DE)"));
            Assert.Contains("could not tell for certain", warning);
        });
    }

    [Fact] public void TwoUnchangedStlNetworksSharingATitleKeepTheirTranslationsThroughAnEditOfAThird()
    {
        // review 128: a title two networks share names neither of them, their code still does
        const string address = "plc:PLC_1/blocks/Fx_Stl";
        Seeded(address, "", (seeded, cur) =>
        {
            const string start = "<SW.Blocks.CompileUnit", stop = "</SW.Blocks.CompileUnit>";
            var from = seeded.IndexOf(start, StringComparison.Ordinal);
            var to = seeded.IndexOf(stop, from, StringComparison.Ordinal) + stop.Length;
            var unit = seeded.Substring(from, to - from);
            Assert.Contains("<Text>Service Title</Text>", unit);
            Assert.Contains("<Component Name=\"B\" />", unit);
            // the second: the same English title, other code; the third: its own title and code
            var second = unit.Replace("ID=\"", "ID=\"F").Replace("Wartung", "Zweite").Replace("<Component Name=\"B\" />", "<Component Name=\"A\" />");
            var third = unit.Replace("ID=\"", "ID=\"E").Replace("Wartung", "Dritte").Replace("Service", "Third").Replace("<Component Name=\"A\" />", "<Component Name=\"B\" />");
            var file = Path.Combine(Tmp(), "three.xml");
            File.WriteAllText(file, seeded.Insert(to, second + third));
            _fx.Session.Import(address, "xml", file, cur.Fingerprint, Guid.NewGuid().ToString());
            var before = Xml(address);
            Assert.Equal(3, Networks(before).Length);
            var (warnings, _, after) = EditSource(address, "awl", before, text =>
            {
                var at = text.IndexOf("TITLE = Third Title", StringComparison.Ordinal);
                Assert.True(at > 0, text);
                var end = text.IndexOf("END_FUNCTION", at, StringComparison.Ordinal);
                return text.Insert(end, "      =     #Q;\n\n");
            });
            Assert.Empty(warnings);
            var networks = Networks(after);
            Assert.Equal(3, networks.Length);
            Assert.Contains("<Text>Wartung Title</Text>", networks[0]);
            Assert.Contains("<Text>Wartung Comment</Text>", networks[0]);
            Assert.Contains("<Text>Zweite Title</Text>", networks[1]);
            Assert.Contains("<Text>Zweite Comment</Text>", networks[1]);
            Assert.Contains("<Text>Dritte Title</Text>", networks[2]);
            Assert.DoesNotContain("Zweite", networks[0]);
            Assert.DoesNotContain("Wartung", networks[1]);
        });
    }

    [Fact] public void AMemberThatChangedItsTypeGetsAWarningNotTheOldTranslation()
    {
        const string address = "plc:PLC_1/types/Fx_Types";
        Seeded(address, "", (before, cur) =>
        {
            var (warnings, _, after) = EditSource(address, "udt", before, text => text.Replace("Mode : Int;", "Mode : Bool;"));
            var mode = XDocument.Parse(after).Descendants().First(e => e.Name.LocalName == "Member" && (string)e.Attribute("Name") == "Mode");
            Assert.Equal("Bool", (string)mode.Attribute("Datatype"));
            Assert.DoesNotContain("de Mode", mode.ToString());
            Assert.Contains(warnings, w => w.Contains("the comment of Mode (de-DE)") && w.Contains("could not tell for certain"));
            // the members that stayed the same got theirs back
            Assert.Contains("de Setpoint", after);
        });
    }

    [Fact] public void ABlockHeldUncompiledKeepsItsSettings()    {
        // a caller whose callee changed its interface has no export until it compiles again: its settings are read
        // through Openness and put back after the import
        var id = Guid.NewGuid().ToString("N").Substring(0, 6);
        string callee = "J_Callee_" + id, caller = "J_Caller_" + id;
        string calleeAddress = "plc:PLC_1/blocks/" + callee, callerAddress = "plc:PLC_1/blocks/" + caller;
        var dir = Tmp();
        string Write(string name, string text) { var p = Path.Combine(dir, name + ".scl"); File.WriteAllText(p, text); return p; }
        string Fp(string a) => _fx.Session.ListObjects("PLC_1").Single(o => o.Address == a).Fingerprint;
        try
        {
            _fx.Session.Import(calleeAddress, "scl", Write(callee, "FUNCTION \"" + callee + "\" : Void\nVERSION : 0.1\n   VAR_INPUT\n      A : Bool;\n   END_VAR\nBEGIN\n\t;\nEND_FUNCTION\n"), "absent", Guid.NewGuid().ToString());
            _fx.Session.Import(callerAddress, "scl", Write(caller, "FUNCTION_BLOCK \"" + caller + "\"\nVERSION : 0.1\nBEGIN\n\t\"" + callee + "\"(A := TRUE);\nEND_FUNCTION_BLOCK\n"), "absent", Guid.NewGuid().ToString());
            var file = Path.Combine(dir, "caller.xml");
            File.WriteAllText(file, Seed(Xml(callerAddress), "SetENOAutomatically=true;MemoryReserve=180"));
            _fx.Session.Import(callerAddress, "xml", file, Fp(callerAddress), Guid.NewGuid().ToString());
            _fx.Session.Import(calleeAddress, "scl", Write(callee, "FUNCTION \"" + callee + "\" : Void\nVERSION : 0.1\n   VAR_INPUT\n      A : Bool;\n      B : Bool;\n   END_VAR\nBEGIN\n\t;\nEND_FUNCTION\n"), Fp(calleeAddress), Guid.NewGuid().ToString());
            Assert.Equal(false, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == callerAddress).IsConsistent);
            _fx.Session.Import(callerAddress, "scl", Write(caller, "FUNCTION_BLOCK \"" + caller + "\"\nVERSION : 0.1\nBEGIN\n\t\"" + callee + "\"(A := TRUE, B := FALSE);\nEND_FUNCTION_BLOCK\n"), Fp(callerAddress), Guid.NewGuid().ToString());
            var after = Xml(callerAddress);
            Assert.Contains("<SetENOAutomatically>true</SetENOAutomatically>", after);
            Assert.Contains("<MemoryReserve>180</MemoryReserve>", after);
            Assert.Contains("B := FALSE", File.ReadAllText(_fx.Session.Export(callerAddress, "scl", Tmp()).Files[0].Path));
        }
        finally
        {
            foreach (var left in _fx.Session.ListObjects("PLC_1").Where(o => o.Address == callerAddress || o.Address == calleeAddress).ToList())
                _fx.Session.Delete(left.Address, left.Fingerprint, Guid.NewGuid().ToString());
        }
    }

    /// <summary>A new object from a source, seeded through SimaticML (German texts, the settings), in a two-language project; removed afterwards.</summary>
    void Made(string name, string form, string source, string settings, Action<string, string> check)
    {
        var address = "plc:PLC_1/" + (form == "udt" ? "types/" : "blocks/") + name;
        var dir = Tmp();
        var added = AddGerman();
        try
        {
            var file = Path.Combine(dir, name + "." + form);
            File.WriteAllText(file, source);
            _fx.Session.Import(address, form, file, "absent", Guid.NewGuid().ToString());
            _fx.Session.Compile("PLC_1", new[] { address });
            var xml = Path.Combine(dir, "obj.xml");
            File.WriteAllText(xml, Seed(Xml(address), settings));
            _fx.Session.Import(address, "xml", xml, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Fingerprint, Guid.NewGuid().ToString());
            check(address, Xml(address));
        }
        finally
        {
            var left = _fx.Session.ListObjects("PLC_1").FirstOrDefault(o => o.Address == address);
            if (left != null) _fx.Session.Delete(address, left.Fingerprint, Guid.NewGuid().ToString());
            if (added) DropGerman();
        }
    }

    /// <summary>Edits the object's own source export and imports it; returns the warnings and what is still lost.</summary>
    (string[] Warnings, System.Collections.Generic.List<string> Lost, string After) EditSource(string address, string form, string before, Func<string, string> edit)
    {
        var source = _fx.Session.Export(address, form, Tmp());
        var path = source.Files.Single(f => f.Role == "primary").Path;
        var text = File.ReadAllText(path);
        var edited = edit(text);
        Assert.NotEqual(text, edited);
        File.WriteAllText(path, edited);
        var result = _fx.Session.Import(address, form, path, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Fingerprint, Guid.NewGuid().ToString());
        var after = Xml(address);
        Console.WriteLine(address + " warnings: " + string.Join(" | ", result.SourceWarnings ?? new string[0]));
        return (result.SourceWarnings ?? new string[0], SourceKeep.Merge(before, after, "en-US").Restored, after);
    }

    [Theory]
    [InlineData("db", "DATA_BLOCK \"{0}\"\n{{ S7_Optimized_Access := 'FALSE' }}\nVERSION : 0.1\n   VAR\n      Speed : Int;\n      Ready : Bool;\n   END_VAR\nBEGIN\nEND_DATA_BLOCK\n")]
    [InlineData("scl", "FUNCTION_BLOCK \"{0}\"\n{{ S7_Optimized_Access := 'FALSE' }}\nVERSION : 0.1\n   VAR_INPUT\n      Speed : Int;\n   END_VAR\n   VAR\n      Ready : Bool;\n   END_VAR\nBEGIN\n\t#Ready := #Speed > 0;\nEND_FUNCTION_BLOCK\n")]
    public void AStandardAccessBlockGoesThroughASourceEdit(string form, string source)
    {
        // migrated S7-300 projects are full of non-optimized blocks: their memory reserve must not get in the way
        var name = "J_Std" + form + "_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        Made(name, form, string.Format(source, name), "", (address, before) =>
        {
            Console.WriteLine(name + " settings: MemoryReserve=" + (before.Contains("<MemoryReserve>") ? "yes" : "no") + " optimized=" + (before.Contains("<MemoryLayout>Standard</MemoryLayout>") ? "Standard" : "?"));
            Assert.Contains("<MemoryLayout>Standard</MemoryLayout>", before);
            var (warnings, lost, _) = EditSource(address, form, before, t => form == "db" ? t.Replace("Ready : Bool;", "Ready : Bool;\n      Extra : Int;") : t.Replace("#Speed > 0", "#Speed > 1"));
            Assert.Empty(warnings);
            Assert.Empty(lost);
        });
    }

    [Fact] public void ArrayElementCommentsInAnotherLanguage()
    {
        var name = "J_Arr_" + Guid.NewGuid().ToString("N").Substring(0, 6);
        Made(name, "db", "DATA_BLOCK \"" + name + "\"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n   VAR\n      Values : Array[0..1] of Int;\n   END_VAR\nBEGIN\nEND_DATA_BLOCK\n", "", (address, seeded) =>
        {
            // element comments, set through SimaticML as TIA Portal writes them
            var doc = XDocument.Parse(seeded, LoadOptions.PreserveWhitespace);
            var member = doc.Descendants().First(e => e.Name.LocalName == "Member" && (string)e.Attribute("Name") == "Values");
            var ns = member.Name.Namespace;
            foreach (var i in new[] { "0", "1" })
                member.Add(new XElement(ns + "Subelement", new XAttribute("Path", i),
                    new XElement(ns + "Comment", new XElement(ns + "MultiLanguageText", new XAttribute("Lang", "de-DE"), "Element " + i), new XElement(ns + "MultiLanguageText", new XAttribute("Lang", "en-US"), "element " + i))));
            var file = Path.Combine(Tmp(), "obj.xml");
            File.WriteAllText(file, doc.Declaration + "\n" + doc.ToString(SaveOptions.DisableFormatting));
            _fx.Session.Import(address, "xml", file, _fx.Session.ListObjects("PLC_1").Single(o => o.Address == address).Fingerprint, Guid.NewGuid().ToString());
            var before = Xml(address);
            Console.WriteLine("seeded element comments: " + (before.Contains("Element 1") ? "kept by TIA" : "dropped by TIA"));
            Assert.Contains("Element 1", before);
            var (warnings, _, after) = EditSource(address, "db", before, t => t.Replace("Values : Array[0..1] of Int;", "Values : Array[0..1] of Int;\n      Extra : Int;"));
            Console.WriteLine("after source edit: de " + after.Contains("Element 1") + ", en " + after.Contains("element 1"));
            // kept, or named in a warning: never lost without a word
            Assert.True(after.Contains("Element 1") || warnings.Any(w => w.Contains("Values[1]")), "lost silently: " + after);
            Assert.Contains("element 1", after);
        });
    }
}
