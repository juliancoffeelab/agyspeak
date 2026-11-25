import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useStore } from "zustand";
import type { PreferencesOwner } from "../../preferences/preferences";
import { useModelCatalog } from "../../providers/openrouter/hooks";
import { Failure } from "../../ui/notice/Failure";
import { ModelPicker } from "../../ui/ModelPicker";
import { settingsStyles as styles } from "../../ui/settingsStyles";
import { useColors } from "../../ui/theme";

// The model new chats start with. Changing it leaves existing chats alone.
export function DefaultModelSetting({
  preferences,
}: {
  preferences: PreferencesOwner;
}) {
  const colors = useColors();
  const model = useStore(preferences.state, (state) => state.defaultModel);
  const catalog = useModelCatalog();
  const [choosing, setChoosing] = useState(false);
  const selected = catalog.models.find((item) => item.id === model);
  // Empty until the catalogue is read, and for a model it doesn't list.
  const summary =
    selected !== undefined
      ? `${selected.name}${selected.image ? " · Photos" : ""}${selected.audio ? " · Audio" : ""}`
      : "";
  return (
    <View style={styles.section}>
      <Text style={[styles.label, { color: colors.text }]}>Default model</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Default model: ${selected?.name ?? model}`}
        onPress={() => setChoosing(true)}
        style={[styles.input, styles.choice, { borderColor: colors.line }]}
      >
        <Text style={[styles.choiceText, { color: colors.text }]}>{model}</Text>
      </Pressable>
      {/* Always one line, so that reading the catalogue moves nothing. */}
      <Text numberOfLines={1} style={[styles.hint, { color: colors.muted }]}>
        {summary}
      </Text>
      {selected === undefined && catalog.failure !== null && (
        <Failure
          message={catalog.failure.message}
          behind={{ kind: "thrown", cause: catalog.failure.cause }}
        />
      )}
      {choosing && (
        <ModelPicker
          title="Default model"
          selected={model}
          onSelect={async (id) => {
            await preferences.saveDefaultModel(id);
            return true;
          }}
          onClose={() => setChoosing(false)}
        />
      )}
    </View>
  );
}
