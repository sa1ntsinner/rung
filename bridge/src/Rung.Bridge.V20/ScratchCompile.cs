// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Xml;
using Rung.Bridge.Core;
using Rung.Bridge.Core.Model;
using Rung.Bridge.Core.Protocol;
using Siemens.Engineering;
using Siemens.Engineering.Compiler;
using Siemens.Engineering.SW.Blocks;
using Siemens.Engineering.SW.Types;

namespace Rung.Bridge.V20
{
    public sealed partial class OpennessSession
    {
        static bool HasBlockInterface(ObjectRef r) => r.Obj is PlcBlock || r.Obj is PlcType;

        static IReadOnlyDictionary<string, StartValues.Entry> ExportStartValues(ObjectRef r, string path)
        {
            var file = new FileInfo(path);
            try
            {
                if (r.Obj is PlcBlock block) block.Export(file, ExportOptions.None, DocumentInfoOptions.None);
                else ((PlcType)r.Obj).Export(file, ExportOptions.None, DocumentInfoOptions.None);
                using (var stream = file.OpenRead()) return StartValues.Read(stream);
            }
            catch
            {
                file.Delete();
                throw;
            }
        }

        static bool StartValueReadFailed(Exception e) =>
            e is EngineeringException && !(e is EngineeringObjectDisposedException) && !RpcDispatcher.PortalGone(e)
            || e is XmlException || e is ArgumentException;

        static string StartValueMessage(StartValueChange change) =>
            change.Member + ": " + (change.Before ?? "(unset)") + " → " + (change.After ?? "(unset)") +
            (change.TypeChanged ? " (data type changed)" : "");

        static IReadOnlyDictionary<string, StartValues.Entry> CheckStartValueImport(ObjectRef r, string form,
            string path, string operationId, bool isNew, List<string> messages)
        {
            var address = r.Entry.Address;
            IReadOnlyDictionary<string, StartValues.Entry> previous = new Dictionary<string, StartValues.Entry>();
            // an FC or OB has no instance data, so no start values: nothing to lose, and nothing to export (TIA Portal
            // refuses to export it while it does not compile, which every fix of a compile error would report)
            if (!isNew && !(r.Obj is FC || r.Obj is OB))
            {
                var inspect = Path.Combine(WorkDir(operationId, "src"), "before.xml");
                try { previous = ExportStartValues(r, inspect); }
                catch (Exception e) when (StartValueReadFailed(e))
                {
                    // TIA Portal exports no block it holds uncompiled (a caller after its callee's interface changed):
                    // the text rung last had from TIA Portal stands in for it, when the client sent one
                    var basePath = path + ".rung-base";
                    var dropped = form != "xml" && form != "s7dcl" && File.Exists(basePath)
                        ? SourceStartValues.Dropped(File.ReadAllText(basePath), File.ReadAllText(path)) : null;
                    if (dropped == null) messages.Add("Nested start values could not be checked before import: " + TiaText.Clean(e.Message));
                    else if (dropped.Count > 0)
                        throw new RpcException(ErrorCodes.ImportFailed, address + ": the " + FormLabel(form) + " text gives fewer start values than the text TIA Portal last exported (" +
                            string.Join(", ", dropped.Take(8)) + "); TIA Portal holds the block uncompiled, so rung cannot read the values themselves. Nothing was changed. " +
                            "Write them as initialisers in the declaration again, or run rung restore <file> to take TIA Portal's version back (your edit is kept in .rung/recovery)");
                }
            }
            if (form != "xml")
            {
                var nested = previous.Values.Where(v => v.Nested).ToList();
                if (nested.Count == 0) return null;
                // what the text gives fewer values than TIA Portal holds would be reset to its defaults by the import
                var omitted = form == "s7dcl"
                    ? nested.Select(v => SourceStartValues.Top(v.Member)).Distinct().ToList()
                    : SourceStartValues.Omitted(previous, File.ReadAllText(path));
                if (omitted.Count > 0)
                {
                    var lost = nested.Where(v => omitted.Contains(SourceStartValues.Top(v.Member), StringComparer.OrdinalIgnoreCase))
                        .Take(8).Select(v => v.Member + " = " + v.Value);
                    throw new RpcException(ErrorCodes.ImportFailed, address + ": the " + FormLabel(form) + " text leaves out start values TIA Portal holds (" +
                        string.Join(", ", lost) + "); sent as it is, TIA Portal would reset them to their defaults. Nothing was changed. " +
                        (form == "s7dcl"
                            ? "rung restore <file> takes TIA Portal's version back (your edit is kept in .rung/recovery); then edit the object's SimaticML XML"
                            : "Write them as initialisers in the declaration (for example Name : \"Type\" := (Member := value)), or run rung restore <file> to take TIA Portal's version back (your edit is kept in .rung/recovery)"));
                }
                return previous;
            }
            IReadOnlyDictionary<string, StartValues.Entry> expected;
            try { using (var stream = File.OpenRead(path)) expected = StartValues.Read(stream); }
            catch (Exception e) when (e is XmlException || e is ArgumentException)
            {
                throw new RpcException(ErrorCodes.ImportFailed, "Cannot check the XML interface: " + e.Message);
            }
            // a start value the XML itself changes is the person's edit: only what TIA does with it is reported
            return previous.Values.Any(v => v.Nested) || expected.Values.Any(v => v.Nested) ? expected : null;
        }

        static string FormLabel(string form) => form switch { "scl" => "SCL", "db" => "DB", "udt" => "UDT", "awl" => "STL", "s7dcl" => "SIMATIC SD", _ => form };

        /// <summary>
        /// Exports in the given text form when that text carries every nested start value TIA Portal holds, else as
        /// SimaticML XML with a note naming what the text leaves out. TIA Portal V20 writes struct, array, UDT and
        /// system-FB initialisers and DB values into its sources, but not the initialiser of a multi-instance of a
        /// user FB (an LGF Filter_PT1 instance) or per-element values of an array of structs (probed live).
        /// </summary>
        string ExportKeepingStartValues(ObjectRef r, string form, string dir, List<string> warnings, List<string> notes)
        {
            if (form == "xml" || !StartValues.IsProgramForm(form) || !HasBlockInterface(r) || r.Entry.IsConsistent == false)
                return ExportInto(r, form, dir, warnings);
            // outside dir: a fallback inside ExportInto (SD → XML) clears the object's files there
            var kept = Path.Combine(Path.GetTempPath(), "rung-start-values-" + Guid.NewGuid().ToString("N") + ".xml");
            try
            {
                IReadOnlyDictionary<string, StartValues.Entry> values;
                try { values = ExportStartValues(r, kept); }
                catch (Exception e) when (StartValueReadFailed(e))
                {
                    warnings.Add(WarningCodes.StartValuesUnchecked);
                    return ExportInto(r, form, dir, warnings);
                }
                if (!values.Values.Any(v => v.Nested)) return ExportInto(r, form, dir, warnings);
                var actual = ExportInto(r, form, dir, warnings);
                if (actual == "xml") return actual;
                var missing = actual == "s7dcl"
                    ? values.Values.Where(v => v.Nested).Select(v => SourceStartValues.Top(v.Member)).Distinct().ToList()
                    : SourceStartValues.NotCarried(values, File.ReadAllText(Path.Combine(dir, Stem + "." + actual)));
                if (missing.Count == 0) return actual;
                foreach (var f in Directory.GetFiles(dir, Stem + ".*")) File.Delete(f);
                File.Copy(kept, Path.Combine(dir, Stem + ".xml"));
                warnings.Add(WarningCodes.StartValuesXmlFallback);
                var shown = values.Values.Where(v => v.Nested && missing.Contains(SourceStartValues.Top(v.Member), StringComparer.OrdinalIgnoreCase))
                    .Take(8).Select(v => v.Member + " = " + v.Value);
                notes.Add(actual == "s7dcl"
                    ? "kept as SimaticML XML: rung cannot check start values in SIMATIC SD documents yet (" + string.Join(", ", shown) + ")"
                    : "kept as SimaticML XML: TIA Portal's " + FormLabel(actual) + " text leaves out the start values " + string.Join(", ", shown) +
                      ", so sending that text back would reset them");
                return "xml";
            }
            finally { File.Delete(kept); }
        }

        public ScratchCompileResult CompileScratch(string device, IReadOnlyList<ScratchInput> inputs)
        {
            Alive();
            var place = ScratchPlace.Choose(Path.GetTempPath(), ScratchPlace.RetrievedName(_project.Path.FullName), Directory.Exists, out var tooLong);
            if (place == null) throw new RpcException(ErrorCodes.PathTooLong, tooLong);
            var dir = new DirectoryInfo(place);
            dir.Create();
            try
            {
                var archive = new FileInfo(Path.Combine(dir.FullName, "copy.z" + _project.Path.Extension.TrimStart('.')));
                if (Path.ChangeExtension(archive.FullName, null).Length > MaxArchivePath)
                    throw new RpcException(ErrorCodes.BadRequest, "The TIA Portal scratch archive path is too long. Set a shorter TEMP folder on the bridge host.");
                using (_portal.ExclusiveAccess("rung: copying the saved project for scratch compile"))
                {
                    if (_project.IsModified)
                        throw new RpcException(ErrorCodes.ProjectUnsaved, "Scratch compile needs a saved project. Save in TIA Portal, then try again.");
                    _project.Archive(dir, archive.Name, ProjectArchivationMode.Compressed);
                }

                if (_ownsPortal && _args.Transient)
                {
                    _project.Close();
                    _project = null;
                    _index.Clear();
                    return CompileCopy(_portal, archive, dir, device, inputs);
                }

                OpennessWhitelist.RequireForCurrentProcess(TiaVersion.Name.Substring(1) + ".0",
                    (key, value) => Microsoft.Win32.Registry.GetValue(key, value, null) as string);
                using (var portal = new TiaPortal(TiaPortalMode.WithoutUserInterface))
                    return CompileCopy(portal, archive, dir, device, inputs);
            }
            catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e))
            {
                throw new RpcException(ErrorCodes.Internal, "TIA Portal could not run the scratch compile: " + TiaText.Clean(e.Message));
            }
            finally
            {
                try { dir.Delete(true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }

        ScratchCompileResult CompileCopy(TiaPortal portal, FileInfo archive, DirectoryInfo dir, string device, IReadOnlyList<ScratchInput> inputs)
        {
            // Openness checks DirectoryInfo's original path, including for directories that already exist.
            var target = new DirectoryInfo(Path.Combine(dir.FullName, "p")); // short: see ScratchPlace
            target.Create();
            var project = portal.Projects.Retrieve(archive, target);
            try
            {
                var copy = new OpennessSession(portal, project, new BridgeArgs(), _emit, 0);
                var pid = TiaPortal.GetProcesses().FirstOrDefault(p => p.ProjectPath?.FullName == project.Path.FullName)?.Id ?? 0;
                var xml = Path.Combine(dir.FullName, "values.xml");
                var uncheckedValues = new List<CompileMessage>();
                var messages = new List<CompileMessage>();
                using (var prompt = new PasswordPromptGuard(pid))
                {
                    var before = copy.SnapshotStartValues(xml, "before compile", uncheckedValues);
                    var sourceDir = dir.CreateSubdirectory("source").FullName;
                    // Types before blocks, blocks before their DBs: source generation resolves the referenced objects.
                    foreach (var input in inputs.OrderBy(i => AddressFormat.Parse(i.Address).Kind == "type" ? 0 : copy.Resolve(i.Address).Obj is DataBlock ? 2 : 1))
                    {
                        try
                        {
                            var r = copy.Resolve(input.Address);
                            if (FormPolicy.IsReadOnly(r.Entry))
                                throw new RpcException(ErrorCodes.ReadOnly, input.Address + " is read-only");
                            var generated = copy.ImportForm(r, input.Form, input.Path, Guid.NewGuid().ToString("N"), sourceDir);
                            CheckImported(input.Address, generated);
                        }
                        catch (Exception e) when (e is RpcException || e is EngineeringException && !RpcDispatcher.PortalGone(e))
                        {
                            messages.Add(new CompileMessage { Address = input.Address, Severity = "error", Description = TiaText.Clean(e.Message) });
                            break;
                        }
                    }
                    copy._index.Clear();
                    if (messages.Count == 0)
                    {
                        var compiler = copy.Plc(device).GetService<ICompilable>();
                        if (compiler == null) throw new RpcException(ErrorCodes.UnsupportedCapability, "PLC software cannot be compiled");
                        try
                        {
                            var result = compiler.Compile();
                            Flatten(result.Messages, null, copy.AddressesByName(device), messages);
                            if (result.ErrorCount > 0 && !messages.Any(m => m.Severity == "error"))
                                messages.Add(new CompileMessage { Severity = "error", Description = "TIA Portal reported " + result.ErrorCount + " compile error(s)." });
                        }
                        catch (EngineeringException e) when (!RpcDispatcher.PortalGone(e))
                        {
                            messages.Add(new CompileMessage { Severity = "error", Description = TiaText.Clean(e.Message) });
                        }
                    }
                    var after = copy.SnapshotStartValues(xml, "after attempting compile", uncheckedValues);
                    var empty = new Dictionary<string, StartValues.Entry>();
                    var changes = before.Keys.Union(after.Keys).OrderBy(a => a, StringComparer.Ordinal)
                        .SelectMany(a =>
                        {
                            if (!before.TryGetValue(a, out var from)) from = empty;
                            if (!after.TryGetValue(a, out var to)) to = empty;
                            return from == null || to == null ? Enumerable.Empty<StartValueChange>() : StartValues.Diff(a, from, to);
                        }).ToArray();
                    return new ScratchCompileResult { Messages = messages, StartValues = changes, Unchecked = uncheckedValues
                        .GroupBy(m => m.Address).Select(g => g.First()).ToArray() };
                }
            }
            finally { project.Close(); }
        }

        Dictionary<string, IReadOnlyDictionary<string, StartValues.Entry>> SnapshotStartValues(
            string path, string phase, List<CompileMessage> uncheckedValues)
        {
            var values = new Dictionary<string, IReadOnlyDictionary<string, StartValues.Entry>>(StringComparer.Ordinal);
            foreach (var device in GetProjectInfo().Devices)
            {
                foreach (var entry in ListObjects(device).Where(o => o.Kind == "block" || o.Kind == "type"))
                {
                    try
                    {
                        values.Add(entry.Address, ExportStartValues(Resolve(entry.Address), path));
                        if (entry.KnowHowProtected)
                            uncheckedValues.Add(new CompileMessage { Address = entry.Address, Severity = "info",
                                Description = "Only the public interface could be checked for this know-how protected block." });
                    }
                    catch (Exception e) when (e is RpcException || StartValueReadFailed(e))
                    {
                        values.Add(entry.Address, null);
                        uncheckedValues.Add(new CompileMessage { Address = entry.Address, Severity = "warning",
                            Description = "Start values could not be checked " + phase + ": " + TiaText.Clean(e.Message) });
                    }
                    finally { File.Delete(path); }
                }
            }
            return values;
        }
    }
}
