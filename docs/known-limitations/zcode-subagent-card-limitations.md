# ZCode subagent cards have limited details and actions

Applies to Paseo 0.21.1 and the Paseo plugin SDK 0.21.1.

ZCode owns the subagents it creates. The plugin exposes their conversations
in Paseo through `session.subsession`, so users can open a child session and
read its timeline. The subagent track row shows the type, model, and thinking level via
the subsession title when a task description is present, while the inline card
shows the subagent type and any distinct task description (or only the type,
such as `general-purpose`, when there is no separate description).

The provider plugin API has no way to supply model, reasoning mode, permission
mode, or token usage for the built-in subagent card. It also has no way to add
Detach or Stop actions to that card. To stop a cancellable ZCode background
subagent, use the plugin's [Background work pill](background-work-status-partially-visible.md#the-background-work-panel-stays-empty).

Paseo's Detach action applies to children that Paseo manages directly. The
ZCode V4 protocol has no command to detach a running subagent and continue the
same session independently. A conversation fork creates a new session.

Revisit when the Paseo plugin SDK lets a provider supply the model, reasoning mode, permission
mode, and token usage of a subagent card or add Detach and Stop actions to it, and when ZCode's
V4 protocol offers a command that detaches a running subagent.
