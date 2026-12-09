// SPDX-License-Identifier: BUSL-1.1
using System;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using Rung.Bridge.Core.Protocol;

namespace Rung.Bridge.V20
{
    public sealed class BridgeArgs
    {
        public string ProjectPath;
        public bool AllowFixtureImport;
        public bool AllowImport;
        /// <summary>Save the project after every successful import, so a TIA crash cannot silently undo what rung wrote.</summary>
        public bool SaveAfterImport;
        /// <summary>When no TIA Portal has the project open, open it in a TIA Portal without window, owned by this bridge.</summary>
        public bool OpenHeadless;
        /// <summary>A one-off check owns its headless Portal and can reuse it for the disposable copy.</summary>
        public bool Transient;
        /// <summary>With OpenHeadless: create the project when its file does not exist yet (rung init --from-plc).</summary>
        public bool CreateProject;
        /// <summary>With CreateProject: a CPU of this order number goes into the new project (rung init --new).</summary>
        public string NewCpu;
        public string NewDevice;
        /// <summary>--scratch-upload: the new project exists only to receive an upload; allowed under the read-only lock.</summary>
        public bool ScratchUpload;
        /// <summary>
        /// plc.download is refused without it: only `rung download` (and `rung watch` when downloads are on for the
        /// workspace) start a bridge that may download. Sync, pull, the MCP server and tools never ask for it.
        /// </summary>
        public bool AllowDownload;
        /// <summary>Run as the keeper of the project (Keeper.cs) instead of serving requests.</summary>
        public bool Keep;
        /// <summary>When no TIA Portal has the project open, open it in a TIA Portal with window (rung open).</summary>
        public bool OpenWindow;
        /// <summary>Open --project with upgrade to this TIA Portal version, save it and print where it is (Upgrade.cs).</summary>
        public bool Upgrade;
        /// <summary>Retrieve the archive --project into --target (with upgrade when it is older), print where the project is (Upgrade.cs).</summary>
        public bool Retrieve;
        public string TargetPath;

        public static BridgeArgs Parse(string[] args)
        {
            var a = new BridgeArgs();
            for (var i = 0; i < args.Length; i++)
            {
                switch (args[i])
                {
                    case "--read-only":
                        ReadOnlyPolicy.Lock();
                        break;
                    case "--scratch-upload":
                        a.ScratchUpload = true;
                        break;
                    case "--project":
                        if (i + 1 >= args.Length) throw new ArgumentException("--project needs a path");
                        a.ProjectPath = args[++i];
                        break;
                    case "--allow-fixture-import":
                        a.AllowFixtureImport = true;
                        break;
                    case "--allow-import":
                        a.AllowImport = true;
                        break;
                    case "--save-after-import":
                        a.SaveAfterImport = true;
                        break;
                    case "--open-headless":
                        a.OpenHeadless = true;
                        break;
                    case "--transient":
                        a.Transient = true;
                        break;
                    case "--create-project":
                        a.CreateProject = true;
                        break;
                    case "--new-cpu":
                        if (i + 1 >= args.Length) throw new ArgumentException("--new-cpu needs an order number");
                        a.NewCpu = args[++i];
                        break;
                    case "--new-device":
                        if (i + 1 >= args.Length) throw new ArgumentException("--new-device needs a name");
                        a.NewDevice = args[++i];
                        break;
                    case "--allow-download":
                        a.AllowDownload = true;
                        break;
                    case "--keep":
                        a.Keep = true;
                        break;
                    case "--open-window":
                        a.OpenWindow = true;
                        break;
                    case "--upgrade":
                        a.Upgrade = true;
                        break;
                    case "--retrieve":
                        a.Retrieve = true;
                        break;
                    case "--target":
                        if (i + 1 >= args.Length) throw new ArgumentException("--target needs a folder");
                        a.TargetPath = args[++i];
                        break;
                    default:
                        throw new ArgumentException("unknown argument: " + args[i]);
                }
            }
            return a;
        }
    }

    /// <summary>
    /// A new project for a station upload under the read-only lock: only one that does not exist yet, so no existing
    /// project can be changed through it. Any other project creation stays refused while locked.
    /// </summary>
    public static class ScratchPolicy
    {
        public static void Apply(BridgeArgs a)
        {
            if (!a.ScratchUpload) { ReadOnlyPolicy.RefuseMutation(); return; }
            if (string.IsNullOrEmpty(a.ProjectPath) || File.Exists(Path.GetFullPath(a.ProjectPath)))
                throw new RpcException(ErrorCodes.PlcReadOnly, "PLC_READ_ONLY: --scratch-upload needs a project that does not exist yet.");
            ReadOnlyPolicy.AllowScratchUpload();
        }
    }

    public static class Program
    {
        public static int Main(string[] args)
        {
            // Ctrl+C in the terminal reaches every process there. rung stops and closes the bridge's input; the bridge
            // then finishes the request TIA Portal is running, lets go of its events and ends. Stopped at once, it
            // would leave TIA Portal handlers into a dead process (see OpennessSession.BeginRequest).
            Console.CancelKeyPress += (s, e) => e.Cancel = true;
            BridgeArgs parsed;
            try { parsed = BridgeArgs.Parse(args); }
            catch (ArgumentException e) { Console.Error.WriteLine(e.Message); return 64; }
            try { if (parsed.CreateProject) ScratchPolicy.Apply(parsed); }
            catch (RpcException e) { Console.Error.WriteLine(e.Message); return 2; }

            // Must be registered before any Siemens type is touched (Siemens-recommended pattern).
            // RUNG_OPENNESS_DIR, else where the TIA Portal setup registered the API (any drive or folder), else the default path.
            var dir = Environment.GetEnvironmentVariable("RUNG_OPENNESS_DIR");
#if TIA_V21
            if (string.IsNullOrEmpty(dir)) dir = OpennessDir.FromRegistry("21.0", @"net48\Siemens.Engineering.Base") ?? @"C:\Program Files\Siemens\Automation\Portal V21\PublicAPI\V21\net48";
#elif TIA_V18
            if (string.IsNullOrEmpty(dir)) dir = OpennessDir.FromRegistry("18.0", "Siemens.Engineering") ?? @"C:\Program Files\Siemens\Automation\Portal V18\PublicAPI\V18";
#elif TIA_V19
            if (string.IsNullOrEmpty(dir)) dir = OpennessDir.FromRegistry("19.0", "Siemens.Engineering") ?? @"C:\Program Files\Siemens\Automation\Portal V19\PublicAPI\V19";
#else
            if (string.IsNullOrEmpty(dir)) dir = OpennessDir.FromRegistry("20.0", "Siemens.Engineering") ?? @"C:\Program Files\Siemens\Automation\Portal V20\PublicAPI\V20";
#endif
            AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
            {
                var name = new AssemblyName(e.Name).Name;
                if (!name.StartsWith("Siemens.Engineering", StringComparison.Ordinal)) return null;
                var path = Path.Combine(dir, name + ".dll");
                return File.Exists(path) ? Assembly.LoadFrom(path) : null;
            };
            return Run(parsed);
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        static int Run(BridgeArgs args) => args.Upgrade || args.Retrieve ? Upgrade.Run(args) : args.Keep ? Keeper.Run(args) : Host.Run(args);
    }
}
