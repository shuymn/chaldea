import type { LanguageRegistration } from "shiki/core";

const roc: LanguageRegistration = {
  name: "roc",
  displayName: "Roc",
  scopeName: "source.roc",
  fileTypes: ["roc"],
  patterns: [
    { include: "#shebang" },
    { include: "#comment" },
    { include: "#strings" },
    { include: "#declarations" },
    { include: "#numbers" },
    { include: "#tuple-access" },
    { include: "#field-access" },
    { include: "#keywords" },
    { include: "#types" },
    { include: "#identifiers" },
    { include: "#operators" },
    { include: "#braces" },
    { include: "#punctuation" },
  ],
  repository: {
    shebang: {
      name: "comment.line.shebang.roc",
      match: String.raw`\A#!.*$`,
    },
    comment: {
      name: "comment.line.number-sign.roc",
      match: String.raw`#.*$`,
    },
    strings: {
      patterns: [
        { include: "#string-multiline" },
        { include: "#string-double" },
        { include: "#char" },
      ],
    },
    escape: {
      name: "constant.character.escape.roc",
      match: String.raw`\\(?:[nrt\\"'$]|u\([0-9A-Fa-f]{1,6}\))`,
    },
    interpolation: {
      begin: String.raw`\$\{`,
      beginCaptures: {
        0: { name: "punctuation.section.interpolation.begin.roc" },
      },
      end: String.raw`\}`,
      endCaptures: {
        0: { name: "punctuation.section.interpolation.end.roc" },
      },
      patterns: [{ include: "$self" }],
    },
    "string-multiline": {
      name: "string.quoted.other.multiline.roc",
      begin: String.raw`\\\\|"""`,
      beginCaptures: {
        0: { name: "punctuation.definition.string.begin.roc" },
      },
      end: "$",
      patterns: [{ include: "#escape" }, { include: "#interpolation" }],
    },
    "string-double": {
      name: "string.quoted.double.roc",
      begin: '"',
      beginCaptures: {
        0: { name: "punctuation.definition.string.begin.roc" },
      },
      end: '"|$',
      endCaptures: {
        0: { name: "punctuation.definition.string.end.roc" },
      },
      patterns: [{ include: "#escape" }, { include: "#interpolation" }],
    },
    char: {
      name: "string.quoted.single.roc",
      begin: "'",
      beginCaptures: {
        0: { name: "punctuation.definition.string.begin.roc" },
      },
      end: "'|$",
      endCaptures: {
        0: { name: "punctuation.definition.string.end.roc" },
      },
      patterns: [{ include: "#escape" }],
    },
    declarations: {
      patterns: [
        {
          match: String.raw`^\s*([a-z_][A-Za-z0-9_]*!?)\s*(:)(?![:=])(?=[^#|=\n]*(?:->|=>))`,
          captures: {
            1: { name: "entity.name.function.roc" },
            2: { name: "punctuation.separator.annotation.roc" },
          },
        },
        {
          match: String.raw`^\s*([a-z_][A-Za-z0-9_]*!?)\s*(=)(?![=>])(?=\s*\|(?!>))`,
          captures: {
            1: { name: "entity.name.function.roc" },
            2: { name: "keyword.operator.assignment.roc" },
          },
        },
      ],
    },
    numbers: {
      match: String.raw`(?<![A-Za-z0-9_$])(0[xX][0-9A-Fa-f_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][-+]?\d[\d_]*)?)(?:(\.)([A-Z][A-Za-z0-9_]*)|(u8|u16|u32|u64|u128|i8|i16|i32|i64|i128|f32|f64|dec)\b)?`,
      captures: {
        1: { name: "constant.numeric.roc" },
        2: { name: "punctuation.accessor.roc" },
        3: { name: "entity.name.type.numeric.roc" },
        4: { name: "entity.name.type.numeric.roc" },
      },
    },
    "tuple-access": {
      match: String.raw`(?<=[A-Za-z0-9_!)\]}])(\.)(\d+)\b`,
      captures: {
        1: { name: "punctuation.accessor.roc" },
        2: { name: "constant.numeric.index.roc" },
      },
    },
    "field-access": {
      patterns: [
        {
          match: String.raw`(?<!\.)(\.\??)([a-z_][A-Za-z0-9_]*!?)(?=\()`,
          captures: {
            1: { name: "punctuation.accessor.roc" },
            2: { name: "entity.name.function.method.roc" },
          },
        },
        {
          match: String.raw`(?<!\.)(\.\??)([a-z_][A-Za-z0-9_]*!?)`,
          captures: {
            1: { name: "punctuation.accessor.roc" },
            2: { name: "variable.other.property.roc" },
          },
        },
      ],
    },
    keywords: {
      patterns: [
        {
          name: "keyword.control.loop.roc",
          match: String.raw`(?<![A-Za-z0-9_$.])for!(?![A-Za-z0-9_$])`,
        },
        {
          name: "storage.modifier.roc",
          match: String.raw`(?<![A-Za-z0-9_$.])var(?![A-Za-z0-9_!$])`,
        },
        {
          name: "keyword.control.roc",
          match: String.raw`(?<![A-Za-z0-9_$.])(?:if|else|match|for|in|while|break|return)(?![A-Za-z0-9_!$])`,
        },
        {
          name: "keyword.control.import.roc",
          match: String.raw`(?<![A-Za-z0-9_$.])(?:import|exposing|as)(?![A-Za-z0-9_!$])`,
        },
        {
          name: "keyword.other.roc",
          match: String.raw`(?<![A-Za-z0-9_$.])(?:and|or|crash|dbg|expect|where|implements|app|module|package|packages|platform|hosted|interface|exposes|imports|provides|requires|generates|targets|with|has)(?![A-Za-z0-9_!$])`,
        },
      ],
    },
    types: {
      patterns: [
        {
          name: "entity.name.type.opaque.roc",
          match: String.raw`@[A-Za-z0-9_]+`,
        },
        {
          name: "entity.name.type.roc",
          match: String.raw`(?<![A-Za-z0-9_])\$?[A-Z][A-Za-z0-9_]*`,
        },
      ],
    },
    identifiers: {
      patterns: [
        {
          match: String.raw`(?<![A-Za-z0-9_$])([a-z_][A-Za-z0-9_]*!?)(?=\()`,
          captures: {
            1: { name: "entity.name.function.call.roc" },
          },
        },
        {
          match: String.raw`(?<![A-Za-z0-9_$])([a-z_][A-Za-z0-9_]*!?)\s*(\?:|:(?![:=]))`,
          captures: {
            1: { name: "variable.other.property.roc" },
            2: { name: "punctuation.separator.key-value.roc" },
          },
        },
        {
          name: "variable.other.mutable.roc",
          match: String.raw`\$[a-z_][A-Za-z0-9_]*!?`,
        },
        {
          name: "variable.other.roc",
          match: String.raw`(?<![A-Za-z0-9_$])[a-z_][A-Za-z0-9_]*!?`,
        },
      ],
    },
    operators: {
      patterns: [
        {
          name: "keyword.operator.ellipsis.roc",
          match: String.raw`\.\.\.`,
        },
        {
          name: "keyword.operator.range.roc",
          match: String.raw`\.\.<|\.\.=`,
        },
        {
          name: "keyword.operator.spread.roc",
          match: String.raw`\.\.|\.\*`,
        },
        {
          name: "keyword.operator.arrow.roc",
          match: String.raw`\|>|->|=>|<-`,
        },
        {
          name: "keyword.operator.try.roc",
          match: String.raw`\?\?|\?`,
        },
        {
          name: "keyword.operator.type.definition.roc",
          match: String.raw`:=|::`,
        },
        {
          name: "keyword.operator.comparison.roc",
          match: String.raw`==|!=|<=|>=|<|>`,
        },
        {
          name: "keyword.operator.arithmetic.roc",
          match: String.raw`//|[+\-*/%^]`,
        },
        {
          name: "keyword.operator.roc",
          match: String.raw`[=!&|\\]`,
        },
      ],
    },
    braces: {
      begin: String.raw`\{`,
      beginCaptures: {
        0: { name: "punctuation.section.braces.begin.roc" },
      },
      end: String.raw`\}`,
      endCaptures: {
        0: { name: "punctuation.section.braces.end.roc" },
      },
      patterns: [{ include: "$self" }],
    },
    punctuation: {
      name: "punctuation.roc",
      match: String.raw`[:,.()\[\]]`,
    },
  },
};

export default roc;
