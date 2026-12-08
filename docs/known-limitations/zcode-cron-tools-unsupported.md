# ZCode's Cron tools are unavailable in Paseo sessions

`CronCreate`, `CronUpdate`, `CronDelete`, and `CronList` require the ZCode Desktop automation host. The plugin hides these tools from the model in every turn of a session, including `/goal` turns and the turns ZCode starts for background results. ZCode only exposes `CronPauseSelf` on automation turns started by that host.

When the Paseo MCP server is available in the session, use `create_heartbeat` to send recurring prompts to the same agent or `create_schedule` to start a new agent on each run.

Revisit when ZCode can run its schedules without the ZCode Desktop automation host, or the plugin SDK lets a provider add schedules to Paseo's schedule list. See [7. Hide the ZCode Cron tools](../decisions/0007-hide-the-zcode-cron-tools.md).
