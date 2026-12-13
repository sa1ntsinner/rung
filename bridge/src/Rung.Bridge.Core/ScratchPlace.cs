// SPDX-License-Identifier: BUSL-1.1
using System;
using System.IO;

namespace Rung.Bridge.Core
{
    /// <summary>
    /// The folder a scratch compile works in: TEMP\rs-1a2b3c4d, with the archive in it and the copy retrieved to
    /// TEMP\rs-1a2b3c4d\p\ProjectName. TIA Portal refuses to retrieve into a project folder longer than
    /// <see cref="ArchiveName.MaxPath"/> characters (seen live on V20: 144 of 143 failed), so the names are short and
    /// checked before anything is archived.
    /// </summary>
    public static class ScratchPlace
    {
        /// <summary>
        /// The name of the retrieved copy's folder: the project's name, which is its file's (measured on V20: a project
        /// file RungFixture.ap20 in a folder Probe_Folder_Named_Apart came back as p\RungFixture\RungFixture.ap20).
        /// </summary>
        public static string RetrievedName(string projectFile) => Path.GetFileNameWithoutExtension(projectFile);

        /// <summary>
        /// The longest folder TEMP may be for a project of this name; below 0 when no TEMP is short enough. Both paths
        /// TIA Portal is given count: the retrieved copy (TEMP\rs-1a2b3c4d\p\Name) and the archive (TEMP\rs-1a2b3c4d\copy).
        /// </summary>
        public static int Room(string projectName) =>
            ArchiveName.MaxPath - Math.Max("\\rs-12345678\\p\\".Length + projectName.Length, "\\rs-12345678\\copy".Length);

        /// <summary>The folder to create under tempRoot, or null with why when the retrieved copy would not fit.</summary>
        public static string Choose(string tempRoot, string projectName, Func<string, bool> exists, out string why)
        {
            var root = tempRoot.TrimEnd('\\', '/');
            // a drive root stays one: "C:" alone is the working directory on drive C (.NET Framework combines it so)
            var parent = root.Length == 0 || root.EndsWith(":", StringComparison.Ordinal) ? root + Path.DirectorySeparatorChar : root;
            var room = Room(projectName);
            if (root.Length > room)
            {
                why = "TIA Portal takes project paths of at most " + ArchiveName.MaxPath + " characters, and the scratch copy of " + projectName +
                      " needs " + (ArchiveName.MaxPath - room + root.Length) + " in " + root + ": set TEMP on the bridge host to a folder of at most " +
                      Math.Max(room, 0) + " characters" + (room < 3 ? ", or give the project a shorter name" : "") + ". Nothing was compiled";
                return null;
            }
            why = null;
            // eight hex digits from a fresh GUID each time; a folder that exists already is skipped
            for (var i = 0; i < 16; i++)
            {
                var dir = Path.Combine(parent, "rs-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                if (!exists(dir)) return dir;
            }
            throw new IOException("No free scratch folder under " + root);
        }
    }
}
