// SPDX-License-Identifier: BUSL-1.1
using Rung.Bridge.Core;
using Xunit;

// Seen live on TIA Portal V20 without updates: a LAD network title is in the SimaticML export, while the SD
// export of the same block has no trace of it (.s7res is "<root />").
public class SdCheckTests
{
    const string LadWithTitle = @"<Document><SW.Blocks.FB ID=""0""><AttributeList>
  <Interface><Sections xmlns=""http://www.siemens.com/automation/Openness/SW/Interface/v5""><Section Name=""Input"">
    <Member Name=""Speed"" Datatype=""Real""><Comment><MultiLanguageText Lang=""en-US"">rpm</MultiLanguageText></Comment></Member>
  </Section></Sections></Interface></AttributeList>
  <ObjectList>
    <MultilingualText ID=""1"" CompositionName=""Comment""><ObjectList><MultilingualTextItem ID=""2"" CompositionName=""Items""><AttributeList><Culture>en-US</Culture><Text /></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>
    <SW.Blocks.CompileUnit ID=""3""><ObjectList>
      <MultilingualText ID=""4"" CompositionName=""Title""><ObjectList><MultilingualTextItem ID=""5"" CompositionName=""Items""><AttributeList><Culture>en-US</Culture><Text>Start/stop latch</Text></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>
    </ObjectList></SW.Blocks.CompileUnit>
  </ObjectList></SW.Blocks.FB></Document>";

    [Fact] public void ANetworkTitleMissingFromSdIsReported()
    {
        var sd = "FUNCTION_BLOCK \"Fx\"\n VAR_INPUT\n  Speed : Real; // rpm\n END_VAR\n NETWORK\n END_NETWORK\n<root />";
        Assert.Equal(new[] { "Start/stop latch" }, SdCheck.MissingTexts(LadWithTitle, sd));
    }

    [Fact] public void NothingIsMissingWhenSdCarriesTheTexts() =>
        Assert.Empty(SdCheck.MissingTexts(LadWithTitle, "Speed : Real; // rpm\n<root><Text>Start/stop latch</Text></root>"));

    [Fact] public void EmptyTextsDoNotCount() =>
        Assert.Empty(SdCheck.MissingTexts("<Document><AttributeList><Text>  </Text></AttributeList></Document>", ""));

    [Fact] public void OnlyProgramCycleObsKeepTheirTypeInSd()
    {
        Assert.False(SdCheck.LosesObType(LadWithTitle));
        Assert.False(SdCheck.LosesObType("<Document><SW.Blocks.OB><AttributeList><SecondaryType>ProgramCycle</SecondaryType></AttributeList></SW.Blocks.OB></Document>"));
        Assert.True(SdCheck.LosesObType("<Document><SW.Blocks.OB><AttributeList><SecondaryType>CyclicInterrupt</SecondaryType></AttributeList></SW.Blocks.OB></Document>"));
    }

    // Seen live on V20: SD declares the number only for a block with a manual number; a block on automatic
    // numbering (TIA's default) has no S7_BlockNumber, and TIA gives it the lowest free number on import.
    const string ManualHeader = "{\r\n    S7_Optimized := \"TRUE\";\r\n    S7_Language := \"LAD\";\r\n    S7_BlockNumber := \"30\"\r\n}\r\nFUNCTION_BLOCK \"Fx_LadFb\"\r\n";
    const string AutoHeader = "{\r\n    S7_Optimized := \"TRUE\";\r\n    S7_Language := \"LAD\";\r\n}\r\nFUNCTION \"Fx_LadInterlock\" : Void\r\n";

    [Fact] public void TheDeclaredBlockNumberIsReadFromTheHeader()
    {
        Assert.Equal(30, SdCheck.DeclaredNumber(ManualHeader));
        Assert.Null(SdCheck.DeclaredNumber(AutoHeader));
        // an attribute of the same name further down (a network or a member) is not the block's
        Assert.Null(SdCheck.DeclaredNumber(AutoHeader + "    {\r\n      S7_BlockNumber := \"7\"\r\n    }\r\n    NETWORK\r\n"));
    }

    [Fact] public void SdLosesTheNumberOnlyWhenItDeclaresAnotherOne()
    {
        const string xml = "<Document><SW.Blocks.FB><AttributeList><Name>Fx_LadFb</Name><Number>30</Number></AttributeList></SW.Blocks.FB></Document>";
        Assert.False(SdCheck.LosesNumber(xml, ManualHeader));
        Assert.True(SdCheck.LosesNumber(xml.Replace(">30<", ">31<"), ManualHeader));
        // no number in SD: the import keeps the one TIA Portal has
        Assert.False(SdCheck.LosesNumber(xml, AutoHeader));
    }
}
