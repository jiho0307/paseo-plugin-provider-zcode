import { Markdown } from "@getpaseo/plugin/client/ui";

export function QueueDiscard() {
  return (
    <Markdown>
      {
        "**ZCode discarded a queued message when it restarted.** Send it again if you still want ZCode to process it."
      }
    </Markdown>
  );
}
