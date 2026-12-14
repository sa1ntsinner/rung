// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Xml;
using System.Xml.Linq;

namespace Rung.Bridge.Core
{
    /// <summary>
    /// What TIA Portal resets when it generates an existing block or type from a source (.scl, .db, .udt, .awl),
    /// because the text cannot hold it, and how to put it back from the SimaticML export taken before the import.
    /// Probed on V20 with every setting a source import accepted: automatic ENO, memory reserve, IEC check, retain
    /// memory reserve and UDA block properties go back to their defaults; titles and comments in languages other
    /// than the editing language go blank; an SCL block's network title and comment go blank in every language (an
    /// STL source carries them in the editing language); member comments lose the other languages (an instance
    /// DB's members lose all of theirs); array element comments go in every language. Header fields, optimized
    /// access, retain, external access, setpoint and the DB load-memory and write-protection settings survive.
    /// A text is only put back where it certainly belongs: on the same network (its code and its editing-language
    /// title do not point elsewhere) or the same member (same block kind and owner, same sections and names, same
    /// data types all the way down). Anything else is reported, never guessed.
    /// </summary>
    public static class SourceKeep
    {
        /// <summary>Settings no source text writes, with the value TIA Portal gives them on a source import (also when the export leaves them out).</summary>
        static readonly (string Name, string SourceValue, string Label)[] Settings =
        {
            ("SetENOAutomatically", "false", "automatic ENO"), ("MemoryReserve", "100", "memory reserve"), ("IsIECCheckEnabled", "false", "IEC check"),
            ("IsRetainMemResEnabled", "false", "retain memory reserve"), ("UDABlockProperties", "", "user-defined block properties"),
        };

        /// <summary>The Openness attribute names of those settings (readable on a block TIA Portal cannot export).</summary>
        public static IEnumerable<string> SettingNames => Settings.Select(s => s.Name);

        public sealed class Result
        {
            /// <summary>The export taken after the import with everything put back; null when nothing was lost.</summary>
            public string Xml;
            public List<string> Restored = new List<string>();
            /// <summary>
            /// What was lost and has no certain place in the new export: a network rung cannot tell for certain, a
            /// member that is another member now (other type, other owner), a name path two members share. Never
            /// guessed; the caller warns.
            /// </summary>
            public List<string> Unplaced = new List<string>();
            /// <summary>
            /// Without the editing language: texts that may or may not be the source's own, which differ now. Left as
            /// the import made them (an edit of the person's is never undone); the caller warns.
            /// </summary>
            public List<string> Unchecked = new List<string>();
            /// <summary>The slots written, for Unverified.</summary>
            internal readonly List<int> Tried = new List<int>();
        }

        sealed class Slot
        {
            public string What, Value, SourceValue;
            /// <summary>The source may carry it (a text whose language could be the editing one): with no editing language known, not written.</summary>
            public bool NeedsCulture;
            /// <summary>False when the other export has no such thing because the person removed or renamed it.</summary>
            public Func<XElement, bool> Applies = r => true;
            /// <summary>False when the thing in the other export may be another thing of the same name (other type, other owner).</summary>
            public Func<XElement, bool> Certain = r => true;
            /// <summary>The element holding the value in the other export; with create, made where it is missing (null: no place).</summary>
            public Func<XElement, bool, XElement> Locate;
        }

        /// <summary>What a source import would reset, judged from the SimaticML export alone (null culture: the editing language is unknown).</summary>
        public static IReadOnlyList<string> AtRisk(string before, string editingCulture) =>
            Slots(Root(Parse(before)), editingCulture).Where(s => s.Value != s.SourceValue).Select(s => s.What).ToList();

        /// <summary>
        /// The after export with what the source could not carry taken from the before export. A text in the editing
        /// language, a setting the source writes and anything of a member the person removed or renamed is theirs and
        /// stays as the import left it. A null culture means the editing language could not be read: settings and
        /// texts no source holds are put back, the others are only listed (Unchecked).
        /// </summary>
        public static Result Merge(string before, string after, string editingCulture)
        {
            var result = new Result();
            var afterDoc = Parse(after);
            var afterRoot = Root(afterDoc);
            var n = 0;
            foreach (var slot in Slots(Root(Parse(before)), editingCulture))
            {
                var at = n++;
                if (!slot.Applies(afterRoot)) continue;
                if ((slot.Locate(afterRoot, false)?.Value ?? slot.SourceValue) == slot.Value) continue;
                if (slot.NeedsCulture && editingCulture == null) { result.Unchecked.Add(slot.What); continue; }
                var target = slot.Certain(afterRoot) ? slot.Locate(afterRoot, true) : null;
                if (target == null) { result.Unplaced.Add(slot.What); continue; }
                target.Value = slot.Value;
                result.Restored.Add(slot.What);
                result.Tried.Add(at);
            }
            if (result.Restored.Count > 0) result.Xml = (afterDoc.Declaration != null ? afterDoc.Declaration + "\n" : "") + afterDoc.ToString(SaveOptions.DisableFormatting);
            return result;
        }

        /// <summary>
        /// What a merge wrote that the export read back after importing it does not hold: a value that differs, a
        /// text or a member that is not there. Empty when TIA Portal took all of it.
        /// </summary>
        public static IReadOnlyList<string> Unverified(string before, string now, string editingCulture, Result merged)
        {
            var nowRoot = Root(Parse(now));
            var slots = Slots(Root(Parse(before)), editingCulture).ToList();
            return merged.Tried.Select(i => slots[i])
                .Where(s => !s.Applies(nowRoot) || !s.Certain(nowRoot) || s.Locate(nowRoot, false)?.Value != s.Value)
                .Select(s => s.What).ToList();
        }

        static XDocument Parse(string xml) => XDocument.Parse(xml, LoadOptions.PreserveWhitespace);

        static XElement Root(XDocument doc) =>
            doc.Root?.Elements().FirstOrDefault(e => e.Name.LocalName.StartsWith("SW.", StringComparison.Ordinal))
            ?? throw new XmlException("no block or type in the SimaticML document");

        static string Shown(string value) => value == "true" ? "on" : value == "false" ? "off" : value.Length == 0 ? "empty" : value;

        static IEnumerable<Slot> Slots(XElement root, string culture)
        {
            var attributes = root.Element("AttributeList");
            foreach (var (name, sourceValue, label) in Settings)
            {
                var value = attributes?.Element(name)?.Value;
                if (value == null) continue;
                var (was, isNow) = label.EndsWith("s", StringComparison.Ordinal) ? ("were", "are") : ("was", "is");
                yield return new Slot
                {
                    What = label + " " + was + " " + Shown(value) + " and " + isNow + " now " + Shown(sourceValue),
                    Value = value, SourceValue = sourceValue, Locate = (r, create) => Setting(r, name, create),
                };
            }
            // the block's title and comment: the source holds them in the editing language
            foreach (var s in TextSlots(root, r => r, "", c => culture != null && c == culture, culture == null)) yield return s;
            var units = Units(root).ToList();
            // which network of the other export each network is, worked out once per export
            var matches = new Dictionary<XElement, XElement[]>();
            XElement[] Matched(XElement other)
            {
                if (!matches.TryGetValue(other, out var m)) matches[other] = m = Match(units, Units(other).ToList(), culture);
                return m;
            }
            for (var i = 0; i < units.Count; i++)
            {
                var index = i;
                // an STL source holds the network texts in the editing language, an SCL source none at all
                var stl = Language(units[i]) == "STL";
                var where = "network " + (i + 1) + " ";
                foreach (var s in TextSlots(units[i], r => Matched(r)[index], where, c => stl && culture != null && c == culture, stl && culture == null)) yield return s;
            }
            var mine = Index(root);
            var said = new HashSet<string>();
            foreach (var member in mine.All)
            {
                var twice = mine.ByKey[member.Key].Count > 1;
                var also = twice ? ", whose name two members share" : "";
                // the same member: same block kind and owner, same sections and names, same data types all the way down
                bool Same(XElement r) => !twice && Index(r).Owner == mine.Owner && Only(r, member.Key)?.Chain == member.Chain;
                bool There(XElement r) => Index(r).ByKey.ContainsKey(member.Key);
                // array element comments: no source holds them, in any language (seen live on V20)
                foreach (var element in Children(member.Element, "Subelement"))
                {
                    var index = (string)element.Attribute("Path");
                    foreach (var text in Children(Children(element, "Comment"), "MultiLanguageText"))
                    {
                        var lang = (string)text.Attribute("Lang") ?? "";
                        var what = "the comment of " + member.Shown + "[" + index + "] (" + lang + ")" + also;
                        if (twice && (text.Value == "" || !said.Add(what))) continue;
                        yield return new Slot
                        {
                            What = what, Value = text.Value, SourceValue = "",
                            Applies = There, Certain = Same,
                            Locate = (r, create) => Only(r, member.Key) is Entry o ? ElementComment(o, index, lang, create) : null,
                        };
                    }
                }
                foreach (var text in Children(Children(member.Element, "Comment"), "MultiLanguageText"))
                {
                    var lang = (string)text.Attribute("Lang") ?? "";
                    // an instance DB's source holds no member comment; any other source holds the editing language's
                    if (!mine.Instance && culture != null && lang == culture) continue;
                    var what = "the comment of " + member.Shown + " (" + lang + ")" + also;
                    if (twice && (text.Value == "" || !said.Add(what))) continue;
                    yield return new Slot
                    {
                        What = what, Value = text.Value, SourceValue = "",
                        NeedsCulture = !mine.Instance,
                        // an instance DB made another kind of block: its comment in the editing language is the source's now
                        Applies = r => There(r) && (!mine.Instance || Index(r).Instance || culture == null || lang != culture),
                        Certain = Same,
                        Locate = (r, create) => Only(r, member.Key) is Entry o ? MemberComment(o.Element, lang, create) : null,
                    };
                }
            }
        }

        static string Language(XElement unit) => unit.Element("AttributeList")?.Element("ProgrammingLanguage")?.Value;

        /// <summary>
        /// For each network before the import, the network of the other export it certainly is. Its code, its
        /// editing-language title or its editing-language comment (unique on both sides) names it, and no key speaks
        /// against it: none names another network for it or it for another network, and none it differs in still
        /// holds its old value on another network (or the pick's value on another old one), even a value several
        /// networks share. Null when rung cannot tell (evidence that disagrees, or none that matches, also for
        /// an STL block's only network): its texts are reported, never guessed. An SCL block's only network is the
        /// only network after it: an SCL source holds none of its texts, so there is nothing to tell it by.
        /// </summary>
        static XElement[] Match(List<XElement> mine, List<XElement> other, string culture)
        {
            var result = new XElement[mine.Count];
            if (mine.Count == 1 && other.Count == 1 && Language(mine[0]) == "SCL" && Language(other[0]) == "SCL") { result[0] = other[0]; return result; }
            var keys = new List<Func<XElement, string>> { Cached(CodeKey) };
            if (culture != null)
            {
                keys.Add(Cached(u => TextKey(u, "Title", culture)));
                keys.Add(Cached(u => TextKey(u, "Comment", culture)));
            }
            var unique = keys.Select(key => Unique(mine, other, key)).ToList();
            (string, string) Texts(XElement u) => culture == null ? (null, null) : (keys[1](u), keys[2](u));
            var oldTexts = mine.ToLookup(Texts);
            var newTexts = other.ToLookup(Texts);
            for (var i = 0; i < mine.Count; i++)
            {
                var pick = unique.Select(u => u[i]).FirstOrDefault(u => u != null);
                if (pick == null) continue;
                // a key that names another network for this one, or this pick for another one, speaks against it
                if (!unique.All(u => (u[i] == null || u[i] == pick) && !u.Where((t, j) => j != i && t == pick).Any())) continue;
                // so does a key the two differ in when the old value is still on another network, or the pick's value
                // was on another old one: shared or not, that text went somewhere else (a copy, a swapped body)
                if (keys.Any(key => Moved(mine, other, mine[i], pick, key))) continue;
                // An exact copy can be the only code match after the original's body was edited.
                // If more networks now carry the same title and comment, neither one is certain.
                if (Language(pick) == "STL" && keys.All(key => key(mine[i]) == key(pick))
                    && newTexts[Texts(pick)].Count() > oldTexts[Texts(pick)].Count()) continue;
                result[i] = pick;
            }
            return result;
        }

        static bool Moved(List<XElement> mine, List<XElement> other, XElement unit, XElement pick, Func<XElement, string> key)
        {
            string was = key(unit), now = key(pick);
            if (was == now) return false;
            return (was != null && other.Any(u => u != pick && key(u) == was)) || (now != null && mine.Any(u => u != unit && key(u) == now));
        }

        static Func<XElement, string> Cached(Func<XElement, string> key)
        {
            var seen = new Dictionary<XElement, string>();
            return u => seen.TryGetValue(u, out var k) ? k : seen[u] = key(u);
        }

        /// <summary>For each of mine, the one of other with the same key, when the key is unique on both sides.</summary>
        static XElement[] Unique(List<XElement> mine, List<XElement> other, Func<XElement, string> key)
        {
            var theirs = other.GroupBy(key).Where(g => g.Key != null && g.Count() == 1).ToDictionary(g => g.Key, g => g.First());
            var ours = new HashSet<string>(mine.GroupBy(key).Where(g => g.Key != null && g.Count() == 1).Select(g => g.Key));
            return mine.Select(u => key(u) is string k && ours.Contains(k) && theirs.TryGetValue(k, out var t) ? t : null).ToArray();
        }

        static string CodeKey(XElement unit)
        {
            var source = unit.Element("AttributeList")?.Element("NetworkSource");
            if (source == null || !source.HasElements) return null;
            var copy = new XElement(source);
            foreach (var a in copy.DescendantsAndSelf().Attributes("UId").ToList()) a.Remove();
            return copy.ToString(SaveOptions.DisableFormatting);
        }

        static string TextKey(XElement unit, string composition, string culture)
        {
            var title = unit.Element("ObjectList")?.Elements("MultilingualText").FirstOrDefault(t => (string)t.Attribute("CompositionName") == composition);
            var text = title == null ? null : Items(title).FirstOrDefault(i => i.Element("AttributeList")?.Element("Culture")?.Value == culture)?.Element("AttributeList")?.Element("Text")?.Value;
            return string.IsNullOrWhiteSpace(text) ? null : text;
        }

        static IEnumerable<XElement> Units(XElement owner) =>
            owner.Element("ObjectList")?.Elements("SW.Blocks.CompileUnit") ?? Enumerable.Empty<XElement>();

        static IEnumerable<Slot> TextSlots(XElement owner, Func<XElement, XElement> find, string where, Func<string, bool> carried, bool needsCulture)
        {
            foreach (var text in owner.Element("ObjectList")?.Elements("MultilingualText") ?? Enumerable.Empty<XElement>())
            {
                var composition = (string)text.Attribute("CompositionName");
                foreach (var item in Items(text))
                {
                    var culture = item.Element("AttributeList")?.Element("Culture")?.Value;
                    if (culture == null || carried(culture)) continue;
                    yield return new Slot
                    {
                        What = "the " + where + (composition ?? "text").ToLowerInvariant() + " (" + culture + ")",
                        Value = item.Element("AttributeList")?.Element("Text")?.Value ?? "", SourceValue = "",
                        NeedsCulture = needsCulture,
                        Locate = (r, create) =>
                        {
                            var other = find(r)?.Element("ObjectList")?.Elements("MultilingualText").FirstOrDefault(t => (string)t.Attribute("CompositionName") == composition);
                            var same = other == null ? null : Items(other).FirstOrDefault(i => i.Element("AttributeList")?.Element("Culture")?.Value == culture);
                            return same?.Element("AttributeList")?.Element("Text");
                        },
                    };
                }
            }
        }

        static IEnumerable<XElement> Items(XElement text) =>
            text.Element("ObjectList")?.Elements("MultilingualTextItem") ?? Enumerable.Empty<XElement>();

        static XElement Setting(XElement root, string name, bool create)
        {
            var list = root.Element("AttributeList");
            var element = list?.Element(name);
            if (element != null || !create || list == null) return element;
            element = new XElement(name);
            // SimaticML lists a block's attributes in alphabetical order
            var previous = list.Elements().LastOrDefault(e => string.CompareOrdinal(e.Name.LocalName, name) < 0);
            if (previous != null) previous.AddAfterSelf(element); else list.AddFirst(element);
            return element;
        }

        /// <summary>An interface member: its key (escaped sections and names), its name as shown, its data types from the top down.</summary>
        sealed class Entry
        {
            public string Key, Shown, Chain;
            public XElement Element;
            /// <summary>Its array elements by path, kept up to date when one is added.</summary>
            public Dictionary<string, XElement> Elements;
        }

        sealed class MemberIndex
        {
            public readonly List<Entry> All = new List<Entry>();
            public readonly Dictionary<string, List<Entry>> ByKey = new Dictionary<string, List<Entry>>(StringComparer.Ordinal);
            /// <summary>Block kind and what it is an instance of: members of another owner are other members.</summary>
            public string Owner;
            public bool Instance;
        }

        /// <summary>Built once per document: a merge looks members up per comment (a 10,000-member DB was quadratic).</summary>
        static readonly ConditionalWeakTable<XElement, MemberIndex> Indexes = new ConditionalWeakTable<XElement, MemberIndex>();

        static MemberIndex Index(XElement root) => Indexes.GetValue(root, r =>
        {
            var attributes = r.Element("AttributeList");
            var index = new MemberIndex
            {
                Instance = r.Name.LocalName == "SW.Blocks.InstanceDB",
                Owner = r.Name.LocalName + "|" + attributes?.Element("InstanceOfName")?.Value + "|" + attributes?.Element("InstanceOfType")?.Value,
            };
            foreach (var section in Children(Children(attributes?.Element("Interface"), "Sections"), "Section"))
                Walk(index, section, "/" + Uri.EscapeDataString((string)section.Attribute("Name") ?? ""), "", "");
            return index;
        });

        static IEnumerable<XElement> Children(XElement parent, string name) => parent?.Elements().Where(e => e.Name.LocalName == name) ?? Enumerable.Empty<XElement>();
        static IEnumerable<XElement> Children(IEnumerable<XElement> parents, string name) => parents.SelectMany(p => Children(p, name));

        // the key as StartValues builds it: a member's own Sections (a multi-instance, a system type) are part of it
        static void Walk(MemberIndex index, XElement parent, string key, string shown, string chain)
        {
            foreach (var member in Children(parent, "Member"))
            {
                var name = (string)member.Attribute("Name") ?? "";
                var version = (string)member.Attribute("Version");
                var entry = new Entry
                {
                    Key = key + "/" + Uri.EscapeDataString(name),
                    Shown = (shown.Length == 0 ? "" : shown + ".") + (name.IndexOfAny(new[] { '.', '[', ']', '"' }) < 0 ? name : "\"" + name.Replace("\"", "\"\"") + "\""),
                    Chain = chain + "/" + (string)member.Attribute("Datatype") + (version == null ? "" : ":" + version),
                    Element = member,
                    Elements = new Dictionary<string, XElement>(StringComparer.Ordinal),
                };
                foreach (var element in Children(member, "Subelement"))
                {
                    var path = (string)element.Attribute("Path") ?? "";
                    if (!entry.Elements.ContainsKey(path)) entry.Elements[path] = element;
                }
                index.All.Add(entry);
                if (!index.ByKey.TryGetValue(entry.Key, out var same)) index.ByKey[entry.Key] = same = new List<Entry>();
                same.Add(entry);
                Walk(index, member, entry.Key, entry.Shown, entry.Chain);
                foreach (var section in Children(Children(member, "Sections"), "Section"))
                    Walk(index, section, entry.Key + "/sections/" + Uri.EscapeDataString((string)section.Attribute("Name") ?? ""), entry.Shown, entry.Chain);
            }
        }

        /// <summary>The member with that key, when exactly one has it.</summary>
        static Entry Only(XElement root, string key) => Index(root).ByKey.TryGetValue(key, out var all) && all.Count == 1 ? all[0] : null;

        static XElement ElementComment(Entry member, string index, string lang, bool create)
        {
            var ns = member.Element.Name.Namespace;
            member.Elements.TryGetValue(index, out var element);
            var comment = element?.Element(ns + "Comment");
            var text = comment?.Elements(ns + "MultiLanguageText").FirstOrDefault(t => (string)t.Attribute("Lang") == lang);
            if (text != null || !create) return text;
            // the schema takes a member's and an element's children in any order
            if (element == null) member.Element.Add(member.Elements[index] = element = new XElement(ns + "Subelement", new XAttribute("Path", index)));
            if (comment == null) element.Add(comment = new XElement(ns + "Comment"));
            comment.Add(text = new XElement(ns + "MultiLanguageText", new XAttribute("Lang", lang)));
            return text;
        }

        static XElement MemberComment(XElement member, string lang, bool create)
        {
            var ns = member.Name.Namespace;
            var comment = member.Element(ns + "Comment");
            var text = comment?.Elements(ns + "MultiLanguageText").FirstOrDefault(t => (string)t.Attribute("Lang") == lang);
            if (text != null || !create) return text;
            if (comment == null)
            {
                comment = new XElement(ns + "Comment");
                var attributes = member.Element(ns + "AttributeList");
                if (attributes != null) attributes.AddAfterSelf(comment); else member.AddFirst(comment);
            }
            text = new XElement(ns + "MultiLanguageText", new XAttribute("Lang", lang));
            comment.Add(text);
            return text;
        }
    }
}
