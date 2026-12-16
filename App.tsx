import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { Status } from "./src/core/model";
import { Device, type DeviceState, type Transport } from "./src/core/sync";

const SERVER = process.env.EXPO_PUBLIC_SYNC_URL ?? "http://localhost:8788";
const RECORD = "site-17";
const ITEMS = [
  ["i1", "Boiler pressure within range"],
  ["i2", "Flue clear and sealed"],
  ["i3", "Carbon monoxide alarm tested"],
  ["i4", "Pipework lagged, no leaks"],
  ["i5", "Gas valve labelled and reachable"],
  ["i6", "Emergency lighting works"],
] as const;
const C = { ink: "#17202A", muted: "#5D6673", line: "#E2E5E9", ok: "#146C43", issue: "#B42318", na: "#5D6673", warnBg: "#FFF4E5", warn: "#8A4B00", accent: "#1D4ED8" };

const KEY = "fieldcheck:v1";
async function loadState(): Promise<DeviceState | null> {
  try {
    const raw = Platform.OS === "web" ? globalThis.localStorage?.getItem(KEY) : await (await import("expo-sqlite/kv-store")).default.getItem(KEY);
    return raw ? (JSON.parse(raw) as DeviceState) : null;
  } catch {
    return null;
  }
}
async function saveState(s: DeviceState): Promise<void> {
  const raw = JSON.stringify(s);
  if (Platform.OS === "web") globalThis.localStorage?.setItem(KEY, raw);
  else await (await import("expo-sqlite/kv-store")).default.setItem(KEY, raw);
}

const http: Transport = {
  push: async (ops) => {
    const r = await fetch(`${SERVER}/ops`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops }) });
    if (!r.ok) throw new Error(`push ${r.status}`);
    return (await r.json()) as { accepted: number };
  },
  pull: async (since) => {
    const r = await fetch(`${SERVER}/ops?since=${since}`);
    if (!r.ok) throw new Error(`pull ${r.status}`);
    return (await r.json()) as Awaited<ReturnType<Transport["pull"]>>;
  },
};

const label = (field: string) => {
  const [kind, id] = field.split(":");
  const item = ITEMS.find(([i]) => i === id)?.[1] ?? field;
  return kind === "note" ? `Note on "${item}"` : kind === "status" ? `"${item}"` : field;
};

export default function App() {
  const device = useRef<Device | null>(null);
  const [, setVersion] = useState(0);
  const [online, setOnline] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  const [comment, setComment] = useState("");
  const refresh = () => setVersion((v) => v + 1);

  useEffect(() => {
    loadState().then((s) => {
      device.current = s ? new Device(s) : Device.fresh(`device-${Math.random().toString(36).slice(2, 7)}`);
      refresh();
    });
  }, []);

  const sync = useCallback(async () => {
    const d = device.current;
    if (!d || !online) return;
    setSyncing(true);
    try {
      await d.sync(http);
      setError("");
    } catch {
      setError("Couldn't reach the server. Your changes are kept and will be sent next time.");
    } finally {
      setSyncing(false);
      await saveState(d.state);
      refresh();
    }
  }, [online]);

  useEffect(() => {
    if (!online) return;
    void sync();
    const t = setInterval(() => void sync(), 5000);
    return () => clearInterval(t);
  }, [online, sync]);

  const d = device.current;
  if (!d) return null;
  const rec = d.record(RECORD);
  const pending = d.state.outbox.length;
  const change = (f: () => void) => {
    f();
    void saveState(d.state);
    refresh();
    void sync();
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: "#fff" }} contentContainerStyle={s.content}>
      <StatusBar style="dark" />
      <View style={s.top}>
        <View style={{ flex: 1 }}>
          <Text style={s.kicker}>Site 17 · Plant room</Text>
          <Text style={s.h1}>Annual gas safety check</Text>
        </View>
        <Pressable onPress={() => setOnline((o) => !o)} style={[s.pill, !online && s.pillOff]} accessibilityRole="switch" accessibilityState={{ checked: online }}>
          <Text style={[s.pillText, !online && { color: C.warn }]}>{!online ? `Offline${pending ? ` · ${pending} waiting` : ""}` : syncing ? "Syncing" : pending ? `${pending} to send` : "Synced"}</Text>
        </Pressable>
      </View>
      {error ? <Text style={s.error}>{error}</Text> : null}

      {rec.conflicts.length > 0 && (
        <View style={s.conflicts} accessibilityRole="alert">
          <Text style={s.conflictTitle}>
            {rec.conflicts.length === 1 ? "Someone else changed the same answer" : `${rec.conflicts.length} answers were changed by two people at once`}
          </Text>
          {rec.conflicts.slice(-3).map((c, i) => (
            <Text key={i} style={s.conflictText}>
              {label(c.field)}: kept "{c.kept.value}" ({c.kept.at.device}), replaced "{c.overwritten.value}" ({c.overwritten.at.device})
            </Text>
          ))}
        </View>
      )}

      {ITEMS.map(([id, text]) => {
        const status = rec.fields[`status:${id}`]?.value as Status | undefined;
        const note = rec.fields[`note:${id}`]?.value;
        return (
          <View key={id} style={s.item}>
            <Text style={s.itemText}>{text}</Text>
            <View style={s.segment} accessibilityRole="radiogroup">
              {(["ok", "issue", "n/a"] as const).map((v) => {
                const on = status === v;
                const col = v === "ok" ? C.ok : v === "issue" ? C.issue : C.na;
                return (
                  <Pressable key={v} onPress={() => change(() => d.set(RECORD, `status:${id}`, v))} style={[s.seg, { borderColor: col }, on && { backgroundColor: col }]} accessibilityRole="radio" accessibilityState={{ selected: on }}>
                    <Text style={[s.segText, { color: on ? "#fff" : col }]}>{v === "ok" ? "OK" : v === "issue" ? "Issue" : "N/A"}</Text>
                  </Pressable>
                );
              })}
            </View>
            {(status === "issue" || note) && (
              <TextInput
                defaultValue={note}
                placeholder="What's wrong?"
                placeholderTextColor="#8A93A0"
                onEndEditing={(e) => e.nativeEvent.text !== (note ?? "") && change(() => d.set(RECORD, `note:${id}`, e.nativeEvent.text))}
                onBlur={(e) => {
                  const v = (e.target as unknown as { value?: string }).value;
                  if (Platform.OS === "web" && v !== undefined && v !== (note ?? "")) change(() => d.set(RECORD, `note:${id}`, v));
                }}
                style={s.input}
              />
            )}
          </View>
        );
      })}

      <Text style={s.h2}>Comments</Text>
      {(rec.lists.comments ?? []).map((c) => (
        <Text key={c.opId} style={s.comment}>
          <Text style={{ fontWeight: "600" }}>{c.at.device}</Text> {c.value}
        </Text>
      ))}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <TextInput value={comment} onChangeText={setComment} placeholder="Add a comment" placeholderTextColor="#8A93A0" style={[s.input, { flex: 1 }]} />
        <Pressable
          style={s.button}
          onPress={() => comment.trim() && change(() => (d.append(RECORD, "comments", comment.trim()), setComment("")))}
          accessibilityRole="button"
        >
          <Text style={s.buttonText}>Add</Text>
        </Pressable>
      </View>
      <Text style={s.footer}>
        You are {d.state.device}. Changes are saved on this device first and sent when there's a connection; nothing is lost offline.
      </Text>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  content: { padding: 20, paddingTop: 52, gap: 12, maxWidth: 620, width: "100%", alignSelf: "center" },
  top: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  kicker: { color: C.muted, fontSize: 14 },
  h1: { color: C.ink, fontSize: 26, fontWeight: "700" },
  h2: { color: C.ink, fontSize: 18, fontWeight: "700", marginTop: 8 },
  pill: { borderWidth: 1.5, borderColor: C.ok, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, marginTop: 4 },
  pillOff: { borderColor: C.warn, backgroundColor: C.warnBg },
  pillText: { color: C.ok, fontWeight: "600", fontSize: 13 },
  error: { color: C.issue, fontSize: 14 },
  conflicts: { backgroundColor: C.warnBg, borderRadius: 12, padding: 14, gap: 4 },
  conflictTitle: { color: C.warn, fontWeight: "700", fontSize: 15 },
  conflictText: { color: C.ink, fontSize: 14, lineHeight: 20 },
  item: { borderBottomWidth: 1, borderColor: C.line, paddingVertical: 12, gap: 8 },
  itemText: { color: C.ink, fontSize: 16, fontWeight: "600" },
  segment: { flexDirection: "row", gap: 8 },
  seg: { borderWidth: 1.5, borderRadius: 8, paddingVertical: 7, paddingHorizontal: 14, minWidth: 64, alignItems: "center" },
  segText: { fontWeight: "600", fontSize: 14 },
  input: { borderWidth: 1, borderColor: "#C5CAD1", borderRadius: 8, padding: 10, fontSize: 15, color: C.ink },
  comment: { color: C.ink, fontSize: 15, lineHeight: 21 },
  button: { backgroundColor: C.ink, borderRadius: 8, paddingHorizontal: 18, justifyContent: "center" },
  buttonText: { color: "#fff", fontWeight: "600" },
  footer: { color: C.muted, fontSize: 13, marginTop: 10, lineHeight: 19 },
});
