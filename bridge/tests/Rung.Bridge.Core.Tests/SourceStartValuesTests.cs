// SPDX-License-Identifier: BUSL-1.1
using System.Collections.Generic;
using System.IO;
using System.Text;
using Rung.Bridge.Core;
using Xunit;

// The texts are what TIA Portal V20 generated for blocks with nested start values (probed live): it writes struct,
// array, UDT and system-FB initialisers (some positionally) and DB values, and leaves out the initialiser of a
// multi-instance of a user FB and per-element values of an array of structs.
public class SourceStartValuesTests
{
    static IReadOnlyDictionary<string, StartValues.Entry> Values(string section, string members)
    {
        using var xml = new MemoryStream(Encoding.UTF8.GetBytes("""
            <Document><SW.Blocks.FB><AttributeList><Interface>
            <Sections xmlns="http://www.siemens.com/automation/Openness/SW/Interface/v5"><Section Name="
            """ + section + "\">" + members + "</Section></Sections></Interface></AttributeList></SW.Blocks.FB></Document>"));
        return StartValues.Read(xml);
    }

    static string Fb(string member, string type, string inner) =>
        $"""<Member Name="{member}" Datatype="{type}"><Sections><Section Name="Input">{inner}</Section></Sections></Member>""";
    static string Leaf(string name, string type, string value) => $"""<Member Name="{name}" Datatype="{type}"><StartValue>{value}</StartValue></Member>""";
    static string Elements(string name, string type, params string[] values)
    {
        var s = new StringBuilder($"""<Member Name="{name}" Datatype="{type}">""");
        for (var i = 0; i < values.Length; i++) s.Append($"""<Subelement Path="{i}"><StartValue>{values[i]}</StartValue></Subelement>""");
        return s.Append("</Member>").ToString();
    }

    const string Mid = """
        FUNCTION_BLOCK "P_Mid"
        { S7_Optimized_Access := 'TRUE' }
        VERSION : 0.1
           VAR
              inner : "P_Inner";
              timers {InstructionName := 'TON_TIME'; LibVersion := '1.0'} : Array[0..1] of TON_TIME;
              locked : "P_Locked";
              s : Struct
                 a : Int := 3;
                 b : Real := 1.5;
              END_STRUCT;
              arr : Array[0..3] of Int := [1, 2, 2(7)];
           END_VAR


        BEGIN
        	    #inner();
        	    #timers[0](IN := FALSE,
        	               PT := T#1s);
        	    #locked();
        END_FUNCTION_BLOCK
        """;

    [Fact] public void TiaLeavesOutTheInitialiserOfAMultiInstance()
    {
        var values = Values("Static", Fb("inner", "&quot;P_Inner&quot;", Leaf("Lag", "Real", "0.5")) + Fb("locked", "&quot;P_Locked&quot;", Leaf("Gain", "Real", "2.5"))
            + """<Member Name="s" Datatype="Struct">""" + Leaf("a", "Int", "3") + Leaf("b", "Real", "1.5") + "</Member>"
            + Elements("arr", "Array[0..3] of Int", "1", "2", "7", "7"));
        Assert.Equal(new[] { "inner", "locked" }, SourceStartValues.NotCarried(values, Mid));
        Assert.Equal(new[] { "inner", "locked" }, SourceStartValues.Omitted(values, Mid));
    }

    [Fact] public void PositionalInitialisersOfSystemFbsAndTypesCarryTheirValues()
    {
        const string text = """
            FUNCTION_BLOCK "P_Ton2"
            { S7_Optimized_Access := 'TRUE' }
            VERSION : 0.1
               VAR
                  t1 {InstructionName := 'TON_TIME'; LibVersion := '1.0'} : TON_TIME := ((), T#750MS, (), (), (), ());
                  cfg : "Fx_Types" := ((), 3, 2.5, ());
                  m2 : Array[0..1, 0..1] of Int := [1, 2, 3, 4];
                  sarr : Array[0..1] of Struct
                     x : Int := 5;
                  END_STRUCT;
               END_VAR


            BEGIN
            	    #t1(IN := FALSE,
            	        PT := T#1s);
            END_FUNCTION_BLOCK
            """;
        var values = Values("Static", Fb("t1", "TON_TIME", Leaf("PT", "Time", "T#750MS"))
            + """<Member Name="cfg" Datatype="&quot;Fx_Types&quot;"><Sections><Section Name="None">""" + Leaf("Mode", "Int", "3") + Leaf("Setpoint", "Real", "2.5") + "</Section></Sections></Member>"
            + Elements("m2", "Array[0..1, 0..1] of Int", "1", "2", "3", "4")
            + """<Member Name="sarr" Datatype="Array[0..1] of Struct"><Subelement Path="0">""" + Leaf("x", "Int", "5")
            + """</Subelement><Subelement Path="1">""" + Leaf("x", "Int", "6") + "</Subelement></Member>");
        // per-element values of an array of structs are not in TIA's text: only the member default (5) is
        Assert.Equal(new[] { "sarr" }, SourceStartValues.NotCarried(values, text));
        Assert.Equal(new[] { "sarr" }, SourceStartValues.NotCarried(values, text.Replace("T#750MS", "t#750ms")));
        // a changed value is an edit, not a loss
        Assert.Equal(new[] { "sarr" }, SourceStartValues.Omitted(values, text.Replace("T#750MS", "T#500ms")));
        Assert.Contains("t1", SourceStartValues.NotCarried(values, text.Replace("T#750MS", "T#500ms")));
    }

    [Fact] public void ReorderedPositionalArrayValuesRequireXmlOnExport()
    {
        var values = Values("Static", Elements("arr", "Array[0..1] of Int", "3", "7"));
        Assert.Equal(new[] { "arr" }, SourceStartValues.NotCarried(values, "VAR arr : Array[0..1] of Int := [7, 3]; END_VAR"));
        Assert.Empty(SourceStartValues.NotCarried(values, "VAR arr : Array[0..1] of Int := [3, 7]; END_VAR"));
    }

    [Fact] public void DataBlockValuesComeFromItsBeginSection()
    {
        const string db = """
            DATA_BLOCK "P_Db"
            { S7_Optimized_Access := 'TRUE' }
            VERSION : 0.1
            NON_RETAIN
               VAR
                  s : Struct
                     a : Int;
                     b : Real;
                  END_STRUCT;
                  arr : Array[0..3] of Int;
                  u : "Fx_Types";
               END_VAR


            BEGIN
               s.a := 9;
               s.b := 1.5;
               arr[0] := 1;
               arr[1] := 5;
               arr[2] := 7;
               arr[3] := 7;
               u.Mode := 4;

            END_DATA_BLOCK
            """;
        var values = Values("Static", """<Member Name="s" Datatype="Struct">""" + Leaf("a", "Int", "9") + Leaf("b", "Real", "1.5") + "</Member>"
            + Elements("arr", "Array[0..3] of Int", "1", "5", "7", "7")
            + """<Member Name="u" Datatype="&quot;Fx_Types&quot;"><Sections><Section Name="None">""" + Leaf("Mode", "Int", "4") + "</Section></Sections></Member>");
        Assert.Empty(SourceStartValues.NotCarried(values, db));
        Assert.Equal(new[] { "u" }, SourceStartValues.Omitted(values, db.Replace("u.Mode := 4;", "")));
        const string idb = "DATA_BLOCK \"P_Idb\"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n\"P_Inner\"\n\nBEGIN\n   Lag := 0.7;\n   T.PT := T#4S;\n\nEND_DATA_BLOCK\n";
        var instance = Values("Input", Leaf("Lag", "Real", "0.7")) ;
        Assert.Empty(SourceStartValues.NotCarried(instance, idb));
    }

    [Fact] public void AnInitialiserWrittenByHandCarriesTheValue()
    {
        var values = Values("Static", Fb("Smooth", "&quot;Fx_Filter&quot;", Leaf("Lag", "Real", "0.5")));
        Assert.Empty(SourceStartValues.Omitted(values, "FUNCTION_BLOCK \"F\"\nVERSION : 0.1\n   VAR\n      Smooth : \"Fx_Filter\" := (Lag := 0.5); // smoothing\n   END_VAR\nBEGIN\n   #Smooth(Input := 1.0);\nEND_FUNCTION_BLOCK\n"));
        Assert.Equal(new[] { "Smooth" }, SourceStartValues.Omitted(values, "FUNCTION_BLOCK \"F\"\nVERSION : 0.1\n   VAR\n      Smooth : \"Fx_Filter\";\n   END_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n"));
        // a text rung cannot read keeps nothing it cannot prove
        Assert.Equal(new[] { "Smooth" }, SourceStartValues.NotCarried(values, "FUNCTION_BLOCK \"F\"\n   VAR\n      Smooth \"Fx_Filter\" := (Lag := 0.5);\n   END_VAR\n"));
    }

    [Fact] public void SpacesInAQuotedConstantNameAreSignificant()
    {
        var values = Values("Static", Fb("cfg", "Struct", """<Member Name="a" Datatype="Int"><StartValue ConstantName="Pump A">7</StartValue></Member>"""));
        const string text = "VAR cfg : Struct a : Int := \"Pump A\"; END_STRUCT; END_VAR";
        Assert.Empty(SourceStartValues.NotCarried(values, text));
        Assert.Equal(new[] { "cfg" }, SourceStartValues.NotCarried(values, text.Replace("Pump A", "PumpA")));
    }

    [Fact] public void UdtStructInitialisersAndConstants()
    {
        const string udt = "TYPE \"T\"\nVERSION : 0.1\n   STRUCT\n      inner : Struct\n         a : Int := LIMIT;\n         s : String[20] := 'a, b';\n      END_STRUCT;\n   END_STRUCT;\n\nEND_TYPE\n";
        var values = Values("None", """<Member Name="inner" Datatype="Struct"><Member Name="a" Datatype="Int"><StartValue ConstantName="LIMIT">7</StartValue></Member>"""
            + Leaf("s", "String[20]", "'a, b'") + "</Member>");
        Assert.Empty(SourceStartValues.NotCarried(values, udt));
        Assert.Equal(new[] { "inner" }, SourceStartValues.NotCarried(values, udt.Replace(":= LIMIT", ":= 7")));
    }

    [Theory]
    [InlineData("VAR cfg : Struct a : Int; b : Int := 7; END_STRUCT; END_VAR")]
    [InlineData("VAR cfg : Config := (b := 7); END_VAR")]
    [InlineData("DATA_BLOCK D VAR cfg : Config; END_VAR BEGIN cfg.b := 7; END_DATA_BLOCK")]
    public void ASiblingCannotSupplyAMissingStartValue(string text)
    {
        var values = Values("Static", Fb("cfg", "Config", Leaf("a", "Int", "7")));
        Assert.Equal(new[] { "cfg" }, SourceStartValues.NotCarried(values, text));
        Assert.Equal(new[] { "cfg" }, SourceStartValues.Omitted(values, text));
    }

    [Fact] public void MovingAnInitialiserToASiblingDropsItFromTheOriginalMember()
    {
        const string before = "VAR cfg : Config := (a := 7); END_VAR";
        Assert.Equal(new[] { "cfg" }, SourceStartValues.Dropped(before, before.Replace("a :=", "b :=")));
    }

    [Fact] public void TypedStringStartValuesKeepTheirCaseAndSpaces()
    {
        var values = Values("Static", Elements("arr", "Array[0..0] of WString", "WSTRING#'A b'"));
        Assert.Equal(new[] { "arr" }, SourceStartValues.NotCarried(values, "VAR arr : Array[0..0] of WString := [WSTRING#'ab']; END_VAR"));
        Assert.Empty(SourceStartValues.NotCarried(values, "VAR arr : Array[0..0] of WString := [wstring#'A b']; END_VAR"));
    }

    [Fact] public void AdjacentLintValuesStayDistinctWhenChoosingTheMirrorFormat()
    {
        var values = Values("Static", Elements("arr", "Array[0..0] of LInt", "9007199254740993"));
        const string text = "VAR arr : Array[0..0] of LInt := [LINT#9007199254740992]; END_VAR";
        Assert.Equal(new[] { "arr" }, SourceStartValues.NotCarried(values, text));
        Assert.Empty(SourceStartValues.NotCarried(values, text.Replace("9007199254740992", "9007199254740993")));
    }

    // TIA Portal exports no block it holds uncompiled: the text it last exported is what the edit is checked against
    [Fact] public void AgainstTheLastExportedTextOnlyValuesTheEditDropsCount()
    {
        const string before = "FUNCTION_BLOCK \"F\"\nVERSION : 0.1\n   VAR\n      s : Struct\n         a : Int := 3;\n         b : Real := 1.5;\n      END_STRUCT;\n      arr : Array[0..1] of Int := [1, 2];\n   END_VAR\nBEGIN\nEND_FUNCTION_BLOCK\n";
        Assert.Empty(SourceStartValues.Dropped(before, before.Replace("BEGIN\n", "BEGIN\n   ;\n")));
        // a changed value is an edit, not a loss
        Assert.Empty(SourceStartValues.Dropped(before, before.Replace(":= 3;", ":= 4;")));
        Assert.Equal(new[] { "s" }, SourceStartValues.Dropped(before, before.Replace(" := 1.5", "")));
        Assert.Equal(new[] { "arr" }, SourceStartValues.Dropped(before, before.Replace(" := [1, 2]", "")));
        // a member the edit removes takes its values with it on purpose
        Assert.Empty(SourceStartValues.Dropped(before, before.Replace("      arr : Array[0..1] of Int := [1, 2];\n", "")));
        // a text rung cannot read proves nothing: every member of the old text with values counts as dropped
        Assert.Equal(new[] { "arr", "s" }, SourceStartValues.Dropped(before, "FUNCTION_BLOCK \"F\"\n   VAR\n      s Struct\n"));
        Assert.Null(SourceStartValues.Dropped("VAR s Struct", before));
    }
}
