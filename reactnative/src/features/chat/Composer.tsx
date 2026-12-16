import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Image,
  ScrollView,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type HostInstance,
  type TextInputInstance,
} from "react-native";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Mic from "lucide-react-native/icons/mic";
import Plus from "lucide-react-native/icons/plus";
import Square from "lucide-react-native/icons/square";
import X from "lucide-react-native/icons/x";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

import { useRecording } from "./useRecording";
import { PhotoCamera } from "./PhotoCamera";
import { AttachmentMenu } from "./AttachmentMenu";
import { ReasoningMenu, ReasoningPill } from "./ReasoningMenu";
import { edited, usePhotoAttachments } from "./usePhotoAttachments";
import { recordingSeconds } from "./runtime/compaction";
import type { KeptRecording, PhotoReference } from "./storage/contracts";
import { notify } from "../../ui/notice/ConfirmDialog";
import { showToast } from "../../ui/notice/Toast";
import { useColors } from "../../ui/theme";
import { useOwnKeyboardProgress } from "../../ui/Screen";
import type { Anchor } from "../../ui/Popover";
import { captureAsync } from "../../utils/result";
import { useStore } from "zustand";
import {
  useChatScope,
  useChatModel,
  useChatState,
  useOpenChat,
} from "./chatContext";
import { refusal } from "./runtime/machine";
import type { TurnResult } from "./runtime/draft";
import type { PersistentDraft } from "./runtime/PersistentDraft";
import type { SendCheck } from "./runtime/session";
import type { Level, Reasoning } from "../../providers/openrouter/reasoning";
import { LiveAudioWaveform, audioLength } from "./AudioWaveform";

// Text, photo and voice input for the open chat's draft. Each draft gets a
// fresh composer session.
// Capture runs only while the composer is active: its route is focused and
// no local dialog covers it.
function Composer({
  active,
  onOpenPhoto,
  onSent,
}: {
  active: boolean;
  onOpenPhoto: (reference: PhotoReference) => void;
  onSent: () => void;
}) {
  const { connection } = useChatScope();
  // The chat shown, which what is sent from here goes to.
  const session = useChatState((state) => state.open);
  const draft = session.draft;
  const busy = useChatState((state) => state.busy);
  // What runs in the chat is stopped from here, a message waiting for room
  // as a reply is.
  const pending = useOpenChat((view) => refusal(view.chat, "stop") === null);
  // The chat a send is checked against, so checks follow it.
  const chat = useOpenChat((view) => view.chat);
  const connected = useStore(
    connection.state,
    (state) => state.status === "ready" && state.connected,
  );
  const { audioIssue, imageIssue, reasoning, reasoningLevel } = useChatModel();
  return (
    <DraftComposer
      key={draft.key}
      draft={draft}
      sendIssue={(message) => session.sendIssue(chat, message)}
      onOpenPhoto={onOpenPhoto}
      audioIssue={audioIssue}
      imageIssue={imageIssue}
      reasoning={reasoning}
      reasoningLevel={reasoningLevel}
      reasoningIssue={refusal(chat, "change-reasoning")}
      onChooseReasoning={(level) => session.chooseReasoning(level)}
      active={active}
      disabled={busy}
      connected={connected}
      pending={pending}
      onSendText={() => session.send()}
      onStopReply={() => {
        const refused = session.command({ kind: "stop" });
        if (refused !== null) showToast({ kind: "note", text: refused });
      }}
      onKeepRecording={(kept) => void session.keepRecording(kept)}
      onSendRecording={() => session.sendRecording()}
      onSent={onSent}
    />
  );
}

// The composer's frame, mounted once with the chat layout: the draft's
// controls while its chat shows, otherwise the same row with nothing to type
// into or send yet. Switching drafts replaces only the contents of the frame.
export function ComposerRegion({
  ready,
  active,
  onOpenPhoto,
  onSent,
}: {
  ready: boolean;
  active: boolean;
  onOpenPhoto: (reference: PhotoReference) => void;
  onSent: () => void;
}) {
  const colors = useColors();
  return (
    <View style={styles.container}>
      <View
        style={[
          styles.frame,
          { borderColor: colors.line, backgroundColor: colors.surface },
        ]}
      >
        {ready ? (
          <Composer active={active} onOpenPhoto={onOpenPhoto} onSent={onSent} />
        ) : (
          <PendingControls />
        )}
      </View>
    </View>
  );
}

function PendingControls() {
  const colors = useColors();
  return (
    <View
      accessible
      accessibilityLabel="Message"
      accessibilityState={{ disabled: true }}
      style={styles.row}
    >
      <View style={[styles.iconButton, styles.unavailable]}>
        <View style={[styles.outline, { borderColor: colors.line }]}>
          <Plus size={22} strokeWidth={2} color={colors.muted} />
        </View>
      </View>
      <Text style={[styles.input, styles.placeholder, { color: colors.muted }]}>
        Message…
      </Text>
      <View style={[styles.primary, styles.unavailable]}>
        <View style={[styles.buttonFace, { backgroundColor: colors.button }]}>
          <Mic size={21} strokeWidth={2} color={colors.buttonText} />
        </View>
      </View>
    </View>
  );
}

type Props = {
  draft: PersistentDraft;
  onOpenPhoto: (reference: PhotoReference) => void;
  // Why the chat wouldn't take this message now: the machine's answer.
  sendIssue: (message: SendCheck) => string | null;
  audioIssue: string | null;
  imageIssue: string | null;
  reasoning: Reasoning;
  // The level the chat's replies ask for; null when there is no choice.
  reasoningLevel: Level | null;
  // Why the level can't change now: the machine's answer.
  reasoningIssue: string | null;
  // Resolves false when the change was refused, and told.
  onChooseReasoning: (level: string) => Promise<boolean>;
  active: boolean;
  disabled: boolean;
  // Whether a saved key is ready to send with; only sending waits for it.
  connected: boolean;
  pending: boolean;
  onSendText: () => Promise<TurnResult>;
  onStopReply: () => void;
  // Takes a recording just ended or picked for the chat's draft.
  onKeepRecording: (kept: KeptRecording) => void;
  // Sends the draft's recording, its bytes saved first.
  onSendRecording: () => Promise<TurnResult>;
  // A message sent from here is saved.
  onSent: () => void;
};

function DraftComposer({
  draft,
  onOpenPhoto,
  sendIssue,
  audioIssue,
  imageIssue,
  reasoning,
  reasoningLevel,
  reasoningIssue,
  onChooseReasoning,
  active,
  disabled,
  connected,
  pending,
  onSendText,
  onStopReply,
  onKeepRecording,
  onSendRecording,
  onSent,
}: Props) {
  const colors = useColors();
  const { budget } = useChatModel();
  const recording = useRecording(active);
  // The draft's recording, its bytes saved or still in its file, which a
  // failure may leave them in until saved again.
  const held = useSyncExternalStore(draft.subscribe, draft.getRecording);
  const heldAudio =
    held === null ? null : held.kind === "saved" ? held.audio : held.kept;
  // While a message is sent from the draft, what it holds is the message's:
  // nothing of it is shown or edited, and the field's text is left as it
  // is, cleared once the message is saved.
  const sending = useSyncExternalStore(draft.subscribe, () => draft.sending);
  // A text send here: its field stays hidden until it is cleared.
  const [clearing, setClearing] = useState(false);
  const hidden = sending || clearing;
  const images = usePhotoAttachments(active, draft);
  // The menu open by the button it opened from, if one is.
  const [attachments, setAttachments] = useState<Anchor | null>(null);
  const [levels, setLevels] = useState<Anchor | null>(null);
  const inputRef = useRef<TextInputInstance>(null);
  const attachRef = useRef<HostInstance>(null);
  // As the keyboard opens for the field, the field takes the first row to
  // itself and the controls open a second row under it; as it closes they
  // fold back beside the field. Nothing else decides it.
  const keyboard = useOwnKeyboardProgress();
  const fieldInset = useAnimatedStyle(() => ({
    paddingHorizontal:
      FOLDED_INSET + (OPEN_INSET - FOLDED_INSET) * keyboard.get(),
  }));
  const secondRow = useAnimatedStyle(() => ({
    height: ROW_HEIGHT * keyboard.get(),
    opacity: keyboard.get(),
  }));
  // The field owns what is typed, and the draft only copies it. React Native
  // hands `defaultValue` to the native field on every render, not once, so
  // the live draft there would write the field's own text back to it a
  // moment late, which can break a word a predictive keyboard is composing
  // and lose keys. The field gets the draft as it was when this composer was
  // made, and keeps its text while a message is sent. A field made again
  // shows the text a saved message left in the draft (see `send`).
  const [field, setField] = useState(() => ({
    key: 0,
    text: draft.value.text,
  }));
  const { key: fieldKey, text: fieldText } = field;
  const hasText = useSyncExternalStore(
    draft.subscribe,
    () => draft.value.text.trim().length > 0,
  );
  // Why the model can't take the draft as it stands, read as it is typed.
  const textIssue = useSyncExternalStore(draft.subscribe, () =>
    sendIssue({
      kind: "text",
      text: draft.value.text,
      photos: images.photos,
    }),
  );
  const [working, setWorking] = useState(false);
  const lockRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Runs `action`; what it throws is told as `failure`.
  async function attempt(action: () => Promise<unknown>, failure: string) {
    const done = await captureAsync([Error], action);
    if (!done.ok)
      showToast({ kind: "failure", message: failure, cause: done.error });
  }
  // Runs one action of the composer at a time, its controls dimmed
  // meanwhile.
  async function run(action: () => Promise<void>, failure: string) {
    if (lockRef.current) return;
    lockRef.current = true;
    setWorking(true);
    try {
      await attempt(action, failure);
    } finally {
      lockRef.current = false;
      if (aliveRef.current) setWorking(false);
    }
  }

  // A message from here saved is told while this composer shows it.
  function sent(result: TurnResult) {
    if (result === "saved" && aliveRef.current) onSent();
  }
  async function send() {
    if (hasAudio) {
      // Sent as it is recorded, the recording ends first.
      if (capture.phase === "recording") await recording.finish();
      sent(await onSendRecording());
    } else {
      setClearing(true);
      try {
        // Saved, the field shows what the write left in the draft: nothing,
        // as a message's write leaves it, or else a field made with it.
        const result = await onSendText();
        sent(result);
        if (result === "saved" && aliveRef.current) {
          const left = draft.value.text;
          if (left === "") inputRef.current?.clear();
          else setField((shown) => ({ key: shown.key + 1, text: left }));
        }
      } finally {
        if (aliveRef.current) setClearing(false);
      }
    }
  }

  function explain(reason: string) {
    notify({ title: "Input unavailable", reason });
  }

  const capture = recording.state;
  const hasAudio = held !== null || capture.phase === "recording";
  const shownAudio = hasAudio && !hidden;
  const canSend = hasAudio || hasText || images.photos.length > 0;
  // With nothing typed or attached the primary button records.
  const primaryIssue = pending
    ? null
    : !canSend || hasAudio
      ? sendIssue(
          held?.kind === "saved"
            ? { kind: "recording", saved: held.audio }
            : {
                kind: "recording",
                saved: null,
                durationMillis:
                  held !== null
                    ? held.kept.durationMillis
                    : capture.durationMillis,
              },
        )
      : textIssue;
  async function chooseAttachment(source: "camera" | "photos" | "audio") {
    setAttachments(null);
    const issue = source === "audio" ? audioIssue : imageIssue;
    if (issue !== null) {
      explain(issue);
      return;
    }
    if (source === "audio") {
      if (images.photos.length) {
        showToast({
          kind: "note",
          text: "Send or remove your photos before attaching audio.",
        });
        return;
      }
      if (await recording.attach(onKeepRecording))
        sent(await onSendRecording());
    } else await images.pick(source);
  }
  const blocked =
    disabled ||
    working ||
    images.picking ||
    capture.phase === "preparing" ||
    hidden;
  // A send stays in progress until its message is saved, and Stop is how
  // one that waits for room is taken back, so only `disabled` blocks Stop.
  const primaryBlocked = pending ? disabled : blocked || !connected;
  const editable = !draft.suspended && !hidden;
  const attach = (
    <Pressable
      ref={attachRef}
      accessibilityRole="button"
      accessibilityLabel={shownAudio ? "Discard recording" : "Add attachment"}
      disabled={blocked || pending}
      onPress={() => {
        if (held !== null)
          void run(async () => {
            edited(
              await draft.removeRecording(),
              "Couldn’t discard the recording.",
            );
          }, "Couldn’t discard the recording.");
        else if (hasAudio) void recording.discard();
        else
          attachRef.current?.measureInWindow((x, y, width, height) =>
            setAttachments({ x, y, width, height }),
          );
      }}
      style={[styles.iconButton, { opacity: blocked || pending ? 0.35 : 1 }]}
    >
      <View style={[styles.outline, { borderColor: colors.line }]}>
        {shownAudio ? (
          <X size={22} strokeWidth={2} color={colors.muted} />
        ) : (
          <Plus size={22} strokeWidth={2} color={colors.muted} />
        )}
      </View>
    </Pressable>
  );
  const primaryButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        pending
          ? "Stop reply"
          : canSend
            ? hasAudio
              ? "Send recording"
              : "Send message"
            : "Record voice message"
      }
      disabled={primaryBlocked}
      accessibilityHint={primaryIssue ?? undefined}
      onPress={() => {
        if (pending) onStopReply();
        else if (primaryIssue !== null) explain(primaryIssue);
        else if (canSend) void run(send, "Couldn’t send the message.");
        else {
          Keyboard.dismiss();
          void recording.start(recordingSeconds(budget), onKeepRecording);
        }
      }}
      style={({ pressed }) => [
        styles.primary,
        {
          opacity:
            primaryBlocked || primaryIssue !== null ? 0.35 : pressed ? 0.6 : 1,
        },
      ]}
    >
      <View style={[styles.buttonFace, { backgroundColor: colors.button }]}>
        {pending ? (
          <Square
            size={17}
            fill={colors.buttonText}
            color={colors.buttonText}
          />
        ) : canSend ? (
          <ArrowUp size={23} strokeWidth={2.25} color={colors.buttonText} />
        ) : (
          <Mic size={21} strokeWidth={2} color={colors.buttonText} />
        )}
      </View>
    </Pressable>
  );
  return (
    <>
      {images.cameraOpen && active && (
        <PhotoCamera
          onClose={images.closeCamera}
          onAttach={images.attachCamera}
        />
      )}

      {attachments !== null && active && (
        <AttachmentMenu
          anchor={attachments}
          audioIssue={audioIssue}
          imageIssue={imageIssue}
          onClose={() => setAttachments(null)}
          onChoose={(source) => {
            void run(
              () => chooseAttachment(source),
              "Couldn’t add the attachment.",
            );
          }}
        />
      )}
      {levels !== null && active && (
        <ReasoningMenu
          anchor={levels}
          reasoning={reasoning}
          level={reasoningLevel}
          onClose={() => setLevels(null)}
          onChoose={(level) => {
            setLevels(null);
            // The chat takes one change at a time by itself; the composer
            // isn't held for it, so nothing dims as a level is chosen.
            void attempt(
              () => onChooseReasoning(level),
              "Couldn’t change the reasoning level.",
            );
          }}
        />
      )}
      {images.photos.length > 0 && !hidden && (
        <ScrollView
          horizontal
          style={styles.previewStrip}
          contentContainerStyle={styles.previews}
        >
          {images.photos.map((photo, index) => (
            <View key={photo.key}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open attached photo ${index + 1}`}
                onPress={() =>
                  onOpenPhoto({
                    key: photo.key,
                    width: photo.width,
                    height: photo.height,
                  })
                }
              >
                <Image
                  source={{ uri: `data:image/jpeg;base64,${photo.thumbnail}` }}
                  style={styles.preview}
                  accessibilityLabel={`Attached photo ${index + 1}`}
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove photo ${index + 1}`}
                disabled={blocked || pending}
                onPress={() => {
                  void run(
                    () => images.remove(photo.key),
                    "Couldn’t remove the photo.",
                  );
                }}
                style={[styles.removePhoto, { backgroundColor: colors.button }]}
              >
                <X size={16} color={colors.buttonText} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      )}

      <View>
        <Animated.View style={[styles.fieldRow, fieldInset]}>
          {shownAudio && (
            <View style={styles.recording}>
              <View style={styles.wave}>
                <LiveAudioWaveform
                  levels={
                    heldAudio !== null
                      ? (heldAudio.levels ?? [])
                      : capture.levels
                  }
                  color={colors.text}
                />
              </View>
              <Text style={[styles.timer, { color: colors.muted }]}>
                {heldAudio !== null
                  ? audioLength(heldAudio.durationMillis, heldAudio.format)
                  : audioLength(capture.durationMillis, "m4a")}
              </Text>
            </View>
          )}
          {hidden && (
            <Text
              style={[
                styles.input,
                styles.placeholder,
                { color: colors.muted },
              ]}
            >
              Message…
            </Text>
          )}
          <TextInput
            key={fieldKey}
            ref={inputRef}
            defaultValue={fieldText}
            editable={editable}
            accessibilityLabel="Message"
            placeholder="Message…"
            placeholderTextColor={colors.muted}
            underlineColorAndroid="transparent"
            onChangeText={(text) => draft.edit(text)}
            multiline
            textAlignVertical="top"
            style={[
              styles.input,
              { color: colors.text },
              (hasAudio || hidden) && styles.hiddenInput,
            ]}
          />
        </Animated.View>
        <Animated.View style={[styles.secondRow, secondRow]}>
          <View style={styles.controls}>
            <ReasoningPill
              reasoning={reasoning}
              level={reasoningLevel}
              blocked={blocked}
              expanded={levels !== null}
              onPress={(anchor) => {
                if (reasoningIssue !== null)
                  showToast({ kind: "note", text: reasoningIssue });
                else setLevels(anchor);
              }}
            />
          </View>
        </Animated.View>
        <View style={[styles.corner, styles.start]}>{attach}</View>
        <View style={[styles.corner, styles.end]}>{primaryButton}</View>
      </View>
    </>
  );
}

const ROW_HEIGHT = 48;
// The buttons keep the frame's bottom corners: beside the field while the
// rows are folded, in the second row while it is open. The field leaves
// them their room, and alone in its row keeps clear of the rounded ends.
const BUTTON_WIDTH = 44;
const FOLDED_INSET = BUTTON_WIDTH + 2;
const OPEN_INSET = 8;

const styles = StyleSheet.create({
  previewStrip: { maxHeight: 108, flexGrow: 0 },
  previews: { gap: 12, paddingVertical: 8, paddingHorizontal: 4 },
  preview: { width: 88, height: 88, borderRadius: 12 },
  removePhoto: {
    position: "absolute",
    top: 0,
    right: 0,
    minWidth: 32,
    minHeight: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  container: { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10 },
  frame: { borderWidth: 1, borderRadius: 26, padding: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 2, minHeight: 48 },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 164,
    paddingHorizontal: 6,
    paddingVertical: 10,
    fontSize: 16,
  },
  hiddenInput: { display: "none" },
  placeholder: { lineHeight: 24 },
  unavailable: { opacity: 0.35 },
  recording: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 48,
  },
  wave: { flex: 1, minWidth: 0 },
  primary: {
    width: 44,
    height: 48,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonFace: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  iconButton: {
    width: 44,
    height: 48,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // The reasoning pill's outline, as a circle.
  outline: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  fieldRow: { flexDirection: "row", alignItems: "center", minHeight: 48 },
  secondRow: { overflow: "hidden" },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    height: ROW_HEIGHT,
    paddingHorizontal: FOLDED_INSET,
  },
  corner: { position: "absolute", bottom: 0 },
  start: { left: 0 },
  end: { right: 0 },
  timer: {
    flexShrink: 0,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
    fontSize: 14,
    lineHeight: 20,
    includeFontPadding: false,
  },
});
