# ZCode's Cron tools are unavailable in Paseo sessions

`CronCreate`, `CronUpdate`, `CronDelete`, and `CronList` require the ZCode Desktop automation host. The plugin hides these tools from the model on ordinary prompt turns. ZCode only exposes `CronPauseSelf` on automation turns started by that host.

The ZCode command used to start a turn with `/goal <objective>` has no tool exclusion field. The Cron tools may appear on that turn, and calls to them fail because the automation host is unavailable.

When the Paseo MCP server is available in the session, use `create_heartbeat` to send recurring prompts to the same agent or `create_schedule` to start a new agent on each run.

Both tools are unavailable in [resumed sessions that lack the Paseo MCP server](paseo-mcp-servers-missing-after-resume.md).

Revisit when `sendGoalCommand` gains a tool exclusion field, which ends the exception for `/goal` turns. See [7. Hide the ZCode Cron tools](../decisions/0007-hide-the-zcode-cron-tools.md).
