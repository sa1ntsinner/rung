// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Model;
using Rung.Bridge.Core.Protocol;
using Siemens.Engineering;
using Siemens.Engineering.Compiler;
using Siemens.Engineering.SW.Blocks;
using Siemens.Engineering.SW.Types;

namespace Rung.Bridge.V20
{
    /// <summary>
    /// TIA Portal generates a block or type from a source anew and resets what the text cannot hold (SourceKeep:
    /// automatic ENO, memory reserve, texts in other languages, network texts, seen live on V20). What the object
    /// held is read before the import and put back right after it, as SimaticML, in the same operation. A source
    /// import is never refused for this: what cannot be put back stays as TIA Portal's import left it (as in 0.3.7),
    /// and a SOURCE_LOSS warning names the block and what was lost.
    /// </summary>
    public sealed partial class OpennessSession
    {
        static bool IsSourceForm(string form) => form == "scl" || form == "db" || form == "udt" || form == "awl";

        /// <summary>What the object holds before a source import: its SimaticML, or for a block TIA Portal holds
        /// uncompiled (no export) its settings as Openness reads them. Texts says which of the two; Unreadable,
        /// why neither could be read.</summary>
        sealed class Kept
        {
            public string Xml;
            public bool Texts;
            public string Unreadable;
            public string Recovered = null;
            public ObjectEntry Before;
        }

        /// <summary>What the keep step found, and the compile of the object as it left it (null when it did not compile it last).</summary>
        sealed class KeepOutcome
        {
            public readonly List<string> Warnings = new List<string>();
            public List<CompileMessage> Compiled;
        }

        static string KeepDir(string operationId) => Path.Combine(Path.GetTempPath(), "rung-bridge", operationId, "keep");

#if !TIA_V19
        // Only an inconsistent SCL block with this exact identity and revision can use the earlier
        // export. Keep it with the user's receipts (same 30-day sweep), encrypted and bound to the key.
        string RecoveryFile(ObjectRef r, string culture)
        {
            if (culture == null || !(r.Obj is PlcBlock b) || b.IsConsistent || b.ProgrammingLanguage.ToString() != "SCL") return null;
            var address = r.Entry.Address;
            if (!Identify(new[] { address }).TryGetValue(address, out var id) || string.IsNullOrEmpty(id)) return null;
            var key = string.Join("\0", _project.Path.FullName, address, id, b.GetType().Name, b.Number.ToString(CultureInfo.InvariantCulture), Revision(r), culture);
            return Path.Combine(Receipts.Dir, "scl-" + Bundle.Sha256(Encoding.UTF8.GetBytes(key)));
        }

        Kept Recover(ObjectRef r)
        {
            try
            {
                var file = RecoveryFile(r, EditingCulture());
                if (file == null || !File.Exists(file) || File.GetLastWriteTimeUtc(file) < DateTime.UtcNow.AddDays(-30)) return null;
                var xml = ProtectedData.Unprotect(File.ReadAllBytes(file), Encoding.UTF8.GetBytes(file), DataProtectionScope.CurrentUser);
                return new Kept { Xml = Encoding.UTF8.GetString(xml), Texts = true, Before = r.Entry, Recovered = file };
            }
            catch (Exception e) when (!RpcDispatcher.PortalGone(e)) { return null; }
        }

        bool Remember(ObjectRef r, string culture, string xml)
        {
            try
            {
                var file = RecoveryFile(r, culture);
                if (file == null) return false;
                var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(xml), Encoding.UTF8.GetBytes(file), DataProtectionScope.CurrentUser);
                File.WriteAllBytes(file, bytes);
                return true;
            }
            catch (Exception e) when (!RpcDispatcher.PortalGone(e)) { return false; }
        }
#endif

        /// <summary>Never throws but for a TIA Portal that went away: a read that fails must not stop the person's import.</summary>
        Kept ReadKept(ObjectRef r, string operationId, string form)
        {
            try
            {
                var file = Path.Combine(WorkDir(operationId, "keep"), "before.xml");
                if (TryExportXml(r.Obj, file, out _) is string xml) return new Kept { Xml = xml, Texts = true, Before = r.Entry };
#if !TIA_V19
                if (form == "scl" && Recover(r) is Kept previous) return previous;
#endif
                // TIA Portal exports no block it holds uncompiled (a caller after its callee changed): the settings
                // can still be read, the texts cannot
                var settings = new XElement("AttributeList");
                foreach (var name in SourceKeep.SettingNames)
                {
                    object value;
                    try { value = r.Obj.GetAttribute(name); }
                    catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e)) { continue; }
                    if (value == null) continue;
                    settings.Add(new XElement(name, value is bool b ? (b ? "true" : "false") : Convert.ToString(value, CultureInfo.InvariantCulture)));
                }
                return new Kept { Xml = new XElement("Document", new XElement("SW." + r.Obj.GetType().Name, settings)).ToString(), Texts = false };
            }
            catch (Exception e) when (!RpcDispatcher.PortalGone(e) && (e is EngineeringException || e is IOException || e is UnauthorizedAccessException))
            {
                return new Kept { Unreadable = TiaText.Clean(e.Message) };
            }
        }

        /// <summary>The object's SimaticML, or null with why (TIA Portal's reason, or the file's).</summary>
        static string TryExportXml(IEngineeringObject obj, string file, out string why)
        {
            why = null;
            try
            {
                if (File.Exists(file)) File.Delete(file);
                if (obj is PlcBlock b) b.Export(new FileInfo(file), ExportOptions.None, DocumentInfoOptions.None);
                else if (obj is PlcType t) t.Export(new FileInfo(file), ExportOptions.None, DocumentInfoOptions.None);
                else { why = "no block or type"; return null; }
                return File.ReadAllText(file);
            }
            catch (Exception e) when (e is EngineeringException && !RpcDispatcher.PortalGone(e) || e is IOException || e is UnauthorizedAccessException)
            {
                why = TiaText.Clean(e.Message);
                return null;
            }
        }

        /// <summary>Compiles the object; its messages, or null when TIA Portal could not compile it at all.</summary>
        List<CompileMessage> CompileQuietly(string address, out bool errors)
        {
            errors = false;
            CompilerResult result;
            try { result = (Refresh(address).Obj as IEngineeringServiceProvider)?.GetService<ICompilable>()?.Compile(); }
            catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e)) { return null; }
            if (result == null) return null;
            errors = result.State == CompilerResultState.Error;
            var messages = new List<CompileMessage>();
            FlattenImported(result.Messages, address, messages);
            return messages;
        }

        /// <summary>The editing language, or null when TIA Portal cannot say: never guessed (a wrong one undoes the person's edits).</summary>
        string EditingCulture()
        {
            try { return _project.LanguageSettings.EditingLanguage.Culture.Name; }
            catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e)) { return null; }
            catch (NullReferenceException) { return null; }
        }

        bool SeveralLanguages()
        {
            try { return _project.LanguageSettings.ActiveLanguages.Count > 1; }
            catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e)) { return true; }
        }

        /// <summary>
        /// Right after a committed source import, under the import's exclusive access: compiles the object, compares
        /// its SimaticML with what it held before, imports the merged SimaticML when the source lost something, and
        /// reads it back to check each thing it put back. Never throws for what it cannot do (the source import has
        /// landed and its receipt stays): it returns warnings that name the block and what was lost or could not be
        /// checked. Only a TIA Portal that went away is passed on.
        /// </summary>
        KeepOutcome KeepWhatTheSourceCannotHold(ExclusiveAccess access, string address, string form, Kept kept, string operationId)
        {
            var outcome = new KeepOutcome();
            var warnings = outcome.Warnings;
            var name = AddressFormat.Parse(address).Name;
            var label = FormLabel(form);
            string Lost(string what) => "In " + name + ", TIA Portal's import of the " + label + " text reset what the text cannot hold (" + what + ")";
            // An operation may have separate lists of uncertain, unplaced and unverified items.
            // Keep each long list beside the receipt so its path also works after an interrupted sync.
            var lists = 0;
            string List(IReadOnlyList<string> items)
            {
                if (items.Count <= 10) return string.Join(", ", items);
                try
                {
                    var suffix = ++lists == 1 ? "" : "-" + lists;
                    var path = Path.Combine(Receipts.Dir, operationId + suffix + ".txt");
                    using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                    using (var writer = new StreamWriter(stream, new UTF8Encoding(true)))
                        foreach (var item in items) writer.WriteLine(item);
                    return string.Join(", ", items.Take(10)) + " and " + (items.Count - 10) + " more. Full list on the TIA Portal PC: " + path;
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is System.Security.SecurityException)
                {
                    return string.Join(", ", items);
                }
            }
            IReadOnlyList<string> atRisk = null;
            try
            {
                if (kept.Unreadable != null)
                {
                    warnings.Add("In " + name + ", rung could not read what it held before the import (" + kept.Unreadable + "), so it could not check or put back what the " + label +
                                 " text cannot hold (automatic ENO, memory reserve, texts in other languages, network texts, element comments); check " + name + " in TIA Portal.");
                    return outcome;
                }
                var culture = EditingCulture();
                atRisk = SourceKeep.AtRisk(kept.Xml, culture);
                // TIA Portal held it uncompiled before: its texts could not be read, only its settings
                // (a one-language project is not warned: fixing a block that did not compile would warn every time)
                if (!kept.Texts && SeveralLanguages()) warnings.Add(TextsUnchecked(name, label));
                if (atRisk.Count == 0) return outcome;
                var dir = WorkDir(operationId, "keep");
                outcome.Compiled = CompileQuietly(address, out var errors);
                var fresh = Refresh(address);
                var sameBlock = kept.Before?.BlockType == fresh.Entry.BlockType && kept.Before?.Number == fresh.Entry.Number;
                if (kept.Recovered != null && !sameBlock)
                {
                    warnings.Add("In " + name + ", the block kind or number changed. rung could not restore " + List(atRisk) + " from before the compile error.");
                    return outcome;
                }
                var after = TryExportXml(fresh.Obj, Path.Combine(dir, "after.xml"), out var why);
                if (after == null)
                {
                    // it does not compile (half-finished code is synced too): the import stays as in 0.3.7, its
                    // compile errors come back with the sync, and SimaticML is only to be had of a compiled block
                    var advice = "; set it again in TIA Portal.";
#if !TIA_V19
                    if (form == "scl" && errors && kept.Texts && sameBlock && Remember(fresh, culture, kept.Xml))
                        advice = ". Fix the SCL file and sync again. rung will try to restore these items if the block is unchanged.";
#endif
                    warnings.Add(Lost(List(atRisk)) + ", and rung could not put it back because " +
                                 (errors || outcome.Compiled == null ? name + " does not compile now" : "it could not read " + name + " now (" + why + ")") + advice);
                    return outcome;
                }
                var merged = SourceKeep.Merge(kept.Xml, after, culture);
                if (merged.Unchecked.Count > 0)
                    warnings.Add("In " + name + ", " + List(merged.Unchecked) + " differ from before the import of the " + label + " text, and rung could not read the project's editing language, " +
                                 "so it could not tell an edit of yours from what the import reset; it left them as they are, check them in TIA Portal.");
                if (merged.Unplaced.Count > 0)
                    warnings.Add(Lost(List(merged.Unplaced)) + ", and rung could not tell for certain where it belongs now, so it did not put it back; set it again in TIA Portal.");
                if (merged.Xml == null) return outcome;
                var file = Path.Combine(dir, "merged.xml");
                File.WriteAllText(file, merged.Xml, new UTF8Encoding(true));
                try
                {
                    // its own transaction: when this import fails, TIA Portal goes back to the committed source import
                    using (var tx = access.Transaction(_project, "rung keep " + operationId))
                    {
                        CheckImported(address, ImportForm(Refresh(address), "xml", file, operationId));
                        tx.CommitOnDispose();
                    }
                }
                catch (Exception e) when (!RpcDispatcher.PortalGone(e))
                {
                    warnings.Add(Lost(List(merged.Restored)) + ", and rung could not put it back (TIA Portal did not take it back: " + TiaText.Clean(e.Message) + "); set it again in TIA Portal.");
                    return outcome;
                }
                // the object changed again: the compile before answers for it no more
                outcome.Compiled = CompileQuietly(address, out errors);
                var now = TryExportXml(Refresh(address).Obj, Path.Combine(dir, "now.xml"), out why);
                if (now == null)
                {
                    warnings.Add("In " + name + ", rung put back " + List(merged.Restored) + " after TIA Portal's import of the " + label + " text reset it, but could not read " + name +
                                 " again to verify it (" + (errors ? "it does not compile now" : why) + "); check it in TIA Portal.");
                    return outcome;
                }
                var missing = SourceKeep.Unverified(kept.Xml, now, culture, merged);
                if (missing.Count > 0)
                    warnings.Add(Lost(List(missing)) + ", and rung could not put it back (TIA Portal did not keep it); set it again in TIA Portal.");
            }
            catch (Exception e) when (!RpcDispatcher.PortalGone(e))
            {
                // the source import has landed: a full temp folder or a TIA error here must not read as a failed import
                warnings.Add("In " + name + ", rung could not check or put back what TIA Portal's import of the " + label + " text may have lost" +
                             (atRisk == null || atRisk.Count == 0 ? "" : " (" + List(atRisk) + ")") + ": " + TiaText.Clean(e.Message) + "; check " + name + " in TIA Portal.");
            }
            finally
            {
                // The source has committed. A second broken edit has its own revision and recovery file.
                if (kept.Recovered != null)
                {
                    try { File.Delete(kept.Recovered); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
                try { Directory.Delete(KeepDir(operationId), true); }
                catch (DirectoryNotFoundException) { }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            return outcome;
        }

        static string TextsUnchecked(string name, string label) =>
            "TIA Portal held " + name + " uncompiled before the import, so rung could not read its network texts and its texts in other languages, which the " + label +
            " text does not hold; they may be blank now, check them in TIA Portal (its settings were kept).";
    }
}
