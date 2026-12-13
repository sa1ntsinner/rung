// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Rung.Bridge.Core
{
    /// <summary>
    /// A note, per import operation, that TIA Portal committed it, written right after the commit and before the
    /// compile. A rung that was stopped before it heard the answer asks for these on its next pass: only a send with a
    /// receipt can be what TIA Portal holds now; one without never landed (or its receipt was the last thing lost).
    /// Kept per Windows user, outside any project, and swept after 30 days.
    /// </summary>
    public static class Receipts
    {
        public static string Dir =>
            Environment.GetEnvironmentVariable("RUNG_RECEIPTS_DIR") is string d && d.Length > 0
                ? d
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "rung", "receipts");

        static string FileOf(string operationId) =>
            Guid.TryParseExact(operationId, "D", out var g) ? Path.Combine(Dir, g.ToString("D")) : null;

        /// <summary>keeping: a source import whose keep step (SourceImport) follows; until Kept, it reads as unverified.</summary>
        public static void Write(string operationId, string address, bool keeping = false)
        {
            var path = FileOf(operationId);
            if (path == null) return;
            try
            {
                Directory.CreateDirectory(Dir);
                File.WriteAllText(path, address + (keeping ? "\n" + Pending : ""));
                Sweep();
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        const string Pending = "keep: pending", Done = "keep: done";

        /// <summary>The keep step of a source import finished: what it lost (SOURCE_LOSS warnings, none when nothing).</summary>
        public static void Kept(string operationId, IEnumerable<string> warnings)
        {
            var path = FileOf(operationId);
            if (path == null) return;
            try
            {
                var address = File.ReadAllLines(path).FirstOrDefault() ?? "";
                File.WriteAllLines(path, new[] { address, Done }.Concat((warnings ?? Enumerable.Empty<string>()).Select(w => w.Replace("\r", " ").Replace("\n", " "))));
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        /// <summary>
        /// For the committed source imports among these, what each lost, as its keep step said; for one stopped before
        /// that step finished, that it could not be verified. Imports that lost nothing, or had no keep step, are left out.
        /// </summary>
        public static Dictionary<string, string[]> Losses(IEnumerable<string> operationIds)
        {
            var losses = new Dictionary<string, string[]>(StringComparer.Ordinal);
            foreach (var id in Landed(operationIds))
            {
                string[] lines;
                try { lines = File.ReadAllLines(FileOf(id)); }
                catch (IOException) { continue; }
                catch (UnauthorizedAccessException) { continue; }
                if (lines.Length < 2) continue;
                if (lines[1] == Pending)
                {
                    string name;
                    try { name = AddressFormat.Parse(lines[0]).Name; } catch (Exception e) when (!(e is OutOfMemoryException)) { name = lines[0]; }
                    losses[id] = new[] { "In " + name + ", rung could not verify the settings and texts its source text cannot hold: the import landed, but rung stopped before it checked them; check them in TIA Portal." };
                }
                else if (lines[1] == Done && lines.Length > 2) losses[id] = lines.Skip(2).ToArray();
            }
            return losses;
        }

        /// <summary>An import that was committed and then undone (a table put back): it did not land.</summary>
        public static void Remove(string operationId)
        {
            var path = FileOf(operationId);
            if (path == null) return;
            try { File.Delete(path); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        /// <summary>The operations of these that TIA Portal committed.</summary>
        public static string[] Landed(IEnumerable<string> operationIds) =>
            (operationIds ?? Enumerable.Empty<string>()).Where(id => FileOf(id) is string p && File.Exists(p)).ToArray();

        static void Sweep()
        {
            var old = DateTime.UtcNow.AddDays(-30);
            foreach (var f in Directory.EnumerateFiles(Dir))
                try { if (File.GetLastWriteTimeUtc(f) < old) File.Delete(f); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
        }
    }
}
