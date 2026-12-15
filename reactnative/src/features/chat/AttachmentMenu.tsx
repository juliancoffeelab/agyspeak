import Camera from "lucide-react-native/icons/camera";
import Images from "lucide-react-native/icons/images";
import AudioLines from "lucide-react-native/icons/audio-lines";
import { Popover, PopoverAction, type Anchor } from "../../ui/Popover";
import { useColors } from "../../ui/theme";

// Where an attachment comes from, as a card by the button that opened it;
// it leaves the keyboard as it is.
export function AttachmentMenu({
  anchor,
  onClose,
  audioIssue,
  imageIssue,
  onChoose,
}: {
  anchor: Anchor;
  audioIssue: string | null;
  imageIssue: string | null;
  onClose: () => void;
  onChoose: (source: "camera" | "photos" | "audio") => void;
}) {
  const colors = useColors();
  return (
    <Popover
      anchor={anchor}
      keyboard="keep"
      closeLabel="Close attachments"
      onClose={onClose}
    >
      {(
        [
          ["camera", "Camera", Camera],
          ["photos", "Photos", Images],
          ["audio", "Audio file", AudioLines],
        ] as const
      ).map(([source, label, Icon]) => {
        const issue = source === "audio" ? audioIssue : imageIssue;
        return (
          <PopoverAction
            key={source}
            icon={<Icon size={18} color={colors.text} />}
            label={label}
            hint={issue}
            disabled={false}
            dimmed={issue !== null}
            onPress={() => onChoose(source)}
          />
        );
      })}
    </Popover>
  );
}
