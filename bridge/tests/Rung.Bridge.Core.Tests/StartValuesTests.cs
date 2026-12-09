// SPDX-License-Identifier: BUSL-1.1
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Protocol;
using Xunit;

public class StartValuesTests
{
    static System.Collections.Generic.IReadOnlyDictionary<string, StartValues.Entry> Values(string members)
    {
        using var xml = new MemoryStream(Encoding.UTF8.GetBytes("""
            <Document><SW.Blocks.FB><AttributeList><Interface>
            <Sections xmlns="http://www.siemens.com/automation/Openness/SW/Interface/v5"><Section Name="Static">
            """ + members + "</Section></Sections></Interface></AttributeList></SW.Blocks.FB></Document>"));
        return StartValues.Read(xml);
    }

    [Fact] public void DetectsTheLostOverridesOfANestedInstruction()
    {
        var saved = Values("""
            <Member Name="Lag" Datatype="Real"><StartValue>25.0</StartValue></Member>
            <Member Name="Filter" Datatype="Filter_PT1" Version="1.0"><Sections><Section Name="Input">
                <Member Name="Lag" Datatype="Real"><StartValue>0.5</StartValue></Member>
                <Member Name="ErrorMode" Datatype="Int"><StartValue>2</StartValue></Member>
                <Member Name="DT1" Datatype="Struct">
                    <Member Name="Td" Datatype="Time"><StartValue>T#2s</StartValue></Member>
                </Member>
            </Section></Sections></Member>
            <Member Name="Times" Datatype="Array[0..1] of Time"><Subelement Path="1"><StartValue>T#1s</StartValue></Subelement></Member>
            """);
        var generated = Values("""
            <Member Name="Lag" Datatype="Real"><StartValue>10.0</StartValue></Member>
            <Member Name="Filter" Datatype="Filter_PT1" Version="1.0"><Sections><Section Name="Input">
                <Member Name="Lag" Datatype="Real"><StartValue>25.0</StartValue></Member>
            </Section></Sections></Member>
            <Member Name="Times" Datatype="Array[0..1] of Time"><Subelement Path="1"><StartValue>T#1s</StartValue></Subelement></Member>
            """);
        var changes = StartValues.Diff("plc:PLC_1/blocks/Fx_Motor", saved, generated, nestedOnly: true).ToArray();
        Assert.Equal(new[] { "Filter.DT1.Td", "Filter.ErrorMode", "Filter.Lag" }, changes.Select(c => c.Member));
        Assert.All(changes.Take(2), c => Assert.Null(c.After));
        Assert.Equal("0.5", changes[2].Before);
        Assert.Equal("25.0", changes[2].After);
        Assert.Contains(StartValues.Diff("plc:PLC_1/blocks/Fx_Motor", saved, generated), c => c.Member == "Lag");
        Assert.Empty(StartValues.Diff("plc:PLC_1/blocks/Fx_Motor", saved, saved));
    }

    [Fact] public void ScratchComparesLiteralValuesBehindConstantsAndArrayElements()
    {
        var a = Values("""<Member Name="Counts" Datatype="Array[0..1] of Int"><Subelement Path="1"><StartValue ConstantName="Initial">1</StartValue></Subelement></Member>""");
        var b = Values("""<Member Name="Counts" Datatype="Array[0..1] of Int"><Subelement Path="1"><StartValue ConstantName="Initial">2</StartValue></Subelement></Member>""");
        var change = Assert.Single(StartValues.Diff("plc:PLC_1/blocks/Fx_Motor", a, b));
        Assert.Equal("Counts[1]", change.Member);
        Assert.Equal("Initial (1)", change.Before);
        Assert.Equal("Initial (2)", change.After);
    }

    [Fact] public void ScratchStagesAnEditedSourceAndReturnsTheChanges()
    {
        var fake = new FakeTiaSession();
        var dispatcher = new RpcDispatcher(() => fake, new BridgeInfo("V20", "test"));
        using var response = JsonDocument.Parse(dispatcher.Handle("""
            {"id":1,"method":"plc.compileScratch","params":{"device":"PLC_1","inputs":[
              {"address":"plc:PLC_1/blocks/Fx_Motor","form":"scl","primary":"obj.scl",
               "files":[{"name":"obj.scl","content":"FUNCTION_BLOCK Fx_Motor"}]}
            ]}}
            """));
        Assert.True(response.RootElement.TryGetProperty("result", out var result), response.RootElement.GetRawText());
        var change = Assert.Single(result.GetProperty("startValues").EnumerateArray());
        Assert.Equal("Filter.Lag", change.GetProperty("member").GetString());
        Assert.Equal("0.5", change.GetProperty("before").GetString());
        Assert.Equal("25.0", change.GetProperty("after").GetString());
    }

    [Fact] public void ScratchRejectsPathsBeforeOpeningTheProject()
    {
        var opened = false;
        var dispatcher = new RpcDispatcher(() => { opened = true; return new FakeTiaSession(); }, new BridgeInfo("V20", "test"));
        using var response = JsonDocument.Parse(dispatcher.Handle("""
            {"id":1,"method":"plc.compileScratch","params":{"device":"PLC_1","inputs":[
              {"address":"plc:PLC_1/blocks/Fx_Motor","form":"scl","primary":"../Fx_Motor.scl",
               "files":[{"name":"../Fx_Motor.scl","content":"FUNCTION_BLOCK Fx_Motor"}]}
            ]}}
            """));
        Assert.Equal("BAD_REQUEST", response.RootElement.GetProperty("error").GetProperty("code").GetString());
        Assert.False(opened);
    }
}
