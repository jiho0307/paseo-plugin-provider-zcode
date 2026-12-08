import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";

const messages = defineTranslations({
  resources: {
    en: {
      notice:
        "**ZCode discarded a queued message when it restarted.** Send it again if you still want ZCode to process it.",
    },
    ko: {
      notice:
        "**ZCode가 다시 시작되면서 큐에 있던 메시지를 버렸습니다.** 아직 처리가 필요하면 다시 보내세요.",
    },
  },
});

export function QueueDiscard() {
  const { t } = useTranslation(messages);
  return <Markdown>{t("notice")}</Markdown>;
}
