// SPDX-License-Identifier: BUSL-1.1
using Rung.Bridge.Core;
using Xunit;

// Seen live on V20: TIA Portal takes a declared block number that another block of the same kind already has
// (SD, SimaticML), and a source naming a block absolutely (FUNCTION FC 10) replaces the block with that number.
public class BlockNumbersTests
{
    [Fact] public void ASourceNumberNoBlockCanHaveIsAnImportError()
    {
        // FUNCTION FC 2147483648 once threw an OverflowException, which came back as INTERNAL
        var e = Assert.Throws<Rung.Bridge.Core.Protocol.RpcException>(() => BlockNumbers.Declared("scl", "FUNCTION FC 2147483648 : Void\nBEGIN\nEND_FUNCTION"));
        Assert.Equal("IMPORT_FAILED", e.Code);
        Assert.Contains("2147483648", e.Message);
        Assert.Contains("Nothing was changed", e.Message);
    }

    [Fact] public void CommentsDoNotHideAnAbsoluteSourceHeader()    {
        Assert.Equal(("FC", 1), BlockNumbers.Declared("scl", "FUNCTION (* note *) FC 1 : Void\nBEGIN\nEND_FUNCTION"));
        Assert.Equal(("DB", 5), BlockNumbers.Declared("db", "(*\nDATA_BLOCK DB 99\n*) DATA_BLOCK DB (* old *) 5\nBEGIN\nEND_DATA_BLOCK"));
        Assert.Equal(("FB", 2), BlockNumbers.Declared("awl", "// (*\nFUNCTION_BLOCK // motor\n FB2\nBEGIN\nEND_FUNCTION_BLOCK"));
        Assert.Null(BlockNumbers.Declared("scl", "(*\nFUNCTION FC 1\n*) FUNCTION \"Meter\" : Void\nBEGIN\nEND_FUNCTION"));
    }

    [Theory]
    [InlineData("s7_blocknumber", "FUNCTION", "FC")]
    [InlineData("S7_BlockNumber", "fUnCtIoN", "FC")]
    [InlineData("s7_BlockNumber", "function_block", "FB")]
    public void SdNumbersAreCaseInsensitive(string attribute, string keyword, string kind)
    {
        var sd = "{ " + attribute + " := \"10\"; }\n" + keyword + " \"Copy\"";
        Assert.Equal((kind, 10), BlockNumbers.Declared("s7dcl", sd));
        Assert.Equal(10, SdCheck.DeclaredNumber(sd));
    }

    [Theory]
    [InlineData(" 10")]
    [InlineData("10\t")]
    [InlineData("+10")]
    [InlineData(" +010 ")]
    public void TiaAlsoTakesPaddedAndExplicitlyPositiveNumbers(string number)
    {
        Assert.Equal(("FC", 10), BlockNumbers.Declared("s7dcl", "{ S7_BlockNumber := \"" + number + "\"; }\nFUNCTION \"Copy\""));
        Assert.Equal(("FC", 10), BlockNumbers.Declared("xml", "<Document><SW.Blocks.FC><AttributeList><Number>" + number + "</Number></AttributeList></SW.Blocks.FC></Document>"));
    }

    [Fact] public void SdDeclaresANumberInItsHeader()
    {
        Assert.Equal(("FB", 30), BlockNumbers.Declared("s7dcl", "{\r\n    S7_Optimized := \"TRUE\";\r\n    S7_BlockNumber := \"30\"\r\n}\r\nFUNCTION_BLOCK \"Fx_LadFb\"\r\n"));
        Assert.Equal(("FC", 10), BlockNumbers.Declared("s7dcl", "{\n    S7_Language := \"LAD\";\n    S7_BlockNumber := \"10\"\n}\nFUNCTION \"P_SdDup\" : Void\n"));
        Assert.Equal(("OB", 200), BlockNumbers.Declared("s7dcl", "{\n    S7_BlockNumber := \"200\"\n}\nORGANIZATION_BLOCK \"P_Cycle\"\n"));
        Assert.Equal(("DB", 1), BlockNumbers.Declared("s7dcl", "{\n    S7_BlockNumber := \"1\"\n}\nDATA_BLOCK \"P_SdDb\"\n"));
        Assert.Null(BlockNumbers.Declared("s7dcl", "{\n    S7_Language := \"LAD\";\n}\nFUNCTION \"Fx_LadInterlock\" : Void\n"));
    }

    [Fact] public void SimaticMlDeclaresANumberInTheBlocksAttributes()
    {
        Assert.Equal(("FC", 10), BlockNumbers.Declared("xml", "<Document><SW.Blocks.FC ID=\"0\"><AttributeList><Name>P_XmlDup</Name><Number>10</Number></AttributeList></SW.Blocks.FC></Document>"));
        Assert.Equal(("DB", 4), BlockNumbers.Declared("xml", "<Document><SW.Blocks.InstanceDB ID=\"0\"><AttributeList><Number>4</Number></AttributeList></SW.Blocks.InstanceDB></Document>"));
        Assert.Equal(("DB", 5), BlockNumbers.Declared("xml", "<Document><SW.Blocks.GlobalDB ID=\"0\"><AttributeList><Number>5</Number></AttributeList></SW.Blocks.GlobalDB></Document>"));
        Assert.Null(BlockNumbers.Declared("xml", "<Document><SW.Blocks.FC ID=\"0\"><AttributeList><Name>P_XmlNoNum</Name></AttributeList></SW.Blocks.FC></Document>"));
        Assert.Null(BlockNumbers.Declared("xml", "<Document><SW.Types.PlcStruct ID=\"0\"><AttributeList><Name>T</Name></AttributeList></SW.Types.PlcStruct></Document>"));
        Assert.Null(BlockNumbers.Declared("xml", "not xml"));
    }

    [Fact] public void ASourceDeclaresANumberOnlyByNamingTheBlockAbsolutely()
    {
        Assert.Equal(("FC", 10), BlockNumbers.Declared("scl", "FUNCTION FC 10 : Void\nBEGIN\nEND_FUNCTION\n"));
        Assert.Equal(("FB", 3), BlockNumbers.Declared("awl", "FUNCTION_BLOCK FB3\nBEGIN\nEND_FUNCTION_BLOCK\n"));
        Assert.Equal(("DB", 1), BlockNumbers.Declared("db", "DATA_BLOCK DB 1\n{ S7_Optimized_Access := 'TRUE' }\nBEGIN\nEND_DATA_BLOCK\n"));
        Assert.Equal(("OB", 1), BlockNumbers.Declared("scl", "organization_block ob 1\nBEGIN\nEND_ORGANIZATION_BLOCK\n"));
        // TIA Portal ignores the attribute in a source (seen live: FC7, automatic)
        Assert.Null(BlockNumbers.Declared("scl", "FUNCTION \"P_SclAttr\" : Void\n{ S7_Optimized_Access := 'TRUE'; S7_BlockNumber := '10' }\nBEGIN\nEND_FUNCTION\n"));
        Assert.Null(BlockNumbers.Declared("db", "DATA_BLOCK \"Fx_Global\"\nBEGIN\nEND_DATA_BLOCK\n"));
        Assert.Null(BlockNumbers.Declared("udt", "TYPE \"T\"\nEND_TYPE\n"));
    }

    [Fact] public void TheRefusalNamesBothBlocksTheNumberAndWhatToChange()
    {
        var sd = BlockNumbers.Taken("s7dcl", "P_SdDup", "FC", 10, "Fx_LadInterlock");
        Assert.Contains("P_SdDup", sd);
        Assert.Contains("FC10", sd);
        Assert.Contains("Fx_LadInterlock", sd);
        Assert.Contains("S7_BlockNumber", sd);
        Assert.EndsWith("Nothing was changed", sd);
        Assert.Contains("<Number>", BlockNumbers.Taken("xml", "P_XmlDup", "FC", 10, "Fx_LadInterlock"));
        var source = BlockNumbers.Taken("scl", "FC10", "FC", 10, "Fx_LadInterlock");
        Assert.Contains("replace", source);
        Assert.Contains("Fx_LadInterlock", source);
        // an update without a number keeps the block's own (seen live on V20: FC10 became FC6 before the fix), so
        // leaving the number out is no way to a free one: the person writes the number they want
        Assert.DoesNotContain("remove", sd);
        Assert.Contains("Write a free FC number in the file instead", sd);
    }

    [Fact] public void SimaticMlCanLeaveTheNumberOut()
    {
        Assert.True(BlockNumbers.LeavesOutNumber("<Document><SW.Blocks.FC ID=\"0\"><AttributeList><Name>Fx_LadInterlock</Name></AttributeList></SW.Blocks.FC></Document>"));
        Assert.False(BlockNumbers.LeavesOutNumber("<Document><SW.Blocks.FC ID=\"0\"><AttributeList><Name>Fx</Name><Number>10</Number></AttributeList></SW.Blocks.FC></Document>"));
        // a number TIA Portal cannot read is not left out: the import refuses it
        Assert.False(BlockNumbers.LeavesOutNumber("<Document><SW.Blocks.GlobalDB ID=\"0\"><AttributeList><Number>x</Number></AttributeList></SW.Blocks.GlobalDB></Document>"));
        Assert.False(BlockNumbers.LeavesOutNumber("<Document><SW.Types.PlcStruct ID=\"0\"><AttributeList><Name>T</Name></AttributeList></SW.Types.PlcStruct></Document>"));
        Assert.False(BlockNumbers.LeavesOutNumber("not xml"));
    }
}
