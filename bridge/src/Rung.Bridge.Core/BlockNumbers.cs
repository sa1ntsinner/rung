// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Rung.Bridge.Core
{
    /// <summary>
    /// The block number a file declares. TIA Portal takes a declared number that another block of the same kind
    /// already has, without a word (seen live on V20, SD and SimaticML), and a source that names its block absolutely
    /// (FUNCTION FC 10) replaces whatever block has that number, under any name.
    /// </summary>
    public static class BlockNumbers
    {
        // TIA accepts comments between the tokens of an absolute header. A commented-out
        // declaration must not win over the actual one either.
        static readonly Regex SourceComment = new Regex(@"//[^\r\n]*|\(\*[\s\S]*?(?:\*\)|\z)|\(/\*[\s\S]*?(?:\*/\)|\z)");
        static readonly Regex SourceHeader = new Regex(@"^\s*(?:FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK|DATA_BLOCK)\s+(FB|FC|OB|DB)\s*(\d+)\b", RegexOptions.IgnoreCase | RegexOptions.Multiline);

        /// <summary>Kind (FC, FB, OB or DB: every data block shares one range) and number the file declares, or null.</summary>
        public static (string Kind, int Number)? Declared(string form, string text)
        {
            text = text ?? "";
            switch (form)
            {
                case "s7dcl":
                {
                    var number = SdCheck.DeclaredNumber(text);
                    var kind = SdCheck.BlockHeader.Match(text);
                    if (number == null || !kind.Success) return null;
                    var k = kind.Groups[2].Value.ToUpperInvariant();
                    return (k == "FUNCTION" ? "FC" : k == "FUNCTION_BLOCK" ? "FB" : k == "ORGANIZATION_BLOCK" ? "OB" : "DB", number.Value);
                }
                case "xml":
                {
                    try
                    {
                        var block = XDocument.Parse(text).Descendants().FirstOrDefault(e => e.Name.LocalName.StartsWith("SW.Blocks.", StringComparison.Ordinal));
                        var number = block?.Elements().FirstOrDefault(e => e.Name.LocalName == "AttributeList")?.Elements().FirstOrDefault(e => e.Name.LocalName == "Number")?.Value;
                        if (number == null || !int.TryParse(number.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var n) || n < 0) return null;
                        var type = block.Name.LocalName.Substring("SW.Blocks.".Length);
                        return (type.EndsWith("DB", StringComparison.Ordinal) ? "DB" : type, n);
                    }
                    catch (System.Xml.XmlException) { return null; }
                }
                case "scl":
                case "awl":
                case "db":
                {
                    var m = SourceHeader.Match(SourceComment.Replace(text, " "));
                    if (!m.Success) return null;
                    var kind = m.Groups[1].Value.ToUpperInvariant();
                    if (!int.TryParse(m.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var number))
                        throw new Protocol.RpcException(Protocol.ErrorCodes.ImportFailed, "The source names its block " + kind + " " + m.Groups[2].Value + ", and no block can have that number. Give the block a name instead (" + (kind == "FB" ? "FUNCTION_BLOCK" : kind == "OB" ? "ORGANIZATION_BLOCK" : kind == "DB" ? "DATA_BLOCK" : "FUNCTION") + " \"Name\") or a smaller number. Nothing was changed");
                    return (kind, number);
                }
                default: return null;
            }
        }

        /// <summary>The refusal when the declared number is another block's: both blocks, the number, what to change.</summary>
        public static string Taken(string form, string block, string kind, int number, string other)
        {
            var at = kind + number.ToString(CultureInfo.InvariantCulture);
            if (form == "scl" || form == "awl" || form == "db")
                return "The source names its block " + kind + " " + number.ToString(CultureInfo.InvariantCulture) + ", and " + at + " is " + other + " in TIA Portal: TIA Portal would replace " + other + " with this block. Give the block a name instead of a number (" + (kind == "FB" ? "FUNCTION_BLOCK" : kind == "OB" ? "ORGANIZATION_BLOCK" : kind == "DB" ? "DATA_BLOCK" : "FUNCTION") + " \"" + block + "\"). Nothing was changed";
            var where = form == "xml" ? "<Number>" + number.ToString(CultureInfo.InvariantCulture) + "</Number>" : "S7_BlockNumber := \"" + number.ToString(CultureInfo.InvariantCulture) + "\"";
            return block + " declares " + at + " (" + where + "), but " + at + " is " + other + " in TIA Portal. TIA Portal would give both blocks that number, and its next compile moves or refuses one of them. Write a free " + kind + " number in the file instead. Nothing was changed";
        }

        /// <summary>
        /// The block's SimaticML has no Number. TIA Portal gives an existing block imported so the lowest free number
        /// (seen live on V20: FC10 became FC6); the import keeps the number the block has instead.
        /// </summary>
        public static bool LeavesOutNumber(string xml)
        {
            try
            {
                var block = XDocument.Parse(xml ?? "").Descendants().FirstOrDefault(e => e.Name.LocalName.StartsWith("SW.Blocks.", StringComparison.Ordinal));
                var attributes = block?.Elements().FirstOrDefault(e => e.Name.LocalName == "AttributeList");
                return attributes != null && !attributes.Elements().Any(e => e.Name.LocalName == "Number");
            }
            catch (System.Xml.XmlException) { return false; }
        }
    }
}
