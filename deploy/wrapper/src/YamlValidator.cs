using System;

namespace DshInstaller
{
    /// <summary>
    /// 安装器内部的轻量 YAML 语法校验器。
    ///
    /// 安装前必须先在内存中校验合并后的 cordis.patch.yml；非法时不做任何写入。
    /// 这里不实现完整 YAML 解析器，只做一组保守的语法检查：宁可放过冷门写法，
    /// 也绝不拒绝合法文件，但常见的错误（未闭合引号/流式括号、制表符缩进、
    /// 缺少冒号、纯量值中的冒号空格、重复的块标记）都会被明确拦下。
    /// </summary>
    internal static class YamlValidator
    {
        public static void Validate(string text, string label)
        {
            string source = text ?? string.Empty;
            if (source.Length > 0 && source[0] == '\uFEFF')
            {
                source = source.Substring(1);
            }

            if (source.Trim().Length == 0)
            {
                return;
            }

            string[] lines = source.Split('\n');
            int flowDepth = 0;
            char flowQuote = '\0';
            char pendingQuote = '\0';
            int pendingQuoteLine = 0;
            int blockScalarIndent = -1;
            int lastContentIndent = -1;
            bool sawContent = false;
            char rootKind = '\0';

            for (int index = 0; index < lines.Length; index++)
            {
                string line = lines[index];
                if (line.Length > 0 && line[line.Length - 1] == '\r')
                {
                    line = line.Substring(0, line.Length - 1);
                }

                int lineNumber = index + 1;

                if (pendingQuote != '\0')
                {
                    int closeIndex;
                    if (!ScanQuotedContinuation(line, pendingQuote, out closeIndex))
                    {
                        continue;
                    }

                    string rest = line.Substring(closeIndex);
                    if (!IsBlankOrComment(rest))
                    {
                        throw Error(label, lineNumber, "引号标量结束后还有多余内容");
                    }

                    pendingQuote = '\0';
                    sawContent = true;
                    lastContentIndent = CountIndent(line, lineNumber, label);
                    continue;
                }

                if (flowDepth > 0 || flowQuote != '\0')
                {
                    ScanFlowLine(line, ref flowDepth, ref flowQuote, label, lineNumber);
                    continue;
                }

                if (blockScalarIndent >= 0)
                {
                    if (line.Trim().Length == 0)
                    {
                        continue;
                    }

                    int blockIndent = CountLeadingSpaces(line);
                    if (blockIndent > blockScalarIndent)
                    {
                        continue;
                    }

                    blockScalarIndent = -1;
                }

                if (line.Trim().Length == 0 || line.TrimStart(' ', '\t')[0] == '#')
                {
                    continue;
                }

                int indent = CountIndent(line, lineNumber, label);
                string content = line.Substring(indent);

                if (content == "---" || content == "..." || content[0] == '%')
                {
                    sawContent = true;
                    lastContentIndent = -1;
                    if (content == "---" || content == "...")
                    {
                        rootKind = '\0';
                    }

                    continue;
                }

                string node = content;
                bool hadDash = false;
                while (node.Length > 0 && node[0] == '-')
                {
                    if (node.Length == 1)
                    {
                        node = string.Empty;
                        hadDash = true;
                        break;
                    }

                    if (node[1] != ' ' && node[1] != '\t')
                    {
                        break;
                    }

                    hadDash = true;
                    int position = 1;
                    while (position < node.Length && (node[position] == ' ' || node[position] == '\t'))
                    {
                        position++;
                    }

                    node = node.Substring(position);
                }

                if (node.Length == 0)
                {
                    sawContent = true;
                    lastContentIndent = indent;
                    continue;
                }

                int colonIndex;
                bool hasMappingColon = TryFindMappingColon(node, out colonIndex);

                char nodeKind = hadDash ? 'S' : (hasMappingColon ? 'M' : 'P');
                if (indent == 0)
                {
                    if (rootKind == '\0')
                    {
                        rootKind = nodeKind;
                    }
                    else if (rootKind != nodeKind)
                    {
                        throw Error(label, lineNumber, "顶层节点结构不一致（映射与序列不能混用）");
                    }
                }

                if (!hasMappingColon)
                {
                    if (node[0] == '\'' || node[0] == '"')
                    {
                        int closeIndex;
                        if (!ScanQuoted(node, 0, out closeIndex))
                        {
                            throw Error(label, lineNumber, "引号未闭合");
                        }

                        if (!IsBlankOrComment(node.Substring(closeIndex)))
                        {
                            throw Error(label, lineNumber, "引号标量结束后还有多余内容");
                        }

                        sawContent = true;
                        lastContentIndent = indent;
                        continue;
                    }

                    if (node[0] == '[' || node[0] == '{')
                    {
                        ScanFlowLine(node, ref flowDepth, ref flowQuote, label, lineNumber);
                        sawContent = true;
                        lastContentIndent = indent;
                        continue;
                    }

                    if (hadDash)
                    {
                        sawContent = true;
                        lastContentIndent = indent;
                        continue;
                    }

                    if (!sawContent)
                    {
                        // 根节点为纯量文档：语法合法。
                        sawContent = true;
                        lastContentIndent = indent;
                        continue;
                    }

                    if (indent > lastContentIndent)
                    {
                        // 上一行纯量值的多行延续。
                        lastContentIndent = indent;
                        continue;
                    }

                    throw Error(label, lineNumber, "缺少映射冒号");
                }

                string key = node.Substring(0, colonIndex);
                if (key.Trim().Length == 0)
                {
                    throw Error(label, lineNumber, "映射键为空");
                }

                string value = node.Substring(colonIndex + 1).TrimStart(' ', '\t');
                ValidateValue(value, indent, lineNumber, label, ref flowDepth, ref flowQuote, ref blockScalarIndent, ref pendingQuote, ref pendingQuoteLine);
                sawContent = true;
                lastContentIndent = indent;
            }

            if (pendingQuote != '\0')
            {
                throw Error(label, pendingQuoteLine, "引号未闭合");
            }

            if (flowQuote != '\0')
            {
                throw Error(label, lines.Length, "引号未闭合");
            }

            if (flowDepth > 0)
            {
                throw Error(label, lines.Length, "流式集合的 ] 或 } 没有闭合");
            }
        }

        private static void ValidateValue(
            string value,
            int indent,
            int lineNumber,
            string label,
            ref int flowDepth,
            ref char flowQuote,
            ref int blockScalarIndent,
            ref char pendingQuote,
            ref int pendingQuoteLine)
        {
            if (value.Length == 0)
            {
                return;
            }

            char first = value[0];

            if (first == '|' || first == '>')
            {
                int position = 1;
                while (position < value.Length && (value[position] == '+' || value[position] == '-' || (value[position] >= '0' && value[position] <= '9')))
                {
                    position++;
                }

                while (position < value.Length && (value[position] == ' ' || value[position] == '\t'))
                {
                    position++;
                }

                if (position < value.Length && value[position] != '#')
                {
                    throw Error(label, lineNumber, "块标量指示符无效");
                }

                blockScalarIndent = indent;
                return;
            }

            if (first == '\'' || first == '"')
            {
                int closeIndex;
                if (!ScanQuoted(value, 0, out closeIndex))
                {
                    pendingQuote = first;
                    pendingQuoteLine = lineNumber;
                    return;
                }

                if (!IsBlankOrComment(value.Substring(closeIndex)))
                {
                    throw Error(label, lineNumber, "引号标量结束后还有多余内容");
                }

                return;
            }

            if (first == '[' || first == '{')
            {
                ScanFlowLine(value, ref flowDepth, ref flowQuote, label, lineNumber);
                return;
            }

            if (first == '@' || first == '\u0060')
            {
                throw Error(label, lineNumber, "纯量值不能以保留字符开头");
            }

            for (int index = 0; index < value.Length - 1; index++)
            {
                if (value[index] == ':' && (value[index + 1] == ' ' || value[index + 1] == '\t'))
                {
                    throw Error(label, lineNumber, "纯量值中不能包含冒号加空格");
                }
            }
        }

        private static bool TryFindMappingColon(string node, out int colonIndex)
        {
            colonIndex = -1;

            if (node[0] == '\'' || node[0] == '"')
            {
                int closeIndex;
                if (!ScanQuoted(node, 0, out closeIndex))
                {
                    return false;
                }

                int position = closeIndex;
                while (position < node.Length && (node[position] == ' ' || node[position] == '\t'))
                {
                    position++;
                }

                if (position < node.Length && node[position] == ':')
                {
                    colonIndex = position;
                    return true;
                }

                return false;
            }

            int depth = 0;
            int index = 0;
            while (index < node.Length)
            {
                char current = node[index];
                if (current == '[' || current == '{')
                {
                    depth++;
                }
                else if (current == ']' || current == '}')
                {
                    if (depth > 0)
                    {
                        depth--;
                    }
                }
                else if (current == ':' && depth == 0 && (index + 1 == node.Length || node[index + 1] == ' ' || node[index + 1] == '\t'))
                {
                    colonIndex = index;
                    return true;
                }

                index++;
            }

            return false;
        }

        private static void ScanFlowLine(string line, ref int depth, ref char openQuote, string label, int lineNumber)
        {
            int index = 0;
            while (index < line.Length)
            {
                char current = line[index];
                if (openQuote != '\0')
                {
                    if (openQuote == '"' && current == '\\')
                    {
                        index += 2;
                        continue;
                    }

                    if (current == openQuote)
                    {
                        if (openQuote == '\'' && index + 1 < line.Length && line[index + 1] == '\'')
                        {
                            index += 2;
                            continue;
                        }

                        openQuote = '\0';
                    }

                    index++;
                    continue;
                }

                if (current == '#' && (index == 0 || line[index - 1] == ' ' || line[index - 1] == '\t'))
                {
                    return;
                }

                if ((current == '\'' || current == '"') && IsFlowTokenStart(line, index))
                {
                    openQuote = current;
                    index++;
                    continue;
                }

                if (current == '[' || current == '{')
                {
                    depth++;
                }
                else if (current == ']' || current == '}')
                {
                    depth--;
                    if (depth < 0)
                    {
                        throw Error(label, lineNumber, "多余的右括号");
                    }
                }

                index++;
            }
        }

        private static bool IsFlowTokenStart(string line, int index)
        {
            int position = index - 1;
            while (position >= 0 && (line[position] == ' ' || line[position] == '\t'))
            {
                position--;
            }

            if (position < 0)
            {
                return true;
            }

            char previous = line[position];
            return previous == '[' || previous == '{' || previous == ',' || previous == ':';
        }

        private static bool ScanQuoted(string text, int start, out int nextIndex)
        {
            char quote = text[start];
            int index = start + 1;
            while (index < text.Length)
            {
                char current = text[index];
                if (quote == '"' && current == '\\')
                {
                    index += 2;
                    continue;
                }

                if (current == quote)
                {
                    if (quote == '\'' && index + 1 < text.Length && text[index + 1] == '\'')
                    {
                        index += 2;
                        continue;
                    }

                    nextIndex = index + 1;
                    return true;
                }

                index++;
            }

            nextIndex = text.Length;
            return false;
        }

        private static bool ScanQuotedContinuation(string line, char quote, out int nextIndex)
        {
            int index = 0;
            while (index < line.Length)
            {
                char current = line[index];
                if (quote == '"' && current == '\\')
                {
                    index += 2;
                    continue;
                }

                if (current == quote)
                {
                    if (quote == '\'' && index + 1 < line.Length && line[index + 1] == '\'')
                    {
                        index += 2;
                        continue;
                    }

                    nextIndex = index + 1;
                    return true;
                }

                index++;
            }

            nextIndex = line.Length;
            return false;
        }

        private static bool IsBlankOrComment(string text)
        {
            string trimmed = text.TrimStart(' ', '\t');
            return trimmed.Length == 0 || trimmed[0] == '#';
        }

        private static int CountIndent(string line, int lineNumber, string label)
        {
            int index = 0;
            while (index < line.Length && (line[index] == ' ' || line[index] == '\t'))
            {
                if (line[index] == '\t')
                {
                    throw Error(label, lineNumber, "缩进中不能使用制表符");
                }

                index++;
            }

            return index;
        }

        private static int CountLeadingSpaces(string line)
        {
            int index = 0;
            while (index < line.Length && line[index] == ' ')
            {
                index++;
            }

            return index;
        }

        private static WrapperException Error(string label, int lineNumber, string reason)
        {
            return new WrapperException(
                5,
                string.Format("{0} 不是合法 YAML（第 {1} 行）：{2}", label, lineNumber, reason));
        }
    }
}
