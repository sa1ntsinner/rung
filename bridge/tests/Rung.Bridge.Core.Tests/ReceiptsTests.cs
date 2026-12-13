// SPDX-License-Identifier: BUSL-1.1
using System;
using System.IO;
using Rung.Bridge.Core;
using Xunit;

/// <summary>Receipts of committed imports, asked for by a rung that was stopped before it heard the answer.</summary>
[Collection("receipts")]
public class ReceiptsTests
{
    [Fact]
    public void AnImportWithAReceiptLandedOneWithoutDidNot()
    {
        var dir = Path.Combine(Path.GetTempPath(), "rung-receipts-" + Guid.NewGuid().ToString("N"));
        var before = Environment.GetEnvironmentVariable("RUNG_RECEIPTS_DIR");
        Environment.SetEnvironmentVariable("RUNG_RECEIPTS_DIR", dir);
        try
        {
            var landed = Guid.NewGuid().ToString("D");
            var lost = Guid.NewGuid().ToString("D");
            Receipts.Write(landed, "plc:PLC_1/blocks/Fx_A");
            Assert.Equal(new[] { landed }, Receipts.Landed(new[] { lost, landed }));
            // committed and then put back: not landed
            Receipts.Remove(landed);
            Assert.Empty(Receipts.Landed(new[] { landed }));
            Receipts.Remove(lost);
            // not an operation id: never a path
            Receipts.Write("..\\escape", "x");
            Assert.Empty(Receipts.Landed(new[] { "..\\escape", "" }));
            Assert.False(File.Exists(Path.Combine(dir, "..", "escape")));

            // a source import: its keep step's outcome goes with the receipt
            var plain = Guid.NewGuid().ToString("D");
            var pending = Guid.NewGuid().ToString("D");
            var kept = Guid.NewGuid().ToString("D");
            var quiet = Guid.NewGuid().ToString("D");
            Receipts.Write(plain, "plc:PLC_1/tags/T");
            Receipts.Write(pending, "plc:PLC_1/blocks/Fx_B", keeping: true);
            Receipts.Write(kept, "plc:PLC_1/blocks/Fx_C", keeping: true);
            Receipts.Kept(kept, new[] { "In Fx_C, one\nloss", "another" });
            Receipts.Write(quiet, "plc:PLC_1/blocks/Fx_D", keeping: true);
            Receipts.Kept(quiet, new string[0]);
            Assert.Equal(new[] { plain, pending, kept, quiet }, Receipts.Landed(new[] { plain, pending, kept, quiet }));
            var losses = Receipts.Losses(new[] { plain, pending, kept, quiet, lost });
            Assert.Equal(new[] { pending, kept }, losses.Keys);
            Assert.Contains("Fx_B", Assert.Single(losses[pending]));
            Assert.Contains("could not verify", losses[pending][0]);
            Assert.Equal(new[] { "In Fx_C, one loss", "another" }, losses[kept]);
        }
        finally
        {
            Environment.SetEnvironmentVariable("RUNG_RECEIPTS_DIR", before);
            try { Directory.Delete(dir, true); } catch (IOException) { }
        }
    }
}
