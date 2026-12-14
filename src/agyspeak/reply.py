"""A model reply's Markdown, read two ways: rendered for the terminal, with
LaTeX as plain text, and chunked for speech, following its scoped speech tags.

Both parse the same source separately; display tolerates malformed tags, which
speech reports."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, replace
from html.parser import HTMLParser

from markdown_it import MarkdownIt
from markdown_it.token import Token
from mdit_py_plugins.dollarmath import dollarmath_plugin
from mdit_py_plugins.texmath import texmath_plugin
from pylatexenc.latex2text import LatexNodes2Text
from rich.markdown import Markdown

from agyspeak.synth import SWEDISH_VOICES, SpeechChunk, validate_options


# Speech tags

TAG_PATTERN = re.compile(r'<\s*/?\s*(?:speak|swedish)\b(?:"[^"]*"|\x27[^\x27]*\x27|[^\x27">])*>', re.I)
MARKER_PATTERN = re.compile('\ue000SPEECH_[0-9]+\ue001')


class _Attributes(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if len(dict(attrs)) != len(attrs) or any(value is None for _, value in attrs):
            raise ValueError('speech attributes need unique names and values')
        self.options = validate_options(dict(attrs))

    def handle_startendtag(self, tag, attrs):
        raise ValueError('speech tags require a closing tag')


@dataclass(frozen=True)
class SpeechTag:
    raw: str

    def control(self) -> tuple[str, bool, dict]:
        closing = bool(re.match(r'<\s*/', self.raw))
        name = re.match(r'<\s*/?\s*(\w+)', self.raw).group(1).lower()
        if closing:
            if not re.fullmatch(r'<\s*/\s*(speak|swedish)\s*>', self.raw, re.I):
                raise ValueError('invalid closing speech tag')
            return name, True, {}
        parser = _Attributes()
        parser.feed(self.raw)
        if not hasattr(parser, 'options'):
            raise ValueError('invalid speech tag')
        options = parser.options
        if name == 'swedish':
            if options:
                raise ValueError('<swedish> does not take attributes; use <speak>')
            options = {'language': 'sv'}
        elif options.get('voice') in SWEDISH_VOICES and 'language' not in options:
            options['language'] = 'sv'
        return name, False, options


def protect_tags(markdown: str) -> tuple[str, dict[str, SpeechTag]]:
    """Keep custom tags out of Markdown's HTML-block parser."""
    tags = {}
    def replace(match):
        marker = f'\ue000SPEECH_{len(tags)}\ue001'
        tags[marker] = SpeechTag(match.group())
        return marker
    return TAG_PATTERN.sub(replace, markdown), tags


def visible_text(text: str, tags: dict[str, SpeechTag], literal: bool = False) -> str:
    return MARKER_PATTERN.sub(
        lambda m: (tags[m.group()].raw if literal else '') if m.group() in tags else m.group(), text
    )


# Markdown and math

_CONVERTER = LatexNodes2Text()
_OPERATORS = "→←↔⇒⇐⇔⟶⟵≈≠≤≥×·±="


def _parser() -> MarkdownIt:
    return (
        MarkdownIt()
        .enable("strikethrough")
        .enable("table")
        .use(dollarmath_plugin, allow_digits=False, double_inline=True)
        .use(texmath_plugin, delimiters="brackets")
    )


def _plain_math(source: str) -> str:
    text = _CONVERTER.latex_to_text(source.strip())
    # Mathematical bold/italic letters often use a fallback font whose glyph
    # metrics overlap terminal cells, especially when mixed with IPA.
    text = "".join(
        unicodedata.normalize("NFKC", char)
        if 0x1D400 <= ord(char) <= 0x1D7FF
        else char
        for char in text
    )
    text = text.replace("⟶", "→").replace("⟵", "←")
    text = re.sub(rf"\s*([{_OPERATORS}])\s*", r" \1 ", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    return text.strip()


def _convert_inline_math(token: Token) -> None:
    for child in token.children or []:
        if child.type == "math_inline":
            child.type = "text"
            child.tag = ""
            child.markup = ""
            child.content = _plain_math(child.content)
        _convert_inline_math(child)


def terminal_tokens(markdown: str) -> list[Token]:
    """Parse Markdown and replace math nodes with terminal-safe text nodes."""
    marked, tags = protect_tags(markdown)
    speech_depth = 0

    def hide_tag(match):
        nonlocal speech_depth
        tag = tags.get(match.group())
        if tag is None:
            return match.group()
        try:
            _, closing, _ = tag.control()
        except ValueError:
            return ""
        speech_depth = max(0, speech_depth - 1) if closing else speech_depth + 1
        return ""

    def reveal(token):
        if token.type == 'text':
            token.content = MARKER_PATTERN.sub(hide_tag, token.content)
        elif token.type in {'code_inline', 'fence', 'code_block'}:
            token.content = visible_text(token.content, tags, literal=True)
        elif token.type == 'softbreak' and speech_depth:
            token.type = 'hardbreak'
        for child in token.children or []:
            reveal(child)
    result: list[Token] = []
    for token in _parser().parse(marked):
        reveal(token)
        if token.type.startswith("math_block"):
            result.extend(
                [
                    Token("paragraph_open", "p", 1),
                    Token(
                        "inline",
                        "",
                        0,
                        children=[Token("text", "", 0, content=_plain_math(token.content))],
                    ),
                    Token("paragraph_close", "p", -1),
                ]
            )
            continue
        _convert_inline_math(token)
        result.append(token)
    return result


class TerminalMarkdown(Markdown):
    """Rich Markdown with structural LaTeX parsing and plain-text math output."""

    def __init__(self, markup: str, **kwargs) -> None:  # noqa: ANN003
        super().__init__(markup, **kwargs)
        self.parsed = terminal_tokens(markup)


def _inline_text(tokens: list[Token], tags=None, line_breaks=False) -> str:
    parts: list[str] = []
    for token in tokens:
        if token.type == "math_inline":
            parts.append(_plain_math(token.content))
        elif token.type == 'code_inline':
            parts.append(visible_text(token.content, tags or {}, literal=True))
        elif token.type == 'text':
            parts.append(token.content)
        elif token.type in {"softbreak", "hardbreak"}:
            parts.append("\n" if line_breaks else " ")
        elif token.type == "image":
            parts.append(_inline_text(token.children or [], tags, line_breaks) or token.content)
        elif token.children:
            parts.append(_inline_text(token.children, tags, line_breaks))
    return "".join(parts)


@dataclass(frozen=True)
class TextBlock:
    kind: str
    text: str


def parsed_text_blocks(markdown: str, *, speech_tags=None, line_breaks=False) -> list[TextBlock]:
    """Extract typed prose blocks from parsed Markdown, omitting source code."""
    keep_controls = speech_tags is not None
    if speech_tags is None:
        markdown, speech_tags = protect_tags(markdown)
    blocks: list[TextBlock] = []
    kind = "paragraph"
    table_row: list[str] | None = None
    for token in _parser().parse(markdown):
        if token.type == "heading_open":
            kind = "heading"
            continue
        if token.type == "tr_open":
            table_row = []
            continue
        if token.type == "tr_close":
            if table_row:
                blocks.append(TextBlock("paragraph", "; ".join(table_row)))
            table_row = None
            continue
        if token.type == "hr":
            blocks.append(TextBlock("break", ""))
            continue
        if token.type == "inline":
            text = _inline_text(token.children or [], speech_tags, line_breaks).strip()
            if not keep_controls:
                text = visible_text(text, speech_tags)
        elif token.type.startswith("math_block"):
            text = _plain_math(token.content)
        else:
            continue
        if table_row is not None:
            if text:
                table_row.append(text)
            continue
        if text:
            blocks.append(TextBlock(kind, text))
        kind = "paragraph"
    return blocks


# Speech chunks

_SUBSCRIPTED_CAPITAL = re.compile(r"(?<!\w)([A-Z])_([0-9]+)(?!\w)")
_ISOLATED_CAPITAL = re.compile(r"(?<!\w)([B-HJ-NP-TV-Z])(?!\w)")
_SQUARED = re.compile(r"\^2(?!\w)")
_CUBED = re.compile(r"\^3(?!\w)")
_SPEECH_BOUNDARY = re.compile(r"(?<=[.!?…:;])\s+")
NARRATION_CHUNK_LIMIT = 280


_LETTER_NAMES = {
    "A": "ay",
    "B": "bee",
    "C": "cee",
    "D": "dee",
    "E": "ee",
    "F": "eff",
    "G": "gee",
    "H": "aitch",
    "I": "eye",
    "J": "jay",
    "K": "kay",
    "L": "ell",
    "M": "em",
    "N": "en",
    "O": "oh",
    "P": "pee",
    "Q": "cue",
    "R": "ar",
    "S": "ess",
    "T": "tee",
    "U": "you",
    "V": "vee",
    "W": "double-u",
    "X": "ex",
    "Y": "why",
    "Z": "zee",
}

_SPOKEN_SYMBOLS = (
    ("⟷", " both ways with "),
    ("↔", " both ways with "),
    ("⇔", " is equivalent to "),
    ("⟶", " to "),
    ("→", " to "),
    ("->", " to "),
    ("⇒", " implies "),
    ("⟵", " from "),
    ("←", " from "),
    ("<-", " from "),
    ("≥", " greater than or equal to "),
    ("≤", " less than or equal to "),
    ("≠", " not equal to "),
    ("≈", " approximately "),
    ("∝", " is proportional to "),
    ("±", " plus or minus "),
    ("×", " times "),
    ("÷", " divided by "),
    ("∞", " infinity "),
    ("∑", " sum of "),
    ("=", " equals "),
    ("+", " plus "),
    ("&", " and "),
)


def _letter_with_subscript(match: re.Match) -> str:
    return f"{_LETTER_NAMES[match.group(1)]} {match.group(2)}"


def _safe_char(char: str) -> str:
    """Keep language/IPA text and punctuation, but discard TTS-hostile symbols."""
    if char in "\n\t":
        return char
    category = unicodedata.category(char)
    if category[0] in {"L", "M", "N", "P", "Z"} or category == "Sc":
        return char
    return " "


def normalize_for_speech(text: str, language: str = "en", *, preserve_lines: bool = False) -> str:
    """Expand visual notation and remove characters Kokoro cannot pronounce."""
    text = unicodedata.normalize("NFKC", text)
    text = _SQUARED.sub(" squared", text)
    text = _CUBED.sub(" cubed", text)
    for symbol, spoken in _SPOKEN_SYMBOLS:
        text = text.replace(symbol, spoken)
    if language == "en":
        text = _SUBSCRIPTED_CAPITAL.sub(_letter_with_subscript, text)
        text = _ISOLATED_CAPITAL.sub(lambda match: _LETTER_NAMES[match.group(1)], text)
    text = "".join(_safe_char(char) for char in text)
    if preserve_lines:
        return "\n".join(re.sub(r"[^\S\n]+", " ", line).strip() for line in text.split("\n")).strip()
    return re.sub(r"\s+", " ", text).strip()


def narration_chunks(
    markdown: str, limit: int = NARRATION_CHUNK_LIMIT
) -> list[SpeechChunk]:
    """Keep Markdown blocks distinct and split long ones near punctuation."""
    def split_spoken(text: str) -> list[str]:
        """Pack sentence-like units, falling back to words for oversized ones."""
        units: list[str] = []
        for sentence in _SPEECH_BOUNDARY.split(text):
            if len(sentence) <= limit:
                units.append(sentence)
                continue
            words = sentence.split()
            current: list[str] = []
            for word in words:
                if current and len(" ".join((*current, word))) > limit:
                    units.append(" ".join(current))
                    current = []
                current.append(word)
            if current:
                units.append(" ".join(current))

        chunks: list[str] = []
        for unit in units:
            combined = f"{chunks[-1]} {unit}" if chunks else unit
            if chunks and len(combined) <= limit:
                chunks[-1] = combined
            else:
                chunks.append(unit)
        return chunks

    marked, tags = protect_tags(markdown)
    stack: list[tuple[str, dict]] = []
    options: dict = {}
    result: list[SpeechChunk] = []
    pending: list[str] = []

    def flush():
        if not pending:
            return
        explicit = any(name == "speak" for name, _ in stack)
        language = options.get("language", "en")
        spoken = normalize_for_speech("\n\n".join(pending), language, preserve_lines=explicit)
        pending.clear()
        if not spoken:
            return
        if result and not any(char.isalnum() for char in spoken):
            result[-1] = replace(result[-1], text=result[-1].text + spoken)
            return
        parts = [spoken] if explicit else split_spoken(spoken)
        result.extend(SpeechChunk(
            part, 0.0, language, options.get("voice"), options.get("engine"), options.get("speed"),
            options.get("instruct"),
        ) for part in parts)

    for block in parsed_text_blocks(marked, speech_tags=tags, line_breaks=True):
        if block.kind == "break":
            continue
        for span in re.split(f"({MARKER_PATTERN.pattern})", block.text):
            if span in tags:
                flush()
                name, closing, attrs = tags[span].control()
                if closing:
                    if not stack or stack[-1][0] != name:
                        raise ValueError(f"unmatched </{name}> speech tag")
                    _, options = stack.pop()
                else:
                    stack.append((name, options))
                    options = {**options, **attrs}
            elif span.strip():
                pending.append(span)
        if not any(name == "speak" for name, _ in stack):
            flush()
    flush()
    if stack:
        raise ValueError(f"unclosed <{stack[-1][0]}> speech tag")
    return result


class StreamingSpeech:
    """Release complete prose/scopes while retaining Markdown parsing context.

    Reparse the accumulated source at block boundaries, rather than parsing each
    token independently: fences, tables, nested voices, and split tags still mean
    the same thing. The unfinished tail is held until another boundary or EOF.
    """

    def __init__(self) -> None:
        self.source = ""
        self.boundary = 0
        self.emitted = 0

    def feed(self, text: str) -> list[SpeechChunk]:
        self.source += text
        candidates = [m.end() for m in re.finditer(r"\n[ \t]*\n", self.source) if m.end() > self.boundary]
        # A standalone explicit scope may span many paragraphs. Wait for its
        # closing tag and a little lookahead so following punctuation stays with it.
        tail = self.source[self.boundary:].lstrip()
        if re.match(r"<\s*(speak|swedish)\b", tail, re.I):
            for match in TAG_PATTERN.finditer(self.source, self.boundary):
                if not re.match(r"<\s*/", match.group()):
                    continue
                end = match.end()
                while end < len(self.source) and (self.source[end].isspace() or self.source[end] in ".,!?;:…"):
                    end += 1
                if end < len(self.source):
                    candidates.append(match.end())
        for end in sorted(set(candidates), reverse=True):
            try:
                parsed = narration_chunks(self.source[:end])
            except ValueError:
                # An outer speech scope or a tag split across tokens may still
                # be incomplete. Errors in the final source are reported at EOF.
                continue
            ready = parsed[self.emitted:]
            self.emitted = len(parsed)
            self.boundary = end
            return ready
        return []

    def finish(self) -> list[SpeechChunk]:
        parsed = narration_chunks(self.source)
        ready = parsed[self.emitted:]
        self.emitted = len(parsed)
        return ready
