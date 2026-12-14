// SPDX-License-Identifier: BUSL-1.1
using System;
using System.IO;
using System.Linq;
using Rung.Bridge.Core;
using Xunit;

// The keep-*.xml pairs are live V20 exports of the fixture's blocks: "before" seeded through SimaticML with every
// setting a source import accepted, de-DE and en-US texts everywhere and bilingual member comments (editing language
// en-US); "after" is the same object generated again from TIA Portal's own source export of it and compiled.
public class SourceKeepTests
{
    static string Read(string name) => File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Fixtures", "keep-" + name + ".xml"));

    [Theory]
    [InlineData("Fx_Valve", "automatic ENO was on and is now off|IEC check was on and is now off|user-defined block properties were j122 and are now empty|the comment (de-DE)|the title (de-DE)|the network 1 comment (de-DE)|the network 1 comment (en-US)|the network 1 title (de-DE)|the network 1 title (en-US)|the comment of Enable (de-DE)|the comment of Mode (de-DE)|the comment of Open (de-DE)")]
    [InlineData("Fx_Motor", "automatic ENO was on and is now off|memory reserve was 180 and is now 100|IEC check was on and is now off|retain memory reserve was on and is now off|user-defined block properties were j122 and are now empty|the comment (de-DE)|the title (de-DE)|the network 1 comment (de-DE)|the network 1 comment (en-US)|the network 1 title (de-DE)|the network 1 title (en-US)|the comment of Start (de-DE)|the comment of Stop (de-DE)|the comment of SpeedSetpoint (de-DE)|the comment of Running (de-DE)|the comment of SpeedOut (de-DE)|the comment of Latch (de-DE)")]
    [InlineData("Fx_Global", "memory reserve was 180 and is now 100|retain memory reserve was on and is now off|the comment (de-DE)|the title (de-DE)|the comment of Station (de-DE)|the comment of Count (de-DE)|the comment of Ready (de-DE)")]
    [InlineData("Fx_Stl", "user-defined block properties were j122 and are now empty|the comment (de-DE)|the title (de-DE)|the network 1 comment (de-DE)|the network 1 title (de-DE)|the comment of A (de-DE)|the comment of B (de-DE)|the comment of Q (de-DE)")]
    [InlineData("Fx_Types", "the comment (de-DE)|the title (de-DE)|the comment of Enabled (de-DE)|the comment of Mode (de-DE)|the comment of Setpoint (de-DE)|the comment of Label (de-DE)")]
    public void PutsBackWhatTheSourceImportLost(string name, string expected)
    {
        var before = Read(name + ".before");
        var after = Read(name + ".after");
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Equal(expected.Split('|'), merged.Restored);
        Assert.Empty(merged.Unplaced);
        // the merged document holds everything: merging again finds nothing
        var again = SourceKeep.Merge(before, merged.Xml, "en-US");
        Assert.Empty(again.Restored);
        Assert.Null(again.Xml);
        // and the import's own result stays: the code is the one of the after export
        Assert.Equal(Code(after), Code(merged.Xml));
    }

    static string Code(string xml)
    {
        var start = xml.IndexOf("<NetworkSource>", StringComparison.Ordinal);
        return start < 0 ? "" : xml.Substring(start, xml.IndexOf("</NetworkSource>", StringComparison.Ordinal) - start).Replace("\r\n", "\n");
    }

    [Fact] public void AnInstanceDbGetsBackItsMemberCommentsInEveryLanguage()
    {
        var merged = SourceKeep.Merge(Read("J_MotorDB.before"), Read("J_MotorDB.after"), "en-US");
        Assert.Contains("the comment of Latch (en-US)", merged.Restored);
        Assert.Contains("the comment of Latch (de-DE)", merged.Restored);
        Assert.Contains("the title (de-DE)", merged.Restored);
        Assert.Empty(SourceKeep.Merge(Read("J_MotorDB.before"), merged.Xml, "en-US").Restored);
    }

    [Fact] public void WhatAtRiskNamesIsWhatTheImportLost()
    {
        foreach (var name in new[] { "Fx_Valve", "Fx_Motor", "Fx_Global", "Fx_Stl", "Fx_Types" })
            Assert.Equal(SourceKeep.Merge(Read(name + ".before"), Read(name + ".after"), "en-US").Restored, SourceKeep.AtRisk(Read(name + ".before"), "en-US"));
        // the after exports hold nothing a source cannot carry
        foreach (var name in new[] { "Fx_Valve", "Fx_Motor", "Fx_Global", "Fx_Stl", "Fx_Types" })
            Assert.Empty(SourceKeep.AtRisk(Read(name + ".after"), "en-US"));
    }

    [Fact] public void TheEditingLanguageIsWhatTheSourceCarries()
    {
        // with de-DE as the editing language the German texts are the source's, and the English ones are at risk
        var risk = SourceKeep.AtRisk(Read("Fx_Types.before"), "de-DE");
        Assert.DoesNotContain("the title (de-DE)", risk);
        Assert.Contains("the comment of Setpoint (en-US)", risk);
        Assert.Contains("the title (en-US)", risk);
    }

    [Fact] public void AnEditInTheEditingLanguageStays()
    {
        var after = Read("Fx_Valve.after").Replace("<Text>Service Title</Text>", "<Text>Valve, edited</Text>").Replace(">en Enable<", ">enable, edited<");
        var merged = SourceKeep.Merge(Read("Fx_Valve.before"), after, "en-US");
        Assert.Contains("<Text>Valve, edited</Text>", merged.Xml);
        Assert.Contains(">enable, edited<", merged.Xml);
        Assert.Contains("<Text>Wartung Title</Text>", merged.Xml);
    }

    [Fact] public void AMemberThePersonRemovedStaysRemoved()
    {
        var after = Read("Fx_Types.after");
        var start = after.IndexOf("<Member Name=\"Label\"", StringComparison.Ordinal);
        var end = after.IndexOf("/>", start, StringComparison.Ordinal) + 2;
        if (after.Substring(start, end - start).Contains(">")) end = after.IndexOf("</Member>", start, StringComparison.Ordinal) + "</Member>".Length;
        var merged = SourceKeep.Merge(Read("Fx_Types.before"), after.Remove(start, end - start), "en-US");
        Assert.DoesNotContain(merged.Restored, r => r.Contains("Label"));
        Assert.Empty(merged.Unplaced);
        Assert.DoesNotContain("Member Name=\"Label\"", merged.Xml);
    }

    // ---- STL networks: matched by their code or their editing-language title, never by position

    const string UnitStart = "<SW.Blocks.CompileUnit", UnitEnd = "</SW.Blocks.CompileUnit>";

    static (string Head, string Unit, string Tail) Split(string xml)
    {
        var start = xml.IndexOf(UnitStart, StringComparison.Ordinal);
        var end = xml.IndexOf(UnitEnd, StringComparison.Ordinal) + UnitEnd.Length;
        return (xml.Substring(0, start), xml.Substring(start, end - start), xml.Substring(end));
    }

    /// <summary>The one network of Fx_Stl made another: other code (a different operand), other texts.</summary>
    static string Other(string unit, string tag) =>
        unit.Replace("ID=\"", "ID=\"9" + tag.Length).Replace("Service", "Service " + tag).Replace("Wartung", "Wartung " + tag)
            .Replace("<Component Name=\"B\" />", "<Component Name=\"B" + tag + "\" />");

    static (string Before, string After) TwoNetworks(Func<string, string, string> afterOrder)
    {
        var (bh, bu, bt) = Split(Read("Fx_Stl.before"));
        var (ah, au, at) = Split(Read("Fx_Stl.after"));
        return (bh + bu + Other(bu, "Two") + bt, ah + afterOrder(au, Other(au, "Two")) + at);
    }

    static string[] UnitsOf(string xml)
    {
        var list = new System.Collections.Generic.List<string>();
        for (var at = xml.IndexOf(UnitStart, StringComparison.Ordinal); at >= 0; at = xml.IndexOf(UnitStart, at + 1, StringComparison.Ordinal))
            list.Add(xml.Substring(at, xml.IndexOf(UnitEnd, at, StringComparison.Ordinal) - at));
        return list.ToArray();
    }

    [Fact] public void AnStlNetworkAddedInFrontKeepsTheTranslationsOnTheNetworkTheyBelongTo()
    {
        var (bh, bu, bt) = Split(Read("Fx_Stl.before"));
        var (ah, au, at) = Split(Read("Fx_Stl.after"));
        Assert.Contains("<Component Name=\"B\" />", au); // the operand Other changes
        var merged = SourceKeep.Merge(bh + bu + bt, ah + Other(au, "New") + au + at, "en-US");
        Assert.Empty(merged.Unplaced);
        Assert.Contains("the network 1 title (de-DE)", merged.Restored);
        // the German title is on the old network (now the second), not on the new one
        var units = UnitsOf(merged.Xml);
        Assert.DoesNotContain("<Text>Wartung", units[0]);
        Assert.Contains("<Text>Wartung Title</Text>", units[1]);
    }

    [Fact] public void ReorderedStlNetworksGetTheirOwnTranslationsBack()
    {
        var (before, after) = TwoNetworks((one, two) => two + one);
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Unplaced);
        var units = UnitsOf(merged.Xml);
        Assert.Contains("<Text>Wartung Two Title</Text>", units[0]);
        Assert.Contains("<Text>Wartung Title</Text>", units[1]);
    }

    [Fact] public void ARemovedStlNetworkLeavesTheOthersTheirTranslations()
    {
        var (before, after) = TwoNetworks((one, two) => two);
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Contains("the network 2 title (de-DE)", merged.Restored);
        Assert.DoesNotContain(merged.Unplaced, u => u.StartsWith("the network 2", StringComparison.Ordinal));
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced); // its network is gone: reported, nowhere put
        var units = UnitsOf(merged.Xml);
        Assert.Single(units);
        Assert.Contains("<Text>Wartung Two Title</Text>", units[0]);
    }

    [Fact] public void AnStlNetworkRungCannotTellIsReportedNotGuessed()
    {
        // both networks edited, their titles changed, and reordered: nothing certain is left
        var (before, after) = TwoNetworks((one, two) =>
            two.Replace("Service Two", "Changed B").Replace("BTwo\"", "BTwoX\"") +
            one.Replace("Service", "Changed A").Replace("<Component Name=\"B\" />", "<Component Name=\"BY\" />"));
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.Contains("the network 2 title (de-DE)", merged.Unplaced);
        Assert.All(UnitsOf(merged.Xml ?? after), u => Assert.DoesNotContain("<Text>Wartung", u));
    }

    // ---- members

    static string Db(int members, bool comments, string extra = "") =>
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<Document><SW.Blocks.InstanceDB ID=\"0\"><AttributeList><Interface><Sections xmlns=\"http://www.siemens.com/automation/Openness/SW/Interface/v5\"><Section Name=\"Static\">" +
        string.Concat(Enumerable.Range(0, members).Select(i => "<Member Name=\"m" + i + "\" Datatype=\"Int\">" +
            (comments ? "<Comment><MultiLanguageText Lang=\"de-DE\">de " + i + "</MultiLanguageText><MultiLanguageText Lang=\"en-US\">en " + i + "</MultiLanguageText></Comment>" : "") + "</Member>")) +
        extra + "</Section></Sections></Interface></AttributeList></SW.Blocks.InstanceDB></Document>";

    [Fact] public void ALargeInstanceDbIsMergedQuickly()
    {
        // 10,000 members in two languages took 32 s when every comment searched the whole interface
        var before = Db(10000, true);
        var after = Db(10000, false);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var merged = SourceKeep.Merge(before, after, "en-US");
        var again = SourceKeep.Merge(before, merged.Xml, "en-US");
        watch.Stop();
        Assert.Equal(20000, merged.Restored.Count);
        Assert.Empty(again.Restored);
        Assert.True(watch.ElapsedMilliseconds < 1000, "took " + watch.ElapsedMilliseconds + " ms");
    }

    const string Nested =
        "<Member Name=\"Inst\" Datatype=\"&quot;Fx_Motor&quot;\"><Sections><Section Name=\"Input\">" +
        "<Member Name=\"Start\" Datatype=\"Bool\">{0}</Member></Section></Sections></Member>" +
        "<Member Name=\"Start\" Datatype=\"Bool\">{1}</Member>";

    static string Comment(string de) => "<Comment><MultiLanguageText Lang=\"de-DE\">" + de + "</MultiLanguageText></Comment>";

    [Fact] public void AMultiInstanceMemberIsKeptApartFromAMemberOfTheSameName()
    {
        // a nested Section once made Inst's Start "Input/Start", the same path as another member's
        var before = Db(0, false, string.Format(Nested, Comment("innen"), Comment("aussen")));
        var after = Db(0, false, string.Format(Nested, "", ""));
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Unplaced);
        Assert.Contains("the comment of Inst.Start (de-DE)", merged.Restored);
        Assert.Contains("the comment of Start (de-DE)", merged.Restored);
        var inner = merged.Xml.IndexOf("innen", StringComparison.Ordinal);
        Assert.True(inner > 0 && inner < merged.Xml.IndexOf("</Sections></Member>", StringComparison.Ordinal));
        Assert.True(merged.Xml.IndexOf("aussen", StringComparison.Ordinal) > merged.Xml.IndexOf("</Sections></Member>", StringComparison.Ordinal));
    }

    const string InOut = "<Member Name=\"Inst\" Datatype=\"T\"><Sections><Section Name=\"Input\"><Member Name=\"x\" Datatype=\"Bool\">{0}</Member></Section>" +
                         "<Section Name=\"Output\"><Member Name=\"x\" Datatype=\"Bool\">{1}</Member></Section></Sections></Member>";

    [Fact] public void MembersOfOneNameInTwoSectionsOfAMultiInstanceKeepTheirOwnComments()
    {
        // the section is part of a member's identity: Inst's input x and output x are two members
        var before = Db(0, false, string.Format(InOut, Comment("ein"), Comment("aus")));
        var after = Db(0, false, string.Format(InOut, "", ""));
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Unplaced);
        Assert.Equal(2, merged.Restored.Count);
        Assert.True(merged.Xml.IndexOf("ein", StringComparison.Ordinal) < merged.Xml.IndexOf("Name=\"Output\"", StringComparison.Ordinal));
        Assert.True(merged.Xml.IndexOf("aus", StringComparison.Ordinal) > merged.Xml.IndexOf("Name=\"Output\"", StringComparison.Ordinal));
    }

    [Fact] public void AMemberMovedToAnotherSectionOfAMultiInstanceIsNotTheSameMember()
    {
        var before = Db(0, false, string.Format(InOut, Comment("ein"), "")).Replace("<Section Name=\"Output\"><Member Name=\"x\" Datatype=\"Bool\"></Member></Section>", "");
        var after = Db(0, false, string.Format(InOut, "", "")).Replace("<Section Name=\"Input\"><Member Name=\"x\" Datatype=\"Bool\"></Member></Section>", "");
        Assert.Contains("ein", before);
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Restored);
        Assert.Null(merged.Xml);
    }

    [Fact] public void ANameWithADotIsNotANestedMember()
    {
        const string leaf = "<Member Name=\"x\" Datatype=\"Int\"><Comment><MultiLanguageText Lang=\"de-DE\">Drehzahl</MultiLanguageText></Comment></Member>";
        var before = Db(0, false, leaf.Replace("Name=\"x\"", "Name=\"Drive.x\"")).Replace("InstanceDB", "GlobalDB");
        var after = Db(0, false, "<Member Name=\"Drive\" Datatype=\"Struct\"><Member Name=\"x\" Datatype=\"Int\" /></Member>").Replace("InstanceDB", "GlobalDB");
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Restored);
        Assert.DoesNotContain("Drehzahl", merged.Xml ?? after);
    }

    [Fact] public void AMemberWhoseParentChangedItsTypeIsNotTheSameMember()
    {
        const string leaf = "<Member Name=\"x\" Datatype=\"Int\"><Comment><MultiLanguageText Lang=\"de-DE\">Drehzahl</MultiLanguageText></Comment></Member>";
        var before = Db(0, false, "<Member Name=\"Drive\" Datatype=\"Old\">" + leaf + "</Member>").Replace("InstanceDB", "GlobalDB");
        var after = Db(0, false, "<Member Name=\"Drive\" Datatype=\"New\"><Member Name=\"x\" Datatype=\"Int\" /></Member>").Replace("InstanceDB", "GlobalDB");
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Restored);
        Assert.Equal(new[] { "the comment of Drive.x (de-DE)" }, merged.Unplaced);
        Assert.DoesNotContain("Drehzahl", merged.Xml ?? after);
    }

    [Fact] public void AMemberThatChangedItsTypeKeepsWhatTheImportGaveIt()
    {
        var after = Read("Fx_Types.after").Replace("Name=\"Mode\" Datatype=\"Int\"", "Name=\"Mode\" Datatype=\"Bool\"").Replace("en Mode", "Override");
        var merged = SourceKeep.Merge(Read("Fx_Types.before"), after, "en-US");
        Assert.DoesNotContain("de Mode", merged.Xml);
        Assert.Contains("Override", merged.Xml);
        Assert.Contains("the comment of Mode (de-DE)", merged.Unplaced);
        // the other members are still the same members
        Assert.Contains("the comment of Setpoint (de-DE)", merged.Restored);
    }

    [Fact] public void AMemberOfAnotherUdtIsNotTheSameMember()
    {
        var after = Read("Fx_Global.after").Replace("Fx_Types", "OtherUDT");
        var merged = SourceKeep.Merge(Read("Fx_Global.before"), after, "en-US");
        Assert.DoesNotContain("de Station", merged.Xml);
        Assert.Contains("the comment of Station (de-DE)", merged.Unplaced);
    }

    [Fact] public void AnInstanceDbOfAnotherFbGetsNoOldComments()
    {
        var after = Read("J_MotorDB.after").Replace("Fx_Motor", "DifferentFB");
        var merged = SourceKeep.Merge(Read("J_MotorDB.before"), after, "en-US");
        Assert.DoesNotContain(merged.Restored, r => r.StartsWith("the comment of", StringComparison.Ordinal));
        Assert.DoesNotContain("de Start", merged.Xml ?? after);
        Assert.DoesNotContain("en Start", merged.Xml ?? after);
        Assert.Contains("the comment of Start (de-DE)", merged.Unplaced);
    }

    [Fact] public void AnInstanceDbMadeAGlobalDbKeepsTheCommentThePersonWrote()
    {
        var global = Db(0, false, "<Member Name=\"Latch\" Datatype=\"Bool\"><Comment><MultiLanguageText Lang=\"en-US\">new comment</MultiLanguageText></Comment></Member>").Replace("InstanceDB", "GlobalDB");
        var merged = SourceKeep.Merge(Read("J_MotorDB.before"), global, "en-US");
        Assert.Contains(">new comment<", merged.Xml ?? global);
        Assert.DoesNotContain("en Latch", merged.Xml ?? global);
    }

    [Fact] public void EveryCommentOnAPathTwoMembersShareIsReportedOnce()
    {
        // not something TIA Portal exports; never placed, and never hidden either
        const string twice = "<Member Name=\"x\" Datatype=\"Bool\">{0}</Member><Member Name=\"x\" Datatype=\"Bool\">{1}</Member>";
        var before = Db(0, false, string.Format(twice, "", Comment("aus"))).Replace("InstanceDB", "GlobalDB");
        Assert.Single(SourceKeep.AtRisk(before, "en-US"));
        var merged = SourceKeep.Merge(before, Db(0, false, string.Format(twice, "", "")).Replace("InstanceDB", "GlobalDB"), "en-US");
        Assert.Empty(merged.Restored);
        Assert.Equal(new[] { "the comment of x (de-DE), whose name two members share" }, merged.Unplaced);
    }

    [Fact] public void AnEmptyCommentOnAPathTwoMembersShareDoesNotHideTheOtherOne()
    {
        const string twice = "<Member Name=\"x\" Datatype=\"Bool\">{0}</Member><Member Name=\"x\" Datatype=\"Bool\">{1}</Member>";
        var before = Db(0, false, string.Format(twice, Comment(""), Comment("aus"))).Replace("InstanceDB", "GlobalDB");
        Assert.Single(SourceKeep.AtRisk(before, "en-US"));
        var merged = SourceKeep.Merge(before, Db(0, false, string.Format(twice, "", "")).Replace("InstanceDB", "GlobalDB"), "en-US");
        Assert.Equal(new[] { "the comment of x (de-DE), whose name two members share" }, merged.Unplaced);
    }

    // ---- STL networks whose keys disagree (review 126)

    /// <summary>Fx_Stl with a second network, its copy with other texts; one of them gets another operand.</summary>
    static string StlPair(string doc, bool changeFirst)
    {
        var (h, u, t) = Split(doc);
        var v = u.Replace("ID=\"", "ID=\"F").Replace("Service", "Second").Replace("Wartung", "Zweite");
        if (changeFirst) u = u.Replace("Component Name=\"B\"", "Component Name=\"A\""); else v = v.Replace("Component Name=\"B\"", "Component Name=\"A\"");
        return h + u + v + t;
    }

    [Fact] public void ACopiedStlNetworkDoesNotTakeTheTranslationsOfTheChangedOriginal()
    {
        var (h, u, t) = Split(Read("Fx_Stl.after"));
        var changed = u.Replace("Component Name=\"B\"", "Component Name=\"A\"");
        Assert.NotEqual(u, changed);
        var copy = u.Replace("ID=\"", "ID=\"F").Replace("Service", "New");
        var merged = SourceKeep.Merge(Read("Fx_Stl.before"), h + changed + copy + t, "en-US");
        Assert.All(UnitsOf(merged.Xml ?? h + changed + copy + t), x => Assert.DoesNotContain("<Text>Wartung", x));
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.Contains("the network 1 comment (de-DE)", merged.Unplaced);
    }

    [Fact] public void StlNetworksWhoseBodiesSwappedAreReportedNotSwapped()
    {
        var before = StlPair(Read("Fx_Stl.before"), false);
        var after = StlPair(Read("Fx_Stl.after"), true);
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.All(UnitsOf(merged.Xml ?? after), x => { Assert.DoesNotContain("<Text>Wartung", x); Assert.DoesNotContain("<Text>Zweite", x); });
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.Contains("the network 2 title (de-DE)", merged.Unplaced);
    }

    /// <summary>Fx_Stl with a second network that has its own German texts and shares the title or the code.</summary>
    static string StlTwin(string doc, bool sameTitle)
    {
        var (h, u, t) = Split(doc);
        var v = u.Replace("ID=\"", "ID=\"F").Replace("Wartung", "Zweite");
        v = sameTitle ? v.Replace("Component Name=\"B\"", "Component Name=\"A\"") : v.Replace("Service", "Second");
        return h + u + v + t;
    }

    [Theory, InlineData(true), InlineData(false)]
    public void TwoUnchangedStlNetworksSharingATitleOrTheCodeKeepTheirOwnTranslations(bool sameTitle)
    {
        // a key two networks share names neither of them; the other key still does
        var after = StlTwin(Read("Fx_Stl.after"), sameTitle);
        var merged = SourceKeep.Merge(StlTwin(Read("Fx_Stl.before"), sameTitle), after, "en-US");
        Assert.Empty(merged.Unplaced);
        Assert.Contains("the network 1 title (de-DE)", merged.Restored);
        Assert.Contains("the network 2 title (de-DE)", merged.Restored);
        var units = UnitsOf(merged.Xml);
        Assert.Contains("<Text>Wartung Title</Text>", units[0]);
        Assert.DoesNotContain("<Text>Zweite", units[0]);
        Assert.Contains("<Text>Zweite Title</Text>", units[1]);
        Assert.DoesNotContain("<Text>Wartung", units[1]);
    }

    // ---- review 130: the editing-language comment is evidence too, and a text still elsewhere speaks against a pick

    /// <summary>Fx_Stl's network with the two operands, English title and comment, German word and ID prefix given.</summary>
    static string Net(string unit, string id, string ops, string title, string comment, string de = "Wartung") =>
        unit.Replace("ID=\"", "ID=\"" + id)
            .Replace("<Component Name=\"A\" />", "<Component Name=\"#1\" />").Replace("<Component Name=\"B\" />", "<Component Name=\"#2\" />")
            .Replace("#1", ops.Substring(0, 1)).Replace("#2", ops.Substring(1, 1))
            .Replace("Service Title", title).Replace("Service Comment", comment).Replace("Wartung", de);

    static (string Before, string After) Stl(Func<string, string> before, Func<string, string> after)
    {
        var (bh, bu, bt) = Split(Read("Fx_Stl.before"));
        var (ah, au, at) = Split(Read("Fx_Stl.after"));
        return (bh + before(bu) + bt, ah + after(au) + at);
    }

    static string Pair(string u) => Net(u, "", "AB", "Service Title", "Service Comment") + Net(u, "F", "AA", "Service Title", "Second Comment", "Zweite");

    [Fact] public void ACopyOfAnEditedNetworkWithItsOwnTextsDoesNotTakeTheOriginalsTranslations()
    {
        var (before, after) = Stl(Pair, u => Net(u, "", "BB", "Service Title", "Service Comment") + Net(u, "F", "AA", "Service Title", "Second Comment") + Net(u, "E", "AB", "New Title", "New Comment"));
        var merged = SourceKeep.Merge(before, after, "en-US");
        var units = UnitsOf(merged.Xml ?? after);
        Assert.All(units, x => Assert.DoesNotContain("<Text>Wartung", x));
        Assert.Contains("<Text>Zweite Title</Text>", units[1]);
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.Contains("the network 1 comment (de-DE)", merged.Unplaced);
    }

    [Fact] public void SwappedBodiesOfNetworksSharingATitleDoNotSwapTheirComments()
    {
        var (before, after) = Stl(Pair, u => Net(u, "", "AA", "Service Title", "Service Comment") + Net(u, "F", "AB", "Service Title", "Second Comment"));
        var merged = SourceKeep.Merge(before, after, "en-US");
        var units = UnitsOf(merged.Xml ?? after);
        Assert.DoesNotContain("<Text>Zweite", units[0]);
        Assert.DoesNotContain("<Text>Wartung", units[1]);
        Assert.Contains("the network 1 comment (de-DE)", merged.Unplaced);
        Assert.Contains("the network 2 comment (de-DE)", merged.Unplaced);
    }

    [Theory, InlineData(false), InlineData(true)]
    public void AnExactCopyBesideAnEditedNetworkDoesNotTakeItsTranslations(bool copyFirst)
    {
        var (before, after) = Stl(Pair, u =>
        {
            var edited = Net(u, "", "BB", "Service Title", "Service Comment");
            var second = Net(u, "F", "AA", "Service Title", "Second Comment");
            var copy = Net(u, "E", "AB", "Service Title", "Service Comment");
            return copyFirst ? copy + second + edited : edited + second + copy;
        });
        var merged = SourceKeep.Merge(before, after, "en-US");
        var units = UnitsOf(merged.Xml ?? after);
        Assert.All(units, x => Assert.DoesNotContain("<Text>Wartung", x));
        Assert.Contains("<Text>Zweite Comment</Text>", units[1]);
        Assert.Equal(2, merged.Unplaced.Count);
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.Contains("the network 1 comment (de-DE)", merged.Unplaced);
    }

    [Fact] public void ACopyKeepingTheTitleWithAnotherCommentDoesNotTakeTheOldComment()
    {
        var (before, after) = Stl(Pair, u => Net(u, "", "BB", "Service Title", "Service Comment") + Net(u, "F", "AA", "Service Title", "Second Comment") + Net(u, "E", "AB", "Service Title", "Changed Comment"));
        var merged = SourceKeep.Merge(before, after, "en-US");
        var units = UnitsOf(merged.Xml ?? after);
        Assert.All(units, x => Assert.DoesNotContain("<Text>Wartung", x));
        Assert.Contains("<Text>Zweite Comment</Text>", units[1]);
        Assert.Contains("the network 1 comment (de-DE)", merged.Unplaced);
    }

    [Theory, InlineData(false), InlineData(true)]
    public void ANetworkWhoseCodeWasEditedKeepsItsTranslations(bool sharedTitle)
    {
        // the common case: one network's code edited, its texts untouched, the others untouched
        var second = sharedTitle ? "Service Title" : "Second Title";
        string Three(string u, string ops) => Net(u, "", ops, "Service Title", "Service Comment") + Net(u, "F", "AA", second, "Second Comment", "Zweite") + Net(u, "E", "QB", "Third Title", "Third Comment", "Dritte");
        var (before, after) = Stl(u => Three(u, "AB"), u => Three(u, "BB"));
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Empty(merged.Unplaced);
        var units = UnitsOf(merged.Xml);
        Assert.Contains("<Text>Wartung Title</Text>", units[0]);
        Assert.Contains("<Text>Wartung Comment</Text>", units[0]);
        Assert.Contains("<Text>Zweite Comment</Text>", units[1]);
        Assert.Contains("<Text>Dritte Title</Text>", units[2]);
    }

    [Fact] public void AnStlBlocksOnlyNetworkReplacedWholesaleIsNotTheOldNetwork()
    {
        var after = Read("Fx_Stl.after").Replace("Component Name=\"B\"", "Component Name=\"A\"").Replace("Service", "Replacement");
        var merged = SourceKeep.Merge(Read("Fx_Stl.before"), after, "en-US");
        Assert.DoesNotContain(merged.Restored, r => r.StartsWith("the network", StringComparison.Ordinal));
        Assert.Contains("the network 1 title (de-DE)", merged.Unplaced);
        Assert.All(UnitsOf(merged.Xml ?? after), x => Assert.DoesNotContain("<Text>Wartung", x));
    }

    [Fact] public void AnStlBlocksOnlyNetworkWithItsTitleKeptIsTheOldNetwork()
    {
        var after = Read("Fx_Stl.after").Replace("Component Name=\"B\"", "Component Name=\"A\"");
        var merged = SourceKeep.Merge(Read("Fx_Stl.before"), after, "en-US");
        Assert.Contains("the network 1 title (de-DE)", merged.Restored);
        Assert.Empty(merged.Unplaced);
    }

    // ---- the editing language cannot be read (review 126)

    [Fact] public void WithoutTheEditingLanguageNothingLanguageBoundIsWritten()
    {
        // de-DE editing, fr-FR also active; the person changed the German comment of Mode
        var before = Read("Fx_Types.before").Replace("Lang=\"en-US\">en Mode", "Lang=\"fr-FR\">Vitesse</MultiLanguageText><MultiLanguageText Lang=\"en-US\">en Mode");
        var after = Read("Fx_Types.after").Replace("Lang=\"en-US\">en Mode", "Lang=\"de-DE\">Neu");
        var merged = SourceKeep.Merge(before, after, null);
        Assert.Contains(">Neu<", merged.Xml ?? after);
        Assert.DoesNotContain(">de Mode<", merged.Xml ?? after);
        Assert.Contains("the comment of Mode (de-DE)", merged.Unchecked);
        Assert.Contains("the title (de-DE)", merged.Unchecked);
        Assert.Empty(merged.Restored);
        // with the language known, the German edit stays and the others come back
        var known = SourceKeep.Merge(before, after, "de-DE");
        Assert.Contains(">Neu<", known.Xml);
        Assert.Contains(">Vitesse<", known.Xml);
        Assert.Empty(known.Unchecked);
    }

    [Fact] public void WithoutTheEditingLanguageSettingsAndSourceFreeTextsAreStillPutBack()
    {
        var merged = SourceKeep.Merge(Read("Fx_Valve.before"), Read("Fx_Valve.after"), null);
        Assert.Contains("automatic ENO was on and is now off", merged.Restored);
        // an SCL network's texts are in no source, in any language
        Assert.Contains("the network 1 title (de-DE)", merged.Restored);
        Assert.Contains("the network 1 title (en-US)", merged.Restored);
        Assert.Contains("the title (de-DE)", merged.Unchecked);
        Assert.DoesNotContain("the title (de-DE)", merged.Restored);
        // an instance DB's member comments are in no source either
        var db = SourceKeep.Merge(Read("J_MotorDB.before"), Read("J_MotorDB.after"), null);
        Assert.Contains("the comment of Latch (en-US)", db.Restored);
        Assert.Contains("the comment of Latch (de-DE)", db.Restored);
    }

    // ---- checking the reread (review 126)

    [Fact] public void AReadBackWithoutATextItWasGivenIsCaught()
    {
        var before = Read("Fx_Stl.before");
        var merged = SourceKeep.Merge(before, Read("Fx_Stl.after"), "en-US");
        Assert.Empty(SourceKeep.Unverified(before, merged.Xml, "en-US", merged));
        var unit = UnitsOf(merged.Xml)[0];
        Assert.Contains("<Text>Wartung Title</Text>", unit);
        var missing = merged.Xml.Replace(unit, unit.Replace("<Text>Wartung Title</Text>", ""));
        Assert.Equal(new[] { "the network 1 title (de-DE)" }, SourceKeep.Unverified(before, missing, "en-US", merged));
        var blank = merged.Xml.Replace(unit, unit.Replace("<Text>Wartung Title</Text>", "<Text />"));
        Assert.Equal(new[] { "the network 1 title (de-DE)" }, SourceKeep.Unverified(before, blank, "en-US", merged));
        // a member that is not there any more is a miss too, not a removal
        var types = SourceKeep.Merge(Read("Fx_Types.before"), Read("Fx_Types.after"), "en-US");
        var gone = System.Text.RegularExpressions.Regex.Replace(types.Xml, "<Member Name=\"Label\".*?</Member>", "", System.Text.RegularExpressions.RegexOptions.Singleline);
        Assert.Contains("the comment of Label (de-DE)", SourceKeep.Unverified(Read("Fx_Types.before"), gone, "en-US", types));
    }

    // ---- large arrays (review 126)

    [Fact] public void ALargeArrayIsMergedQuickly()
    {
        // 8,000 element comments took 1.8 s when each lookup searched the member's elements
        static string Array(int n, bool comments) => Db(0, false, "<Member Name=\"Values\" Datatype=\"Array[0.." + (n - 1) + "] of Int\">" +
            (comments ? string.Concat(Enumerable.Range(0, n).Select(i => "<Subelement Path=\"" + i + "\"><Comment><MultiLanguageText Lang=\"en-US\">Pump</MultiLanguageText></Comment></Subelement>")) : "") +
            "</Member>").Replace("InstanceDB", "GlobalDB");
        SourceKeep.Merge(Array(10, true), Array(10, false), "en-US");
        var before = Array(8000, true);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var merged = SourceKeep.Merge(before, Array(8000, false), "en-US");
        var again = SourceKeep.Merge(before, merged.Xml, "en-US");
        watch.Stop();
        Assert.Equal(8000, merged.Restored.Count);
        Assert.Empty(again.Restored);
        Assert.True(watch.ElapsedMilliseconds < 200, "took " + watch.ElapsedMilliseconds + " ms");
    }

    [Fact] public void ArrayElementCommentsComeBackInEveryLanguage()
    {
        // seen live on V20: a DB source holds no element comments, and its import dropped them in every language
        const string member = "<Member Name=\"Values\" Datatype=\"Array[0..1] of Int\">{0}</Member>";
        const string elements = "<Subelement Path=\"0\"><StartValue>5</StartValue></Subelement>" +
                                "<Subelement Path=\"1\"><Comment><MultiLanguageText Lang=\"de-DE\">Element 1</MultiLanguageText><MultiLanguageText Lang=\"en-US\">element 1</MultiLanguageText></Comment></Subelement>";
        var before = Db(0, false, string.Format(member, elements)).Replace("InstanceDB", "GlobalDB");
        var after = Db(0, false, string.Format(member, "<Subelement Path=\"0\"><StartValue>5</StartValue></Subelement>")).Replace("InstanceDB", "GlobalDB");
        var merged = SourceKeep.Merge(before, after, "en-US");
        Assert.Equal(new[] { "the comment of Values[1] (de-DE)", "the comment of Values[1] (en-US)" }, merged.Restored);
        Assert.Contains("<Subelement Path=\"1\"><Comment><MultiLanguageText Lang=\"de-DE\">Element 1</MultiLanguageText><MultiLanguageText Lang=\"en-US\">element 1</MultiLanguageText></Comment></Subelement>", merged.Xml);
        Assert.Contains("<Subelement Path=\"0\"><StartValue>5</StartValue></Subelement>", merged.Xml);
        Assert.Empty(SourceKeep.Merge(before, merged.Xml, "en-US").Restored);
        Assert.Equal(merged.Restored, SourceKeep.AtRisk(before, "en-US"));
        // the person changed the bounds: element 1 may be gone, so its comment is reported, not placed
        var other = SourceKeep.Merge(before, after.Replace("Array[0..1]", "Array[0..0]"), "en-US");
        Assert.Empty(other.Restored);
        Assert.Equal(new[] { "the comment of Values[1] (de-DE)", "the comment of Values[1] (en-US)" }, other.Unplaced);
    }

    [Fact] public void SettingsReadThroughOpennessArePutBackToo()
    {
        // a block TIA Portal holds uncompiled has no export: its settings come from its attributes
        const string settings = "<Document><SW.Blocks.FB><AttributeList><SetENOAutomatically>true</SetENOAutomatically><MemoryReserve>180</MemoryReserve><IsIECCheckEnabled>false</IsIECCheckEnabled></AttributeList></SW.Blocks.FB></Document>";
        var after = Read("Fx_Motor.after");
        var merged = SourceKeep.Merge(settings, after, "en-US");
        Assert.Equal(new[] { "automatic ENO was on and is now off", "memory reserve was 180 and is now 100" }, merged.Restored);
        Assert.Contains("<MemoryReserve>180</MemoryReserve>", merged.Xml);
        Assert.Equal(new[] { "automatic ENO was on and is now off", "memory reserve was 180 and is now 100" }, SourceKeep.AtRisk(settings, "en-US"));
    }

    [Fact] public void ASettingTheExportLeavesOutIsAddedInOrder()
    {
        var merged = SourceKeep.Merge(Read("Fx_Valve.before"), Read("Fx_Valve.after"), "en-US");
        var iec = merged.Xml.IndexOf("<IsIECCheckEnabled>true</IsIECCheckEnabled>", StringComparison.Ordinal);
        Assert.True(iec > merged.Xml.IndexOf("</Interface>", StringComparison.Ordinal));
        Assert.True(iec < merged.Xml.IndexOf("<MemoryLayout>", StringComparison.Ordinal));
    }

    [Fact] public void NothingLostNothingWritten()
    {
        var after = Read("Fx_Valve.after");
        var merged = SourceKeep.Merge(after, after, "en-US");
        Assert.Null(merged.Xml);
        Assert.Empty(merged.Restored);
    }
}
