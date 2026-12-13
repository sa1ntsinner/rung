// SPDX-License-Identifier: BUSL-1.1
using System.Collections.Concurrent;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Rung.Bridge.Core;
using Xunit;

// The scratch compile's folder: TIA Portal retrieves the copy to <folder>\p\<project>, and refuses a path over 143.
public class ScratchPlaceTests
{
    static string Retrieved(string dir, string project) => Path.Combine(dir, "p", project);

    static string Root(int length) => "C:\\" + new string('t', length - 3);

    [Theory]
    [InlineData("RungStartValues")]
    [InlineData("Line1")]
    [InlineData("Anlage_Förderband_Größe")]
    public void TheRetrievedCopyFitsExactlyAtTheLimitAndNotOneCharacterMore(string project)
    {
        var fits = Root(ScratchPlace.Room(project));
        var dir = ScratchPlace.Choose(fits, project, _ => false, out var why);
        Assert.Null(why);
        Assert.Equal(ArchiveName.MaxPath, Retrieved(dir, project).Length);
        Assert.StartsWith(Path.Combine(fits, "rs-"), dir);

        Assert.Null(ScratchPlace.Choose(fits + "x", project, _ => false, out why));
        Assert.Contains("at most 143 characters", why);
        Assert.Contains("144", why);
        Assert.Contains(project, why);
        Assert.Contains("TEMP", why);
    }

    [Fact]
    public void TheFolderReportedIn112NowFits()
    {
        // 144 characters with rung-scratch-<32 hex>\project: the same TEMP leaves room now
        const string temp = "C:\\Users\\smile\\Documents\\Projects\\rung-cx2\\dist\\h112\\tmp\\rung-tests-MgKsWX\\";
        var dir = ScratchPlace.Choose(temp, "RungStartValues", _ => false, out var why);
        Assert.Null(why);
        Assert.True(Retrieved(dir, "RungStartValues").Length <= 143);
    }

    [Fact]
    public void AProjectNameTooLongForAnyTempSaysSo()
    {
        var project = new string('n', 140);
        Assert.Null(ScratchPlace.Choose("C:\\T", project, _ => false, out var why));
        Assert.Contains("shorter name", why);
    }

    [Fact]
    public void AFolderThatExistsIsSkippedAndParallelRunsGetTheirOwn()
    {
        var taken = new ConcurrentDictionary<string, bool>();
        Parallel.For(0, 200, _ => Assert.True(taken.TryAdd(ScratchPlace.Choose("C:\\T", "P", d => taken.ContainsKey(d), out var why), true)));
        Assert.Equal(200, taken.Count);
        Assert.All(taken.Keys, d => Assert.Matches("^" + Regex.Escape(Path.Combine("C:\\T", "rs-")) + "[0-9a-f]{8}$", d));
        var first = true;
        var dir = ScratchPlace.Choose("C:\\T\\", "P", d => { var was = first; first = false; return was; }, out _);
        Assert.Matches("^" + Regex.Escape(Path.Combine("C:\\T", "rs-")) + "[0-9a-f]{8}$", dir);
    }

    [Fact]
    public void ADriveRootTempStaysTheDriveRoot()
    {
        if (Path.DirectorySeparatorChar != '\\') return; // drive letters are Windows paths
        // "C:\" trimmed to "C:" once gave C:rs-..., a folder relative to the working directory
        var dir = ScratchPlace.Choose("C:\\", "RungFixture", _ => false, out var why);
        Assert.Null(why);
        Assert.Matches("^" + Regex.Escape("C:\\rs-") + "[0-9a-f]{8}$", dir);
        Assert.Equal(dir, Path.GetFullPath(dir));
    }

    [Fact]
    public void AOneLetterProjectIsMeasuredByItsArchiveToo()
    {
        // <folder>\copy is longer than <folder>\p\P: the archive's path is what reached 144
        var fits = Root(ScratchPlace.Room("P"));
        var dir = ScratchPlace.Choose(fits, "P", _ => false, out var why);
        Assert.Null(why);
        Assert.Equal(ArchiveName.MaxPath, Path.Combine(dir, "copy").Length);
        Assert.True(Retrieved(dir, "P").Length < ArchiveName.MaxPath);
        Assert.Null(ScratchPlace.Choose(fits + "x", "P", _ => false, out why));
        Assert.Contains("144", why);
    }

    [Fact]
    public void TheRetrievedFolderIsNamedAfterTheProjectFileNotItsFolder()
    {
        // measured on V20: Probe_Folder_Named_Apart\RungFixture.ap20 is retrieved as <target>\RungFixture
        Assert.Equal("RungFixture", ScratchPlace.RetrievedName(Path.Combine("C:\\P", "Probe_Folder_Named_Apart", "RungFixture.ap20")));
        Assert.Equal("Line_3", ScratchPlace.RetrievedName(Path.Combine("C:\\P", "Line_3_Final_V20", "Line_3.ap20")));
    }
}
