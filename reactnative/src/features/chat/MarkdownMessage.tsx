import { memo, useMemo } from "react";
import { Linking, Platform } from "react-native";
import {
  EnrichedMarkdownText,
  type MarkdownStyle,
} from "react-native-enriched-markdown";
import { showToast } from "../../ui/notice/Toast";
import { useColors } from "../../ui/theme";
import { captureAsync } from "../../utils/result";

function openLink({ url }: { url: string }) {
  // Markdown links navigate only on an explicit tap, through the platform browser.
  if (!/^https?:\/\//i.test(url)) return;
  void captureAsync([Error], () => Linking.openURL(url)).then((opened) => {
    if (!opened.ok)
      showToast({
        kind: "failure",
        message: "Couldn’t open this link.",
        cause: opened.error,
      });
  });
}
const MARKDOWN_PARSER_FLAGS = { latexMath: false };

type Size = { fontSize: number; lineHeight: number };
// How a text reads: a reply's in the text colour, a reply's thinking muted
// and smaller.
type Tone = {
  ink: "text" | "muted";
  body: Size;
  // Headings from h1 to h6.
  headings: [Size, Size, Size, Size, Size, Size];
  code: Size;
};
const size = (fontSize: number, lineHeight: number): Size => ({
  fontSize,
  lineHeight,
});
const TONES: Record<"reply" | "thinking", Tone> = {
  reply: {
    ink: "text",
    body: size(17, 26),
    headings: [
      size(26, 34),
      size(23, 31),
      size(20, 28),
      size(18, 26),
      size(17, 26),
      size(17, 26),
    ],
    code: size(14, 21),
  },
  thinking: {
    ink: "muted",
    body: size(15, 22),
    headings: [
      size(18, 25),
      size(17, 24),
      size(16, 23),
      size(15, 22),
      size(15, 22),
      size(15, 22),
    ],
    code: size(13, 19),
  },
};

export const MarkdownMessage = memo(function MarkdownMessage({
  text,
  tone,
  writing,
}: {
  text: string;
  tone: keyof typeof TONES;
  // The text is still growing: the view takes each addition as a
  // continuation of what it shows, and fades it in.
  writing: boolean;
}) {
  const colors = useColors();
  const markdownStyle = useMemo<MarkdownStyle>(() => {
    const { ink, body: sized, headings, code } = TONES[tone];
    const color = colors[ink];
    const body = { color, ...sized };
    const heading = {
      color,
      fontWeight: "600",
      marginTop: 14,
      marginBottom: 8,
    };
    const [h1, h2, h3, h4, h5, h6] = headings;
    return {
      paragraph: { ...body, marginTop: 0, marginBottom: 10 },
      h1: { ...heading, ...h1 },
      h2: { ...heading, ...h2 },
      h3: { ...heading, ...h3 },
      h4: { ...heading, ...h4 },
      h5: { ...heading, ...h5 },
      h6: { ...heading, ...h6 },
      list: {
        ...body,
        bulletColor: color,
        markerColor: color,
        marginTop: 0,
        marginBottom: 10,
      },
      blockquote: {
        ...body,
        color: colors.muted,
        borderColor: colors.line,
        backgroundColor: colors.background,
        borderWidth: 3,
        gapWidth: 12,
      },
      codeBlock: {
        color,
        backgroundColor: colors.surface,
        borderColor: colors.line,
        borderRadius: 10,
        borderWidth: 1,
        padding: 12,
        ...code,
        fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      },
      code: { color, backgroundColor: colors.bubble },
      link: { color, underline: true },
      strong: { color },
      em: { color },
      thematicBreak: { color: colors.line },
      table: {
        color,
        fontSize: code.fontSize,
        borderColor: colors.line,
        headerBackgroundColor: colors.bubble,
        headerTextColor: color,
        rowEvenBackgroundColor: colors.background,
        rowOddBackgroundColor: colors.surface,
      },
    };
  }, [colors, tone]);
  return (
    <EnrichedMarkdownText
      markdown={text}
      flavor="github"
      selectable
      streamingAnimation={writing}
      enableTaskListItemToggle={false}
      md4cFlags={MARKDOWN_PARSER_FLAGS}
      markdownStyle={markdownStyle}
      onLinkPress={openLink}
    />
  );
});
