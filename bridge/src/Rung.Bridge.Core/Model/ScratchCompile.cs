// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;

namespace Rung.Bridge.Core.Model
{
    public sealed class ScratchInput
    {
        public string Address { get; set; }
        public string Form { get; set; }
        public string Path { get; set; }
    }

    public sealed class StartValueChange
    {
        public string Address { get; set; }
        public string Member { get; set; }
        public string Before { get; set; }
        public string After { get; set; }
        public bool TypeChanged { get; set; }
    }

    public sealed class ScratchCompileResult
    {
        public IReadOnlyList<CompileMessage> Messages { get; set; } = Array.Empty<CompileMessage>();
        public IReadOnlyList<StartValueChange> StartValues { get; set; } = Array.Empty<StartValueChange>();
        public IReadOnlyList<CompileMessage> Unchecked { get; set; } = Array.Empty<CompileMessage>();
    }
}
