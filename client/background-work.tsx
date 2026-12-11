import type { SubscriptionEvent } from "@getpaseo/plugin";
import {
  type PluginIconProps,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  defineTranslations,
  useRpc,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { cancelBackgroundWork, watchBackgroundWork } from "../shared/background-work";

const messages = defineTranslations({
  resources: {
    en: {
      title: "ZCode background work",
      tasks_one: "{{count}} task",
      tasks_other: "{{count}} tasks",
      bash: "Shell",
      subagent: "Subagent",
      workflow: "Workflow",
      parked: "Waiting for its background tasks",
      stop: "Stop",
      stopping: "Stopping…",
      loadError: "Could not load background tasks",
    },
    ko: {
      title: "ZCode 백그라운드 작업",
      tasks_other: "작업 {{count}}개",
      bash: "셸",
      subagent: "서브에이전트",
      workflow: "워크플로",
      parked: "백그라운드 작업 대기 중",
      stop: "중지",
      stopping: "중지 중…",
      loadError: "백그라운드 작업을 불러오지 못했습니다",
    },
  },
});

type BackgroundWork = SubscriptionEvent<typeof watchBackgroundWork>[number];

function BackgroundWorkRow({
  agentId,
  work,
  now,
  theme,
}: {
  agentId: string;
  work: BackgroundWork;
  now: number;
  theme: PluginComposerPillPopoverProps["theme"];
}) {
  const cancel = useRpc(cancelBackgroundWork);
  const { t } = useTranslation(messages);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = work.title.trim() || work.workId;
  const seconds = Math.max(0, Math.floor((now - work.startedAt) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const hint = [t(work.kind), ...(work.parked ? [t("parked")] : []), elapsed].join(" · ");
  // Scales with Paseo's Interface size setting.
  const fontSize = theme.fontSize?.base;

  async function stop() {
    setPending(true);
    setError(null);
    try {
      await cancel({ agentId, workId: work.workId });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <View style={styles.row}>
      <View style={styles.details}>
        <Text style={[styles.title, { color: theme.colors.foreground, fontSize }]}>{label}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize }}>{hint}</Text>
        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize }}>{error}</Text> : null}
      </View>
      {work.cancellable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: pending }}
          disabled={pending}
          onPress={() => void stop()}
          style={({ pressed }) => [
            styles.stop,
            pressed && { backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize }}>
            {t(pending ? "stopping" : "stop")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function BackgroundWorkPopover({ agentId, theme, close }: PluginComposerPillPopoverProps) {
  return <BackgroundWorkList agentId={agentId} theme={theme} close={close} />;
}

// Paseo mounts the item for every visible agent tab; agents of other providers never have work.
function BackgroundWorkPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const [works, setWorks] = useState<BackgroundWork[]>([]);
  const subscription = useSubscription(watchBackgroundWork, { agentId }, setWorks);
  if (subscription.status !== "live" || works.length === 0) return null;
  return (
    <ComposerPill
      icon={RunningIcon}
      label={t("tasks", { count: works.length })}
      title={t("title")}
      onPress={() => openPopover(BackgroundWorkPopover)}
    />
  );
}

function BackgroundWorkList({
  agentId,
  theme,
  close,
}: {
  agentId: string;
  theme: PluginComposerPillPopoverProps["theme"];
  close(): void;
}) {
  const { t } = useTranslation(messages);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [works, setWorks] = useState<BackgroundWork[] | null>(null);
  const subscription = useSubscription(watchBackgroundWork, { agentId }, setWorks);
  // Paseo keeps an open popover after its pill renders nothing, so close it when the last task
  // ends or the subscription closes.
  const shouldClose = works?.length === 0 || subscription.status === "closed";
  useEffect(() => {
    if (shouldClose) close();
  }, [shouldClose, close]);
  if (subscription.status === "error") {
    return (
      <Text
        style={[
          styles.message,
          { color: theme.colors.statusDanger, fontSize: theme.fontSize?.base },
        ]}
      >
        {t("loadError")}
      </Text>
    );
  }
  // Since Paseo 0.20.0 a popover body comes without host padding or scrolling.
  return (
    <View style={styles.list}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.rows}>
        {works?.map((work) => (
          <BackgroundWorkRow
            key={work.workId}
            agentId={agentId}
            work={work}
            now={now}
            theme={theme}
          />
        ))}
      </ScrollView>
    </View>
  );
}

function RunningIcon({ size }: PluginIconProps) {
  return <Icon name="CircleDot" size={size} color="#5caaf6" />;
}

const styles = StyleSheet.create({
  list: { flex: 1, minHeight: 0 },
  scroll: { flex: 1 },
  rows: { padding: 12, gap: 8 },
  message: { padding: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  details: { flex: 1, minWidth: 0 },
  title: { fontWeight: "500" },
  stop: {
    flexShrink: 0,
    minHeight: 32,
    justifyContent: "center",
    paddingHorizontal: 8,
    borderRadius: 6,
  },
});

export function contributeBackgroundWork(client: PluginClientContext) {
  // The plugin SDK cannot fill Paseo's Background work panel, so this pill stands in
  // until it can. See docs/decisions/0008-background-work-pill.md.
  return client.addComposerPillItem({
    id: "background-work",
    title: messages.message("title"),
    Component: BackgroundWorkPill,
  });
}
