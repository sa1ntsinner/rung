// SPDX-License-Identifier: BUSL-1.1
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;

namespace Rung.Bridge.Core
{
    /// <summary>
    /// Which nested start values an SCL/DB/UDT/STL source carries. TIA Portal V20 writes struct, array, UDT and
    /// system-FB initialisers (the last two positionally: <c>((), T#750MS, ())</c>) and a DB's values in its BEGIN
    /// section, but leaves out the initialiser of a multi-instance of a user FB and per-element values of an array of
    /// structs (probed live). A source carries a member's values when every value TIA Portal holds under that member
    /// matches the named member or the next positional value in XML traversal order, since positional
    /// initialisers have no member names.
    /// </summary>
    public static class SourceStartValues
    {
        /// <summary>Top-level members whose nested start values the text leaves out or gives other values (export: keep XML).</summary>
        public static IReadOnlyList<string> NotCarried(IReadOnlyDictionary<string, StartValues.Entry> values, string text)
        {
            return Missing(values, text, compareValues: true);
        }

        /// <summary>Top-level members whose nested initialisers are missing from the edited text.</summary>
        public static IReadOnlyList<string> Omitted(IReadOnlyDictionary<string, StartValues.Entry> values, string text)
        {
            return Missing(values, text, compareValues: false);
        }

        static IReadOnlyList<string> Missing(IReadOnlyDictionary<string, StartValues.Entry> values, string text, bool compareValues)
        {
            var paths = ReadPaths(text);
            if (paths != null) foreach (var list in paths.Values) list.Reverse();
            return Nested(values).Where(group =>
            {
                if (paths == null) return true;
                foreach (var entry in group)
                {
                    // Prefer the named member. A positional initialiser has only its containing path.
                    var path = entry.Member;
                    while (true)
                    {
                        if (paths.TryGetValue(path, out var given))
                        {
                            var i = given.Count - 1;
                            if (i >= 0 && (!compareValues || Same(given[i], entry))) { given.RemoveAt(i); break; }
                        }
                        var parent = Parent(path);
                        if (parent == null) return true;
                        path = parent;
                    }
                }
                return false;
            }).Select(g => g.Key).ToList();
        }

        static string Parent(string path)
        {
            var quoted = false;
            for (var i = path.Length - 1; i >= 0; i--)
            {
                if (path[i] == '"') quoted = !quoted;
                else if (!quoted && (path[i] == '.' || path[i] == '[')) return path.Substring(0, i);
            }
            return null;
        }

        /// <summary>
        /// Top-level members for which the edited text gives fewer values than the text TIA Portal last exported
        /// (for a block TIA Portal holds uncompiled and so cannot export); a member the edit removes is not counted.
        /// Null when the old text cannot be read: nothing can be checked then.
        /// </summary>
        public static IReadOnlyList<string> Dropped(string before, string after)
        {
            var old = ReadPaths(before);
            if (old == null) return null;
            var now = ReadPaths(after);
            var remaining = now == null ? null : new HashSet<string>(now.Keys.Select(Top), StringComparer.OrdinalIgnoreCase);
            return old.Where(o => o.Value.Count > 0 && (now == null || remaining.Contains(Top(o.Key))
                    && (!now.TryGetValue(o.Key, out var given) || given.Count < o.Value.Count)))
                .Select(o => Top(o.Key)).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.Ordinal).ToList();
        }

        static IEnumerable<IGrouping<string, StartValues.Entry>> Nested(IReadOnlyDictionary<string, StartValues.Entry> values) =>
            values.Values.Where(v => v.Nested).GroupBy(v => Top(v.Member), StringComparer.OrdinalIgnoreCase).OrderBy(g => g.Key, StringComparer.Ordinal);

        /// <summary>First segment of a member path as StartValues.Read writes it ("a.b", "\"x.y\".c", "arr[1]").</summary>
        public static string Top(string member)
        {
            if (member.StartsWith("\"", StringComparison.Ordinal))
            {
                var sb = new StringBuilder();
                for (var i = 1; i < member.Length; i++)
                {
                    if (member[i] == '"' && i + 1 < member.Length && member[i + 1] == '"') { sb.Append('"'); i++; }
                    else if (member[i] == '"') break;
                    else sb.Append(member[i]);
                }
                return sb.ToString();
            }
            var end = member.IndexOfAny(new[] { '.', '[', ' ' });
            return end < 0 ? member : member.Substring(0, end);
        }

        static bool Same(string leaf, StartValues.Entry e)
        {
            if (e.Constant != null)
            {
                var name = leaf.StartsWith("#", StringComparison.Ordinal) ? leaf.Substring(1) : leaf;
                if (name.Length >= 2 && name[0] == '"' && name[name.Length - 1] == '"')
                    name = name.Substring(1, name.Length - 2);
                return string.Equals(e.Constant, name, StringComparison.OrdinalIgnoreCase);
            }
            leaf = Normal(leaf);
            var want = Normal(e.Literal ?? "");
            if (leaf == want) return true;
            leaf = Number(leaf);
            want = Number(want);
            if (leaf == want) return true;
            // Only floating-point members can use floating-point equality: adjacent LINTs can round to the same double.
            var type = e.DataType.Split('/').Last();
            return (type.Equals("Real", StringComparison.OrdinalIgnoreCase) || type.Equals("LReal", StringComparison.OrdinalIgnoreCase)
                || type.EndsWith(" of Real", StringComparison.OrdinalIgnoreCase) || type.EndsWith(" of LReal", StringComparison.OrdinalIgnoreCase))
                && double.TryParse(leaf, NumberStyles.Float, CultureInfo.InvariantCulture, out var a)
                && double.TryParse(want, NumberStyles.Float, CultureInfo.InvariantCulture, out var b) && a == b;
        }

        static string Normal(string v)
        {
            v = v.Trim();
            var quote = v.IndexOf('\'');
            if (quote >= 0) return v.Substring(0, quote).ToUpperInvariant() + v.Substring(quote);
            return new string(v.Where(c => !char.IsWhiteSpace(c)).ToArray()).ToUpperInvariant();
        }

        // REAL#1.5 → 1.5: a numeric type prefix (time and date literals keep theirs)
        static string Number(string v)
        {
            var hash = v.IndexOf('#');
            if (hash <= 0) return v;
            var prefix = v.Substring(0, hash);
            return new[] { "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "REAL", "LREAL" }.Contains(prefix) ? v.Substring(hash + 1) : v;
        }

        // ---------------------------------------------------------------- reading the text

        enum K { Word, Quoted, Str, Assign, Punct }
        sealed class Tok
        {
            public K Kind;
            public string Text;
            public string PathText => Kind == K.Quoted && Text.IndexOfAny(new[] { '.', '[', ']', '"' }) >= 0
                ? "\"" + Text.Replace("\"", "\"\"") + "\"" : Text;
            public bool Is(string punct) => Kind == K.Punct && Text == punct;
            public bool IsWord(string w) => Kind == K.Word && string.Equals(Text, w, StringComparison.OrdinalIgnoreCase);
        }
        sealed class Unreadable : Exception { }

        /// <summary>Values the text gives each top-level member (declaration initialisers, DB BEGIN values); null when it cannot be read.</summary>
        public static Dictionary<string, List<string>> Leaves(string text)
        {
            return ReadPaths(text)?.GroupBy(p => Top(p.Key), StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.SelectMany(p => p.Value).ToList(), StringComparer.OrdinalIgnoreCase);
        }

        static Dictionary<string, List<string>> ReadPaths(string text)
        {
            try
            {
                var toks = Tokens(text);
                var leaves = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
                var p = new Parser { T = toks, Leaves = leaves };
                var dataBlock = toks.Count > 0 && toks[0].IsWord("DATA_BLOCK");
                while (p.I < toks.Count)
                {
                    var t = toks[p.I];
                    if (t.Kind == K.Word && (t.Text.Equals("VAR", StringComparison.OrdinalIgnoreCase) || t.Text.StartsWith("VAR_", StringComparison.OrdinalIgnoreCase)))
                    {
                        p.I++;
                        while (p.Peek(K.Word) && new[] { "RETAIN", "NON_RETAIN", "CONSTANT", "DB_SPECIFIC" }.Contains(p.Cur.Text.ToUpperInvariant())) p.I++;
                        p.Decls(null, "END_VAR");
                    }
                    else if (t.IsWord("STRUCT")) { p.I++; p.Decls(null, "END_STRUCT"); }
                    else if (t.IsWord("BEGIN"))
                    {
                        if (!dataBlock) break;
                        p.I++;
                        p.Assignments();
                    }
                    else if (t.Is("{")) p.SkipBraces();
                    else p.I++;
                }
                return leaves;
            }
            catch (Unreadable) { return null; }
            catch (ArgumentOutOfRangeException) { return null; }
        }

        sealed class Parser
        {
            public List<Tok> T;
            public int I;
            public Dictionary<string, List<string>> Leaves;
            public Tok Cur => I < T.Count ? T[I] : throw new Unreadable();
            public bool Peek(K kind) => I < T.Count && T[I].Kind == kind;

            void Add(string top, string value = null)
            {
                if (!Leaves.TryGetValue(top, out var list)) Leaves[top] = list = new List<string>();
                if (value != null) list.Add(value);
            }

            public void SkipBraces()
            {
                var depth = 0;
                do
                {
                    if (Cur.Is("{")) depth++;
                    else if (Cur.Is("}")) depth--;
                    I++;
                } while (depth > 0);
            }

            /// <summary>name[, name] {attrs} : type [:= init] ; … up to the end keyword (consumed).</summary>
            public void Decls(string top, string end)
            {
                while (!Cur.IsWord(end))
                {
                    var names = new List<string>();
                    while (true)
                    {
                        if (Cur.Kind != K.Word && Cur.Kind != K.Quoted) throw new Unreadable();
                        names.Add(top == null ? Cur.PathText : top + "." + Cur.PathText);
                        I++;
                        while (Cur.Is("{")) SkipBraces();
                        if (Cur.Is(",")) { I++; continue; }
                        break;
                    }
                    if (!Cur.Is(":")) throw new Unreadable();
                    I++;
                    Type(names[0]);
                    if (Cur.Kind == K.Assign)
                    {
                        I++;
                        var values = Element();
                        foreach (var n in names)
                            foreach (var value in values) Add(n + value.Path, value.Value);
                    }
                    else foreach (var n in names) Add(n);
                    if (!Cur.Is(";")) throw new Unreadable();
                    I++;
                }
                I++;
            }

            void Type(string owner)
            {
                if (Cur.IsWord("STRUCT")) { I++; Decls(owner, "END_STRUCT"); return; }
                if (Cur.IsWord("ARRAY"))
                {
                    I++;
                    Skip("[", "]");
                    if (!Cur.IsWord("OF")) throw new Unreadable();
                    I++;
                    Type(owner);
                    return;
                }
                var depth = 0;
                while (depth > 0 || !(Cur.Kind == K.Assign || Cur.Is(";")))
                {
                    if (Cur.Is("[") || Cur.Is("(")) depth++;
                    else if (Cur.Is("]") || Cur.Is(")")) depth--;
                    I++;
                }
            }

            void Skip(string open, string close)
            {
                if (!Cur.Is(open)) throw new Unreadable();
                var depth = 0;
                do
                {
                    if (Cur.Is(open)) depth++;
                    else if (Cur.Is(close)) depth--;
                    I++;
                } while (depth > 0);
            }

            /// <summary>A DB's BEGIN section: path := value; … up to END_DATA_BLOCK.</summary>
            public void Assignments()
            {
                while (!Cur.IsWord("END_DATA_BLOCK"))
                {
                    var first = Cur;
                    if (first.Kind != K.Word && first.Kind != K.Quoted) throw new Unreadable();
                    var path = new StringBuilder();
                    while (Cur.Kind != K.Assign) { path.Append(Cur.PathText); I++; }
                    I++;
                    foreach (var value in Element()) Add(path.ToString() + value.Path, value.Value);
                    if (!Cur.Is(";")) throw new Unreadable();
                    I++;
                }
            }

            /// <summary>The values of one initialiser: a scalar, (a := x, …), positional ((), x), [x, n(y)].</summary>
            List<(string Path, string Value)> Element(string path = "")
            {
                // name := element
                if ((Cur.Kind == K.Word || Cur.Kind == K.Quoted) && I + 1 < T.Count && T[I + 1].Kind == K.Assign)
                {
                    path += "." + Cur.PathText;
                    I += 2;
                }
                if (Cur.Is("(") || Cur.Is("["))
                {
                    var close = Cur.Is("(") ? ")" : "]";
                    I++;
                    var all = new List<(string, string)>();
                    while (!Cur.Is(close))
                    {
                        all.AddRange(Element(path));
                        if (Cur.Is(",")) I++;
                        else if (!Cur.Is(close)) throw new Unreadable();
                    }
                    I++;
                    return all;
                }
                // n(x): x repeated n times
                if (Cur.Kind == K.Word && I + 1 < T.Count && T[I + 1].Is("(") && int.TryParse(Cur.Text, NumberStyles.None, CultureInfo.InvariantCulture, out var n))
                {
                    I++;
                    var once = Element(path);
                    return Enumerable.Range(0, n).SelectMany(_ => once).ToList();
                }
                var sb = new StringBuilder();
                while (!(Cur.Is(",") || Cur.Is(")") || Cur.Is("]") || Cur.Is(";"))) { sb.Append(Cur.Kind == K.Quoted ? "\"" + Cur.Text + "\"" : Cur.Text); I++; }
                return sb.Length == 0 ? new List<(string, string)>() : new List<(string, string)> { (path, sb.ToString()) };
            }
        }

        static List<Tok> Tokens(string s)
        {
            var toks = new List<Tok>();
            var i = 0;
            while (i < s.Length)
            {
                var c = s[i];
                if (char.IsWhiteSpace(c)) { i++; continue; }
                if (c == '/' && i + 1 < s.Length && s[i + 1] == '/') { while (i < s.Length && s[i] != '\n') i++; continue; }
                if (c == '(' && i + 1 < s.Length && s[i + 1] == '*') { var e = s.IndexOf("*)", i + 2, StringComparison.Ordinal); i = e < 0 ? s.Length : e + 2; continue; }
                if (c == '/' && i + 1 < s.Length && s[i + 1] == '*') { var e = s.IndexOf("*/", i + 2, StringComparison.Ordinal); i = e < 0 ? s.Length : e + 2; continue; }
                if (c == '\'' || c == '"')
                {
                    var sb = new StringBuilder();
                    var j = i + 1;
                    for (; j < s.Length; j++)
                    {
                        if (s[j] == c && j + 1 < s.Length && s[j + 1] == c) { sb.Append(c); j++; continue; }
                        if (c == '\'' && s[j] == '$' && j + 1 < s.Length) { sb.Append(s[j]).Append(s[j + 1]); j++; continue; }
                        if (s[j] == c) break;
                        sb.Append(s[j]);
                    }
                    if (j >= s.Length) throw new Unreadable();
                    toks.Add(c == '"' ? new Tok { Kind = K.Quoted, Text = sb.ToString() } : new Tok { Kind = K.Str, Text = s.Substring(i, j + 1 - i) });
                    i = j + 1;
                    continue;
                }
                if (c == ':' && i + 1 < s.Length && s[i + 1] == '=') { toks.Add(new Tok { Kind = K.Assign, Text = ":=" }); i += 2; continue; }
                if (IsWord(c))
                {
                    var j = i;
                    // ':' belongs to a typed literal (DTL#1970-01-01-00:00:00, TOD#10:00:00), not to a declaration
                    while (j < s.Length && (IsWord(s[j]) || s[j] == ':' && s.IndexOf('#', i, j - i) >= 0 && !(j + 1 < s.Length && s[j + 1] == '='))) j++;
                    toks.Add(new Tok { Kind = K.Word, Text = s.Substring(i, j - i) });
                    i = j;
                    continue;
                }
                toks.Add(new Tok { Kind = K.Punct, Text = c.ToString() });
                i++;
            }
            return toks;
        }

        static bool IsWord(char c) => char.IsLetterOrDigit(c) || c == '_' || c == '#' || c == '.' || c == '-' || c == '+' || c == '%';
    }
}
