// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Xml;
using System.Xml.Linq;
using Rung.Bridge.Core.Model;

namespace Rung.Bridge.Core
{
    public static class StartValues
    {
        public sealed class Entry
        {
            public string Member { get; set; }
            public string Value { get; set; }
            public string DataType { get; set; }
            public bool Nested { get; set; }
            /// <summary>The value as written in the XML, and the constant it names (null when none).</summary>
            public string Literal { get; set; }
            public string Constant { get; set; }
        }

        public static bool IsProgramForm(string form) => form is "scl" or "awl" or "db" or "udt" or "s7dcl" or "xml";

        /// <summary>Explicit start values from the SimaticML block or type interface, including array overrides.</summary>
        public static IReadOnlyDictionary<string, Entry> Read(Stream xml)
        {
            using var reader = XmlReader.Create(xml);
            var doc = XDocument.Load(reader, LoadOptions.PreserveWhitespace);
            var values = new Dictionary<string, Entry>(StringComparer.Ordinal);
            foreach (var sections in doc.Root.Elements().SelectMany(o => o.Elements("AttributeList"))
                .Elements("Interface").Elements().Where(e => e.Name.LocalName == "Sections"))
                Walk(sections, "", "", "", 0, values);
            return values;
        }

        static void Walk(XElement node, string key, string member, string type, int depth, Dictionary<string, Entry> values)
        {
            foreach (var child in node.Elements().Where(e => e.Name.Namespace == node.Name.Namespace))
            {
                var name = (string)child.Attribute("Name") ?? "";
                switch (child.Name.LocalName)
                {
                    case "Sections":
                        Walk(child, key + "/sections", member, type, depth, values);
                        break;
                    case "Section":
                        Walk(child, key + "/" + Uri.EscapeDataString(name), member, type, depth, values);
                        break;
                    case "Member":
                        var dataType = (string)child.Attribute("Datatype") ?? "";
                        var version = (string)child.Attribute("Version");
                        Walk(child, key + "/" + Uri.EscapeDataString(name), member.Length == 0 ? DisplayName(name) : member + "." + DisplayName(name),
                            type + "/" + dataType + (version == null ? "" : ":" + version), depth + 1, values);
                        break;
                    case "Subelement":
                        var index = (string)child.Attribute("Path") ?? "";
                        Walk(child, key + "/[" + index + "]", member + "[" + index + "]", type, depth + 1, values);
                        break;
                    case "StartValue":
                        var constant = (string)child.Attribute("ConstantName");
                        var value = constant == null || child.Value == "" ? constant ?? child.Value : constant + " (" + child.Value + ")";
                        var bulk = (string)child.Attribute("IsBulkValue") is "true" or "1";
                        values.Add(key + (bulk ? "/bulk" : ""), new Entry
                        {
                            Member = member + (bulk ? " (bulk)" : ""),
                            Value = value,
                            DataType = type,
                            Nested = depth > 1,
                            Literal = child.Value,
                            Constant = constant
                        });
                        break;
                }
            }
        }

        static string DisplayName(string name) =>
            name.IndexOfAny(new[] { '.', '[', ']', '"' }) < 0 ? name : "\"" + name.Replace("\"", "\"\"") + "\"";

        public static IEnumerable<StartValueChange> Diff(string address, IReadOnlyDictionary<string, Entry> before,
            IReadOnlyDictionary<string, Entry> after, bool nestedOnly = false)
        {
            foreach (var key in before.Keys.Union(after.Keys).OrderBy(k => k, StringComparer.Ordinal))
            {
                before.TryGetValue(key, out var from);
                after.TryGetValue(key, out var to);
                if (nestedOnly && from?.Nested != true && to?.Nested != true) continue;
                if (from?.Value != to?.Value || from?.DataType != to?.DataType)
                    yield return new StartValueChange
                    {
                        Address = address, Member = (from ?? to).Member, Before = from?.Value, After = to?.Value,
                        TypeChanged = from != null && to != null && from.DataType != to.DataType
                    };
            }
        }
    }
}
