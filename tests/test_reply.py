import pytest
from rich.console import Console

from agyspeak.reply import (
    NARRATION_CHUNK_LIMIT,
    StreamingSpeech,
    TerminalMarkdown,
    narration_chunks,
    normalize_for_speech,
)


def render(source: str) -> str:
    console = Console(record=True, width=120, color_system=None)
    console.print(TerminalMarkdown(source))
    return console.export_text()


def chunks(markdown: str, limit: int = NARRATION_CHUNK_LIMIT) -> list[str]:
    return [chunk.text for chunk in narration_chunks(markdown, limit)]


def test_chunks_keep_sentences_in_one_markdown_block() -> None:
    assert chunks("One sentence. Another sentence!") == [
        "One sentence. Another sentence!"
    ]


def test_chunks_keep_markdown_blocks_as_render_boundaries() -> None:
    assert chunks("### Heading\n\nParagraph without punctuation") == [
        "Heading",
        "Paragraph without punctuation",
    ]


def test_normalizes_visual_notation_for_kokoro() -> None:
    source = "C. X -> Y; F_1 ≥ F_2. 🚀"

    assert normalize_for_speech(source) == (
        "cee. ex to why; eff 1 greater than or equal to eff 2."
    )


def test_chunks_keep_tiny_letter_fragments_with_their_paragraph() -> None:
    assert chunks("C. X -> Y. Done.") == ["cee. ex to why. Done."]


def test_chunks_split_only_unusually_long_blocks() -> None:
    assert chunks("one two three four", limit=10) == ["one two", "three four"]


def test_narration_has_no_artificial_pauses_between_blocks() -> None:
    script = narration_chunks(
        "Intro.\n\nAnother paragraph.\n\n---\n\n## Details\n\nFirst detail.\n\nSecond detail."
    )

    assert [chunk.text for chunk in script] == [
        "Intro.",
        "Another paragraph.",
        "Details",
        "First detail.",
        "Second detail.",
    ]
    assert [chunk.pause_before for chunk in script] == [0.0] * 5


def test_long_blocks_split_at_logical_boundaries() -> None:
    assert chunks("First sentence. Second sentence. Third sentence.", limit=34) == [
        "First sentence. Second sentence.",
        "Third sentence.",
    ]


def test_normalization_preserves_languages_and_ipa() -> None:
    source = "Дивно: /wɪərd/ [fiːəl] → clear"

    assert normalize_for_speech(source) == "Дивно: /wɪərd/ [fiːəl] to clear"


def test_model_markdown_becomes_stable_playback_chunks() -> None:
    markdown = '''## Transcription

> "Hi, could you analyze my accent and tell me what you think?"

---

## Accent Assessment

**Estimated Background:** Eastern Slavic, with strong indicators pointing toward Ukrainian.

---

## Why: Key Acoustic & Phonetic Markers

1. **Vowel Realization:** The open front vowel is articulated slightly more centrally. The lax vowel tends toward a tenser position.
2. **Prosody:** The sentence carries a more syllable-timed cadence than native English.

## Overall Impression

Your speech is fluent, clear, and very easy to understand.
'''

    script = narration_chunks(markdown)

    assert [chunk.text for chunk in script] == [
        "Transcription",
        '"Hi, could you analyze my accent and tell me what you think?"',
        "Accent Assessment",
        "Estimated Background: Eastern Slavic, with strong indicators pointing toward Ukrainian.",
        "Why: Key Acoustic and Phonetic Markers",
        "Vowel Realization: The open front vowel is articulated slightly more centrally. The lax vowel tends toward a tenser position.",
        "Prosody: The sentence carries a more syllable-timed cadence than native English.",
        "Overall Impression",
        "Your speech is fluent, clear, and very easy to understand.",
    ]
    assert all(chunk.pause_before == 0.0 for chunk in script)
    assert all(len(chunk.text) <= NARRATION_CHUNK_LIMIT for chunk in script)


def test_pronunciation_table_becomes_one_chunk_per_row() -> None:
    markdown = '''| Word | Expected (from spelling) | Actual Pronunciation | Rhymes With |
| --- | --- | --- | --- |
| said | /seɪd/ or /sæd/ | /sɛd/ | bed, red, head |
| says | /seɪz/ | /sɛz/ | fez, Pez |

English spelling strikes again!
'''

    assert chunks(markdown) == [
        "Word; Expected (from spelling); Actual Pronunciation; Rhymes With",
        "said; /seɪd/ or /sæd/; /sɛd/; bed, red, head",
        "says; /seɪz/; /sɛz/; fez, Pez",
        "English spelling strikes again!",
    ]


def test_swedish_spans_switch_language_without_english_letter_names() -> None:
    result = narration_chunks('Say **<swedish>jag</swedish>**, then <swedish>bokstaven S</swedish>.')
    assert [(part.text, part.language) for part in result] == [
        ('Say', 'en'), ('jag', 'sv'), (', then', 'en'),
        ('bokstaven S.', 'sv'),
    ]


def test_swedish_tags_span_paragraphs_and_preserve_markdown_cleanup() -> None:
    result = narration_chunks('<swedish>\n\n**Hej!**\n\nJag heter Anna.\n\n</swedish>\n\nBack to English.')
    assert [(part.text, part.language) for part in result] == [
        ('Hej!', 'sv'), ('Jag heter Anna.', 'sv'), ('Back to English.', 'en'),
    ]


def test_swedish_tags_in_fenced_code_do_not_change_language() -> None:
    assert [(part.text, part.language) for part in narration_chunks(
        '```xml\n<swedish>hej</swedish>\n```\n\nHello.'
    )] == [('Hello.', 'en')]


def test_streaming_emits_first_paragraph_before_response_finishes():
    stream = StreamingSpeech()
    assert stream.feed('First para') == []
    assert stream.feed('graph.\n\n') == narration_chunks('First paragraph.')
    assert stream.feed('Final paragraph') == []
    assert stream.finish() == narration_chunks('Final paragraph')


def test_streaming_holds_poetry_until_scope_closes_and_preserves_voice():
    stream = StreamingSpeech()
    assert stream.feed('<speak voice="Lars">\nEn rad\n\nEn annan rad') == []
    assert stream.feed('\n</speak>') == []
    chunks = stream.feed('\n\n')
    assert len(chunks) == 1
    assert chunks[0].text == 'En rad\n\nEn annan rad'
    assert chunks[0].voice == 'Lars'
    assert stream.finish() == []


@pytest.mark.parametrize('source', [
    'First paragraph.\n\nSecond paragraph.',
    '<speak voice="Lars">\nFörsta raden\n\nAndra raden\n</speak>\n\nBack to English.',
    'Before\n\n```xml\n<speak voice="Lars">\n\nhej\n\n</speak>\n```\n\nAfter.',
    '`<speak voice="Lars">` means a scope.\n\nHello.',
    'Before **<swedish>hej</swedish>**, then English.\n\nDone.',
    '| Word | Sound |\n|---|---|\n| said | /sɛd/ |\n\nDone.',
    '<speak voice="Lars">Hej</speak>. English afterward.',
    '<speak voice="Lars">Hej <speak voice="Elsa">världen</speak> igen</speak> English.',
])
def test_streaming_any_token_split_matches_complete_speech_parsing(source):
    stream = StreamingSpeech()
    emitted = []
    for character in source:
        emitted.extend(stream.feed(character))
    emitted.extend(stream.finish())
    assert emitted == narration_chunks(source)


def test_streaming_malformed_final_scope_reports_error_without_speaking_tag():
    stream = StreamingSpeech()
    assert stream.feed('Safe paragraph.\n\n<speak voice="Lars">unfinished') == narration_chunks('Safe paragraph.')
    with pytest.raises(ValueError, match='unclosed'):
        stream.finish()


def test_converts_display_math_to_terminal_text() -> None:
    source = (
        "Before\n\n"
        r"$$\text{Lips Pucker (W)} \longrightarrow "
        r"\text{Front Floor (EE)} \longrightarrow \text{Roof Tap (D)}$$"
        "\n\nAfter"
    )

    rendered = render(source)

    assert "$$" not in rendered
    assert "\\text" not in rendered
    assert "Lips Pucker (W) → Front Floor (EE) → Roof Tap (D)" in rendered


def test_converts_common_math_constructs() -> None:
    rendered = render(r"$$\frac{a}{b} \approx \sqrt{x} \times \pi$$")

    assert rendered.strip() == "a/b ≈ √(x) × π"


def test_normalizes_styled_math_letters_that_break_terminal_spacing() -> None:
    rendered = render(r"$$\mathbf{/wɪərd/} = \mathbf{[fiːəl]}$$")

    assert rendered.strip() == "/wɪərd/ = [fiːəl]"


def test_leaves_currency_and_renders_normal_markdown() -> None:
    rendered = render("That costs $5. From $5 to $10. **Still cheap.**")

    assert rendered.strip() == "That costs $5. From $5 to $10. Still cheap."


def test_converts_inline_dollar_math() -> None:
    rendered = render(r"Energy is $E = mc^2$; sound is $F_1 = 300\text{ Hz}$.")

    assert rendered.strip() == "Energy is E = mc^2; sound is F_1 = 300 Hz."


def test_converts_bracketed_and_parenthesized_latex() -> None:
    source = "The result is " + r"\(x \geq 2\)." + "\n\n" + r"\[x \rightarrow \infty\]"

    rendered = render(source)

    assert "The result is x ≥ 2." in rendered
    assert "x → ∞" in rendered


def test_math_delimiters_inside_markdown_code_are_not_parsed() -> None:
    source = (
        "Inline (`$...$`) vs block (`$$...$$`); look for `$$`.\n\n"
        r"$$F_1 = 300 \text{ Hz}$$" "\n"
        r"$$\text{Pitch} = \frac{1}{\text{Period}}$$" "\n"
        r"$$\alpha + \beta = \gamma$$"
    )

    rendered = render(source)

    assert "$...$" in rendered
    assert "$$...$$" in rendered
    assert "$$" in rendered
    assert "F_1 = 300 Hz" in rendered
    assert "Pitch = 1/Period" in rendered
    assert "α+ β = γ" in rendered
    assert r"\text" not in rendered


def test_scopes_inherit_and_restore_voice_and_speed():
    parts = narration_chunks('Before <speak voice="Lars" speed="0.9">Hej <speak voice="Elsa">världen</speak> igen</speak> after.')
    assert [(p.text, p.voice, p.speed, p.language) for p in parts] == [
        ('Before', None, None, 'en'), ('Hej', 'Lars', .9, 'sv'),
        ('världen', 'Elsa', .9, 'sv'), ('igen', 'Lars', .9, 'sv'), ('after.', None, None, 'en')]


def test_explicit_block_preserves_poetry_and_avoids_arbitrary_chunks():
    poem = 'En rad\nEn annan rad\n\n' + 'En längre rad. ' * 40
    parts = narration_chunks(f'<speak voice="Lars">\n{poem}\n</speak>')
    assert len(parts) == 1
    assert parts[0].text == poem.strip()


def test_render_hides_controls_and_preserves_markdown_and_literal_code():
    text = render('<speak voice="Lars">\n**Hej**\n\nVärlden\n</speak>\n\n`<speak voice="Elsa">`\n\n```xml\n<swedish>hej</swedish>\n```')
    assert 'Hej' in text and 'Världen' in text
    assert '<speak voice="Lars">' not in text
    assert '<speak voice="Elsa">' in text
    assert '<swedish>hej</swedish>' in text
    assert '\ue000' not in text


@pytest.mark.parametrize('source', [
    '<speak speed="nan">Hej</speak>', '<speak typo="Lars">Hej</speak>',
    '<speak voice="Lars"/>', '<speak>Hej', '</speak>',
    '<speak><swedish>Hej</speak></swedish>', '<speak speed="2">Hej</speak>',
])


def test_invalid_controls_report_error(source):
    with pytest.raises(ValueError):
        narration_chunks(source)


def test_code_example_does_not_switch_voice():
    parts = narration_chunks('`<speak voice="Lars">` means a scope.\n\n```xml\n<speak>\n```\n\nHello.')
    assert all(p.voice is None and p.language == 'en' for p in parts)


def test_display_preserves_scoped_poetry_line_breaks_and_restores_prose():
    source = ('Before\nprose.\n\n<speak voice="Lars">\n'
              '**First** line\n<speak voice="Elsa">Second line</speak>\n'
              'Third line\n\nFourth line\n</speak>\n\nAfter\nprose.')
    lines = [line.strip() for line in render(source).splitlines() if line.strip()]
    assert lines == ['Before prose.', 'First line', 'Second line',
                     'Third line', 'Fourth line', 'After prose.']


def test_literal_speech_tag_does_not_change_prose_line_breaks():
    lines = [line.strip() for line in render('`<speak>` example\ncontinues here.').splitlines() if line.strip()]
    assert lines == ['<speak> example continues here.']
