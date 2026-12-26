import { memo, type ReactNode } from "react";
import { createLowlight, type LanguageFn } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import nginx from "highlight.js/lib/languages/nginx";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const env: LanguageFn = (hljs) => {
  const variable = { scope: "variable", match: /\$(?:\{[\w.-]+\}|[A-Za-z_]\w*)/ };
  return {
    contains: [
      hljs.HASH_COMMENT_MODE,
      {
        match: [/^[ \t]*(?:export[ \t]+)?/, /[\w.-]+/, /[ \t]*=/],
        scope: { 2: "attr", 3: "operator" },
        starts: {
          end: /$/,
          contains: [
            hljs.HASH_COMMENT_MODE,
            { scope: "string", begin: /"/, end: /"/, contains: [hljs.BACKSLASH_ESCAPE, variable] },
            { scope: "string", begin: /'/, end: /'/ },
            variable,
            { scope: "string", match: /[^\s"'#$]+/ },
          ],
        },
      },
    ],
  };
};

const openssh: LanguageFn = (hljs) => ({
  case_insensitive: true,
  contains: [
    hljs.HASH_COMMENT_MODE,
    { scope: "section", match: /^\s*(?:Host|Match)\b/ },
    { scope: "attr", match: /^\s*[A-Za-z][A-Za-z\d]+(?=[\t =])/ },
    hljs.QUOTE_STRING_MODE,
    { scope: "number", match: /\b\d+\b/ },
    { scope: "literal", match: /\b(?:yes|no|auto)\b/ },
    { scope: "variable", match: /%[A-Za-z%]|\$\{[\w]+\}/ },
  ],
});

const log: LanguageFn = () => ({
  case_insensitive: true,
  contains: [
    { scope: "deletion", match: /\b(?:fatal|error|critical|panic)\b/ },
    { scope: "number", match: /\bwarn(?:ing)?\b/ },
    { scope: "built_in", match: /\b(?:info|notice|success)\b/ },
    { scope: "comment", match: /\b(?:debug|trace)\b/ },
    { scope: "attr", match: /\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?Z?)?/ },
  ],
});

const highlighter = createLowlight({
  bash, css, diff, dockerfile, env, go, ini, javascript, json, log, makefile, markdown, nginx, openssh,
  powershell, python, rust, sql, typescript, xml, yaml,
});
highlighter.registerAlias("json", ["jsonl", "ndjson"]);
type CodeNode = ReturnType<typeof highlighter.highlight>["children"][number];

function renderCode(nodes: CodeNode[]): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    return (
      <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
        {renderCode(node.children)}
      </span>
    );
  });
}

// Large buffers stay native text so typing and scrolling never create thousands of spans.
export const MAX_HIGHLIGHT_LENGTH = 64 * 1024;

export const FileSyntax = memo(function FileSyntax({ language, text }: { language: string; text: string }) {
  const grammar = language === "toml" ? "ini" : language;
  if (text.length > MAX_HIGHLIGHT_LENGTH || !highlighter.registered(grammar)) return text;
  return renderCode(highlighter.highlight(grammar, text).children);
});
