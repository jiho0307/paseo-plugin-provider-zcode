import type { SubscriptionEvent } from "@getpaseo/plugin";
import {
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginClientContext,
  defineTranslations,
  useRpc,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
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
  theme: PluginButtonContentProps["theme"];
}) {
  const cancel = useRpc(cancelBackgroundWork);
  const { t } = useTranslation(messages);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = work.title.trim() || work.workId;
  const seconds = Math.max(0, Math.floor((now - work.startedAt) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const hint = `${t(work.kind)} · ${elapsed}`;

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
        <Text style={[styles.title, { color: theme.colors.foreground }]}>{label}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>{hint}</Text>
        {error ? <Text style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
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
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted }}>
            {t(pending ? "stopping" : "stop")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function BackgroundWorkPopover(props: PluginButtonContentProps) {
  return props.context === "agent" ? (
    <BackgroundWorkList agentId={props.agentId} theme={props.theme} />
  ) : null;
}

function BackgroundWorkList({
  agentId,
  theme,
}: {
  agentId: string;
  theme: PluginButtonContentProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [works, setWorks] = useState<BackgroundWork[]>([]);
  const subscription = useSubscription(watchBackgroundWork, { agentId }, setWorks);
  if (subscription.status === "error") {
    return (
      <Text style={[styles.message, { color: theme.colors.statusDanger }]}>{t("loadError")}</Text>
    );
  }
  // Since Paseo 0.20.0 a popover body comes without host padding or scrolling.
  return (
    <View style={styles.list}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.rows}>
        {works.map((work) => (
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

function RunningIcon({ size }: PluginButtonIconProps) {
  return <Icon name="CircleDot" size={size} color="#5caaf6" />;
}

const styles = StyleSheet.create({
  list: { flex: 1, minHeight: 0 },
  scroll: { flex: 1 },
  rows: { padding: 12, gap: 8 },
  message: { padding: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  details: { flex: 1, minWidth: 0 },
  title: { fontSize: 14, fontWeight: "500" },
  stop: {
    flexShrink: 0,
    minHeight: 32,
    justifyContent: "center",
    paddingHorizontal: 8,
    borderRadius: 6,
  },
});

export function contributeBackgroundWork(client: PluginClientContext) {
  const lifetime = new AbortController();
  const agents = new Map<string, { workspaceId: string; remove(): void }>();

  function remove(agentId: string) {
    agents.get(agentId)?.remove();
    agents.delete(agentId);
  }

  function sync(agent: { id: string; provider: string; workspaceId?: string | null }) {
    const { id: agentId, workspaceId } = agent;
    if (agent.provider !== "zcode" || !workspaceId) {
      remove(agentId);
      return;
    }
    if (agents.get(agentId)?.workspaceId === workspaceId) return;
    remove(agentId);

    // The plugin SDK cannot fill Paseo's Background work panel, so this pill stands in
    // until it can. See docs/decisions/0008-background-work-pill.md.
    const pill = client.addComposerPill({
      id: "background-work",
      agentId,
      workspaceId,
      button: {
        title: messages.message("title"),
        icon: RunningIcon,
        visible: false,
        behavior: { kind: "popover", Content: BackgroundWorkPopover },
      },
    });
    const stop = client.subscribe(
      watchBackgroundWork,
      { agentId },
      (works) => {
        pill.update({
          visible: works.length > 0,
          label: messages.message("tasks", { count: works.length }),
        });
      },
      { onClosed: () => pill.update({ visible: false }) },
    );
    void stop.ready.catch(() => pill.update({ visible: false }));
    agents.set(agentId, {
      workspaceId,
      remove() {
        stop();
        pill.remove();
      },
    });
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (lifetime.signal.aborted) return;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          const present = new Set(entries.map(({ agent }) => agent.id));
          for (const agentId of agents.keys()) {
            if (!present.has(agentId)) remove(agentId);
          }
          for (const { agent } of entries) sync(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          if (message.payload.kind === "remove") remove(message.payload.agentId);
          else sync(message.payload.agent);
        },
      });
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("Could not observe ZCode agents", error);
    });

  return () => {
    lifetime.abort();
    for (const agentId of agents.keys()) remove(agentId);
  };
}
